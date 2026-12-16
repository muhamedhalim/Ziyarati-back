import { round2 } from '../../../common/utils/money.util';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { NphiesMessage } from '../../../entities/Nphies/NphiesMessage';
import { NPHIES_EXTENSIONS } from '../fhir/nphies-contract.v2_7';
import {
  ClaimResponseParseOptions,
  parseClaimResponse,
} from '../fhir/parsers/claim-response.parser';
import { SIMULATED_DECISION_CODES } from '../fhir/simulated-response-codes';
import { SIMULATED_DECISION_EXTENSION_URL } from '../transport/simulated-nphies.gateway';
import {
  NphiesLedgerService,
  returnedRows,
} from '../messaging/nphies-ledger.service';

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Json = Record<string, any>;

export interface ClaimAdjudicationSubject {
  id: string;
  tenantId: string;
  providerProfileId: string;
  environment: string;
}

export interface TaxReconciliationRow {
  sequence: number;
  claimedTax: number;
  adjudicatedTax: number | null;
  /** adjudicated - claimed; null when the payer sent no tax line for the item. */
  difference: number | null;
  matches: boolean;
}

/**
 * Persists ONE ClaimResponse of a CLAIM as an inbound ledger row and an adjudication with its lines (spec 020, task T125;
 * data-model D4; FIN-CHK006/025, IG-CHK030). The same rules as the prior-authorization mirror, kept apart so that the
 * authorization code is untouched:
 *
 *  - one row per response, a reissue is a NEW row (never an update of an earlier one); idempotent on the inbound message
 *    and serialised per claim by an advisory lock;
 *  - the CLAIMED measures live on the frozen claim items and the APPROVED ones on `nphies_adjudication_items`: they are
 *    stored separately and never merged;
 *  - the decision is stored only from `adjudication_decision`, and only when the processing outcome is `complete`; a
 *    complete response that misses a mandatory category, or answers fewer lines than were claimed, is flagged
 *    `incomplete_response`, carries no decision and drives no state;
 *  - the item `tax` is reconciled with the adjudicated `tax` category: a difference is recorded as `TAX_MISMATCH` and
 *    reported per item. The payer's figure never overwrites the claimed one.
 */
@Injectable()
export class AdjudicationService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
  ) {}

  parseOptions(environment: string): ClaimResponseParseOptions {
    if (environment === 'simulated') {
      return {
        decisionExtensionUrl: SIMULATED_DECISION_EXTENSION_URL,
        decisionCodes: SIMULATED_DECISION_CODES,
      };
    }
    return {
      decisionExtensionUrl: NPHIES_EXTENSIONS.ADJUDICATION_OUTCOME.value,
      decisionCodes: new Map(),
    };
  }

  /** Records the response; returns the adjudication id, or null when the bytes are not a usable ClaimResponse. */
  async recordForClaim(
    claim: ClaimAdjudicationSubject,
    outbound: NphiesMessage,
    bytes: Buffer,
    storeEvidence: boolean,
  ): Promise<string | null> {
    let doc: Json;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch {
      return null;
    }
    const header: Json = doc?.entry?.[0]?.resource ?? {};
    if (
      !GUID_RE.test(String(doc?.id ?? '')) ||
      !GUID_RE.test(String(header.id ?? ''))
    ) {
      return null;
    }
    const parsed = parseClaimResponse(
      bytes,
      this.parseOptions(claim.environment),
    );
    if (!parsed.found) return null;

    const inbound = await this.ledger.recordInbound({
      tenantId: claim.tenantId,
      providerProfileId: claim.providerProfileId,
      environment: claim.environment as 'simulated' | 'oba' | 'production',
      eventCode: String(header.eventCoding?.code ?? 'claim-response'),
      bundleId: doc.id,
      messageHeaderId: header.id,
      responseToMessageId: outbound.id,
      bytes,
      correlationId: claim.id,
      storeEvidence,
    });

    const claimedItems: Array<{ sequence: number; tax: number }> = (
      await this.dataSource.query(
        `SELECT sequence, tax FROM nphies_claim_items WHERE "tenantId" = $1 AND claim_id = $2 ORDER BY sequence`,
        [claim.tenantId, claim.id],
      )
    ).map((r: Json) => ({ sequence: Number(r.sequence), tax: Number(r.tax) }));

    return this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `nphies-claim-adjudication:${claim.id}`,
      ]);
      const seen = await m.query(
        `SELECT id FROM nphies_adjudications WHERE "tenantId" = $1 AND subject_type = 'CLAIM' AND subject_id = $2 AND inbound_message_id = $3 LIMIT 1`,
        [claim.tenantId, claim.id, inbound.message.id],
      );
      if (seen.length > 0) return seen[0].id as string;

      const answered = new Set(
        parsed.items
          .map((i) => i.sequence)
          .filter((s): s is number => s !== null),
      );
      const unanswered =
        parsed.processingOutcome === 'complete'
          ? claimedItems.map((i) => i.sequence).filter((s) => !answered.has(s))
          : [];
      const incomplete = parsed.incompleteResponse || unanswered.length > 0;

      const taxByItem = new Map<number, number>();
      for (const item of parsed.items) {
        if (item.sequence === null) continue;
        const line = item.lines.find((l) => l.category === 'tax');
        if (line && line.amount !== null) {
          taxByItem.set(item.sequence, Number(line.amount));
        }
      }
      const taxMismatch =
        parsed.processingOutcome === 'complete' &&
        claimedItems.some((c) => {
          const t = taxByItem.get(c.sequence);
          return t !== undefined && Math.abs(t - c.tax) > 0.01;
        });
      const errorCodes = [
        ...parsed.errorCodes,
        ...(incomplete ? ['INCOMPLETE_RESPONSE'] : []),
        ...(taxMismatch ? ['TAX_MISMATCH'] : []),
      ].slice(0, 20);

      const [adj] = returnedRows<{ id: string }>(
        await m.query(
          `INSERT INTO nphies_adjudications ("tenantId", subject_type, subject_id, inbound_message_id, response_identifier,
              processing_outcome, adjudication_decision, adjudication_decision_code, pre_auth_ref, pre_auth_period,
              reissue_reason, error_codes, incomplete_response)
           VALUES ($1, 'CLAIM', $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12) RETURNING id`,
          [
            claim.tenantId,
            claim.id,
            inbound.message.id,
            parsed.responseIdentifier,
            parsed.processingOutcome ?? 'error',
            incomplete ? null : parsed.decision,
            incomplete ? null : parsed.decisionCode,
            parsed.preAuthRef,
            parsed.preAuthPeriod ? JSON.stringify(parsed.preAuthPeriod) : null,
            parsed.reissueReason,
            errorCodes,
            incomplete,
          ],
        ),
      );
      for (const item of parsed.items) {
        if (item.sequence === null) continue;
        for (const line of item.lines) {
          if (line.amount === null && line.value === null) continue;
          await m.query(
            `INSERT INTO nphies_adjudication_items ("tenantId", adjudication_id, item_sequence, category, amount, value, currency, reason_codes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (adjudication_id, item_sequence, category) DO NOTHING`,
            [
              claim.tenantId,
              adj.id,
              item.sequence,
              line.category.slice(0, 64),
              line.amount,
              line.value,
              line.currency && /^[A-Z]{3}$/.test(line.currency)
                ? line.currency
                : null,
              line.reasonCodes,
            ],
          );
        }
      }
      await m.query(
        `UPDATE nphies_adjudications SET totals = (
            SELECT jsonb_object_agg(category, total) FROM (
              SELECT category, sum(amount)::text AS total FROM nphies_adjudication_items
               WHERE "tenantId" = $1 AND adjudication_id = $2 AND amount IS NOT NULL GROUP BY category) t)
          WHERE id = $2 AND "tenantId" = $1`,
        [claim.tenantId, adj.id],
      );
      return adj.id;
    });
  }

  /** Per item: the claimed tax of the frozen snapshot against the tax the payer adjudicated. */
  async taxReconciliation(
    tenantId: string,
    claimId: string,
    adjudicationId: string,
  ): Promise<TaxReconciliationRow[]> {
    const rows: Json[] = await this.dataSource.query(
      `SELECT i.sequence, i.tax AS claimed, a.amount AS adjudicated
         FROM nphies_claim_items i
         LEFT JOIN nphies_adjudication_items a
           ON a."tenantId" = i."tenantId" AND a.adjudication_id = $3 AND a.item_sequence = i.sequence AND a.category = 'tax'
        WHERE i."tenantId" = $1 AND i.claim_id = $2 ORDER BY i.sequence`,
      [tenantId, claimId, adjudicationId],
    );
    return rows.map((r) => {
      const claimedTax = Number(r.claimed);
      const adjudicatedTax =
        r.adjudicated === null ? null : Number(r.adjudicated);
      const difference =
        adjudicatedTax === null ? null : round2(adjudicatedTax - claimedTax);
      return {
        sequence: Number(r.sequence),
        claimedTax,
        adjudicatedTax,
        difference,
        matches: difference === null || Math.abs(difference) <= 0.01,
      };
    });
  }
}
