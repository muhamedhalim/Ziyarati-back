import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { toMinor } from '../claims/claim-net';
import { parsePaymentReconciliation } from '../fhir/parsers/payment-reconciliation.parser';
import { NphiesQuarantineService } from '../messaging/inbound-matcher.service';
import {
  NphiesLedgerService,
  returnedRows,
} from '../messaging/nphies-ledger.service';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import {
  ADVISED_STATES,
  ClaimSettlementService,
} from './claim-settlement.service';

type Json = Record<string, any>;
type Env = 'simulated' | 'oba' | 'production';

export const NPHIES_RECONCILIATION_AUDIT = {
  MISMATCH_RESOLVED: 'nphies.reconciliation.resolve-mismatch',
  RECEIPT_CONFIRMED: 'nphies.reconciliation.confirm-receipt',
} as const;

export const MISMATCH_CHECKS = [
  'ALLOCATION_TOTAL', // M1
  'CURRENCY', // M2
  'OVER_ALLOCATION', // M3
  'DUPLICATE_ADVICE', // M4
  'BANK_RECEIPT_DIFFERS', // M5 (at confirmation)
] as const;
export type MismatchCheck = (typeof MISMATCH_CHECKS)[number];

export type ReconciliationInboundResult =
  | { result: 'APPLIED'; reconciliationId: string; status: string }
  | { result: 'DUPLICATE'; reconciliationId: string }
  | { result: 'QUARANTINED'; reason: string }
  | { result: 'INVALID' };

export interface ReconciliationView {
  id: string;
  status: string;
  paymentIdentifier: string | null;
  paymentDate: string | null;
  paymentAmount: string;
  currency: string;
  receivedAt: Date;
  mismatchChecks: Array<{ check: MismatchCheck; claimId?: string }>;
  mismatchResolution: string | null;
  resolutionReasonCode: string | null;
  receivedAmount: string | null;
  confirmedAt: Date | null;
  feeComponents: unknown;
  allocations: Array<{
    claimId: string;
    amount: string;
    currency: string;
  }>;
}

const notFound = () =>
  nphiesError(
    ErrorCode.NOT_FOUND,
    NPHIES_REASON.RECONCILIATION_NOT_FOUND,
    'Payer advice not found.',
  );
const invalid = (message: string) =>
  nphiesError(
    ErrorCode.BAD_REQUEST,
    NPHIES_REASON.RECONCILIATION_INVALID,
    message,
  );
const stateConflict = (message: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.RECONCILIATION_STATE,
    message,
    {},
    HttpStatus.CONFLICT,
  );
const mismatchUnresolved = () =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.RECONCILIATION_MISMATCH_UNRESOLVED,
    'The reconciliation has an unresolved mismatch. Resolve it before confirming receipt.',
    {},
    HttpStatus.CONFLICT,
  );

const minorText = (v: bigint): string =>
  `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;
const minorOf = (text: string): bigint => {
  const [i, f = ''] = text.split('.');
  return BigInt(i) * 100n + BigInt(f.padEnd(2, '0').slice(0, 2) || '0');
};

/**
 * Payment reconciliation (spec 020, tasks T157, T159, T160; research R-22, data-model S5; V2.7 §7.7, §9.20; XCV).
 *
 *   inbound `payment-reconciliation`  ->  RECEIVED -> QUARANTINED | MISMATCH | ALLOCATED
 *   resolve-mismatch (audited)        ->  MISMATCH -> ALLOCATED | MISMATCH (held) | CLOSED_DUPLICATE
 *   confirm-receipt (audited, a user) ->  ALLOCATED -> RECEIPT_CONFIRMED | RECEIPT_CONFIRMED_WITH_DIFFERENCE
 *
 * The system DETECTS and RECORDS mismatches and never corrects an amount. A claim or allocation that does not resolve to
 * this clinic is quarantined first, before any other check. Nothing here writes `payments`, `refunds`, Tap tables or
 * treasury; the only claim write is the computed status, through `ClaimSettlementService` (R-31).
 *
 * Fee components (`component-payment`, `component-early-fee`, `component-nphies-fee`) are stored on the reconciliation as
 * separate lines and shown; they are NEVER netted automatically (T158 waits for MISS-01, OQ-FIN-01, OQ-PLN-05).
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger('NphiesReconciliation');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: NphiesLedgerService,
    private readonly quarantine: NphiesQuarantineService,
    private readonly settlement: ClaimSettlementService,
    private readonly audit: ActivityAuditService,
  ) {}

  // --- inbound -------------------------------------------------------------------------------------------------------

  async applyInbound(
    tenantId: string,
    providerProfileId: string,
    environment: Env,
    bytes: Buffer,
  ): Promise<ReconciliationInboundResult> {
    const parsed = parsePaymentReconciliation(bytes);
    if (!parsed.ok) return { result: 'INVALID' };
    const p = parsed.value;

    const { message } = await this.ledger.recordInbound({
      tenantId,
      providerProfileId,
      environment,
      eventCode: 'payment-reconciliation',
      bundleId: p.bundleId,
      messageHeaderId: p.messageHeaderId,
      responseToMessageId: null,
      bytes,
      correlationId: null,
      storeEvidence: true,
    });
    // Replay of the same MessageHeader.id: idempotent, never a mismatch (R-22 M4).
    const [seen] = await this.dataSource.query(
      `SELECT id FROM nphies_payment_reconciliations WHERE "tenantId" = $1 AND inbound_message_id = $2`,
      [tenantId, message.id],
    );
    if (seen) return { result: 'DUPLICATE', reconciliationId: seen.id };
    const quarantineIt = async (
      reason: 'NO_MATCH' | 'UNKNOWN_REFERENCE' | 'PROFILE_INVALID',
      summary: string,
    ): Promise<ReconciliationInboundResult> => {
      const [ev] = await this.dataSource.query(
        `SELECT id FROM nphies_exchange_evidence WHERE "tenantId" = $1 AND message_id = $2 AND kind = 'POLLED'`,
        [tenantId, message.id],
      );
      const [already] = ev
        ? await this.dataSource.query(
            `SELECT 1 FROM nphies_quarantine WHERE "tenantId" = $1 AND inbound_evidence_id = $2`,
            [tenantId, ev.id],
          )
        : [null];
      if (ev && !already) {
        await this.quarantine.quarantine(
          tenantId,
          providerProfileId,
          ev.id,
          reason,
          summary,
        );
      }
      return { result: 'QUARANTINED', reason: summary };
    };

    // The element paths of the allocation and the fee components are PENDING MISS-01 (T158): outside the simulator an
    // advice is kept as evidence and quarantined, never allocated, so no claim moves on an unconfirmed reading.
    if (environment !== 'simulated') {
      return quarantineIt(
        'PROFILE_INVALID',
        'RECONCILIATION_PATHS_UNCONFIRMED',
      );
    }
    if (p.paymentAmount === null || p.currency === null) {
      return quarantineIt('PROFILE_INVALID', 'RECONCILIATION_AMOUNT_MISSING');
    }
    if (p.details.length === 0) {
      return quarantineIt('PROFILE_INVALID', 'RECONCILIATION_NO_DETAIL');
    }
    const paymentMinor = toMinor(Number(p.paymentAmount));

    // The payer: the header's sender licence must be a payer of this environment, linked to this clinic profile.
    const header: Json =
      JSON.parse(bytes.toString('utf8')).entry?.[0]?.resource ?? {};
    const senderLicence = String(header.sender?.identifier?.value ?? '');
    const [payer] = await this.dataSource.query(
      `SELECT p.id FROM nphies_payers p
         JOIN nphies_tenant_payers tp ON tp.payer_id = p.id AND tp."tenantId" = $1 AND tp.provider_profile_id = $2 AND tp.is_active = true
        WHERE p.licence_value = $3 AND p.environment = $4 AND p.is_active = true`,
      [tenantId, providerProfileId, senderLicence, environment],
    );
    if (!payer) return quarantineIt('UNKNOWN_REFERENCE', 'UNKNOWN_PAYER');

    // Resolve every allocation to a claim of THIS clinic, profile and payer. One that does not resolves the whole advice
    // to QUARANTINED: no allocation row, no claim touched (R-22: an unmatched or foreign claim is quarantined first).
    const resolved: Array<{
      claimId: string;
      amountMinor: bigint;
      currency: string;
      fees: unknown[];
    }> = [];
    for (const d of p.details) {
      if (!d.claimIdentifier || d.amount === null) {
        return quarantineIt('NO_MATCH', 'ALLOCATION_NOT_RESOLVED');
      }
      const [claim] = await this.dataSource.query(
        `SELECT id FROM nphies_claims
          WHERE "tenantId" = $1 AND environment = $2 AND provider_profile_id = $3 AND payer_id = $4
            AND identifier_system = $5 AND identifier_value = $6
            AND status NOT IN ('DRAFT','CANCELLED','NULLIFIED')`,
        [
          tenantId,
          environment,
          providerProfileId,
          payer.id,
          d.claimIdentifier.system,
          d.claimIdentifier.value,
        ],
      );
      if (!claim) return quarantineIt('NO_MATCH', 'ALLOCATION_NOT_RESOLVED');
      resolved.push({
        claimId: claim.id,
        amountMinor: toMinor(Number(d.amount)),
        currency: d.currency ?? p.currency,
        fees: d.feeComponents,
      });
    }

    // The mismatch checks M1-M4 (R-22). Recorded by name; nothing is corrected.
    const checks: Array<{ check: MismatchCheck; claimId?: string }> = [];
    const sum = resolved.reduce((a, r) => a + r.amountMinor, 0n);
    if (sum !== paymentMinor) checks.push({ check: 'ALLOCATION_TOTAL' });
    if (resolved.some((r) => r.currency !== p.currency)) {
      checks.push({ check: 'CURRENCY' });
    }
    const perClaim = new Map<string, bigint>();
    for (const r of resolved) {
      perClaim.set(r.claimId, (perClaim.get(r.claimId) ?? 0n) + r.amountMinor);
    }
    for (const [claimId, thisAdvice] of perClaim) {
      const payable = await this.settlement.payableMinor(
        this.dataSource.manager,
        tenantId,
        claimId,
      );
      const [prior] = await this.dataSource.query(
        `SELECT COALESCE(sum(a.amount), 0)::text AS total
           FROM nphies_reconciliation_allocations a
           JOIN nphies_payment_reconciliations r ON r.id = a.reconciliation_id AND r."tenantId" = a."tenantId"
          WHERE a."tenantId" = $1 AND a.claim_id = $2 AND r.status = ANY($3)`,
        [tenantId, claimId, [...ADVISED_STATES]],
      );
      if (payable === null || minorOf(prior.total) + thisAdvice > payable) {
        checks.push({ check: 'OVER_ALLOCATION', claimId });
      }
    }
    if (p.paymentIdentifier) {
      const [dup] = await this.dataSource.query(
        `SELECT 1 FROM nphies_payment_reconciliations
          WHERE "tenantId" = $1 AND payer_id = $2 AND payment_identifier = $3 AND inbound_message_id <> $4 LIMIT 1`,
        [tenantId, payer.id, p.paymentIdentifier.value, message.id],
      );
      if (dup) checks.push({ check: 'DUPLICATE_ADVICE' });
    }
    const status = checks.length > 0 ? 'MISMATCH' : 'ALLOCATED';

    const id = await this.dataSource.transaction(async (m) => {
      const rows = returnedRows<{ id: string }>(
        await m.query(
          `INSERT INTO nphies_payment_reconciliations
             ("tenantId", provider_profile_id, payer_id, inbound_message_id, environment, payment_identifier, payment_date,
              payment_amount, currency, period, status, fee_components, mismatch_checks)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
          [
            tenantId,
            providerProfileId,
            payer.id,
            message.id,
            environment,
            p.paymentIdentifier?.value ?? null,
            p.paymentDate,
            minorText(paymentMinor),
            p.currency,
            p.period ? JSON.stringify(p.period) : null,
            status,
            JSON.stringify(
              resolved
                .flatMap((r) => r.fees as Json[])
                .map((f) => ({
                  component: f.component,
                  amount: f.amount,
                  currency: f.currency,
                })),
            ),
            JSON.stringify(checks),
          ],
        ),
      );
      const rid = rows[0].id;
      for (const r of resolved) {
        await m.query(
          `INSERT INTO nphies_reconciliation_allocations ("tenantId", reconciliation_id, claim_id, amount, currency)
           VALUES ($1,$2,$3,$4,$5)`,
          [tenantId, rid, r.claimId, minorText(r.amountMinor), r.currency],
        );
      }
      if (status === 'ALLOCATED') {
        await this.settlement.recompute(
          tenantId,
          resolved.map((r) => r.claimId),
          m,
        );
      }
      return rid;
    });
    this.logger.log(
      JSON.stringify({
        reconciliationId: id,
        status,
        checks: checks.map((c) => c.check),
      }),
    );
    return { result: 'APPLIED', reconciliationId: id, status };
  }

  // --- operator actions ----------------------------------------------------------------------------------------------

  async resolveMismatch(
    tenantId: string,
    actorUserId: string,
    id: string,
    input: {
      resolution:
        | 'ACCEPTED_WITH_REASON'
        | 'HELD_FOR_PAYER'
        | 'DUPLICATE_IGNORED';
      reasonCode: string;
      note?: string;
    },
  ): Promise<ReconciliationView> {
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(input.reasonCode ?? '')) {
      throw invalid(
        'A reason code is required (upper case, digits and underscores).',
      );
    }
    const row = await this.load(tenantId, id);
    if (row.status !== 'MISMATCH') {
      throw stateConflict('Only a reconciliation in MISMATCH can be resolved.');
    }
    const checks: Array<{ check: string }> = row.mismatch_checks ?? [];
    if (
      input.resolution === 'DUPLICATE_IGNORED' &&
      !checks.some((c) => c.check === 'DUPLICATE_ADVICE')
    ) {
      throw invalid(
        'DUPLICATE_IGNORED applies to a DUPLICATE_ADVICE mismatch only.',
      );
    }
    const next =
      input.resolution === 'ACCEPTED_WITH_REASON'
        ? 'ALLOCATED'
        : input.resolution === 'DUPLICATE_IGNORED'
          ? 'CLOSED_DUPLICATE'
          : 'MISMATCH';
    await this.dataSource.transaction(async (m) => {
      const changed = returnedRows<{ id: string }>(
        await m.query(
          `UPDATE nphies_payment_reconciliations
              SET status = $3, mismatch_resolution = $4, resolution_reason_code = $5, resolution_note = $6,
                  resolved_by_user_id = $7, resolved_at = now(), updated_at = now()
            WHERE id = $1 AND "tenantId" = $2 AND status = 'MISMATCH' RETURNING id`,
          [
            id,
            tenantId,
            next,
            input.resolution,
            input.reasonCode,
            input.note ? input.note.slice(0, 1000) : null,
            actorUserId,
          ],
        ),
      );
      if (changed.length === 0) {
        throw stateConflict('The reconciliation was resolved by someone else.');
      }
      if (next === 'ALLOCATED') {
        const claims: Array<{ claim_id: string }> = await m.query(
          `SELECT claim_id FROM nphies_reconciliation_allocations WHERE reconciliation_id = $1 AND "tenantId" = $2`,
          [id, tenantId],
        );
        await this.settlement.recompute(
          tenantId,
          claims.map((c) => c.claim_id),
          m,
        );
      }
    });
    await this.audit.record({
      tenantId,
      action: NPHIES_RECONCILIATION_AUDIT.MISMATCH_RESOLVED,
      entityType: 'NphiesPaymentReconciliation',
      entityId: id,
      actorUserId,
      after: {
        resolution: input.resolution,
        reasonCode: input.reasonCode,
        status: next,
      },
    });
    return this.get(tenantId, id);
  }

  async confirmReceipt(
    tenantId: string,
    actorUserId: string,
    id: string,
    input: { receivedAmount: number; note?: string },
  ): Promise<ReconciliationView> {
    const row = await this.load(tenantId, id);
    if (row.status === 'MISMATCH') throw mismatchUnresolved();
    if (row.status !== 'ALLOCATED') {
      throw stateConflict(
        'Receipt can be confirmed only for an ALLOCATED reconciliation.',
      );
    }
    let received: bigint;
    try {
      received = toMinor(input.receivedAmount, 'received amount');
    } catch {
      throw invalid(
        'The received amount must be a non-negative amount with at most two decimals.',
      );
    }
    const payment = minorOf(String(row.payment_amount));
    const differs = received !== payment;
    if (differs && !(input.note && input.note.trim().length > 0)) {
      throw invalid(
        'A reason is required when the received amount differs from the payment amount.',
      );
    }
    const next = differs
      ? 'RECEIPT_CONFIRMED_WITH_DIFFERENCE'
      : 'RECEIPT_CONFIRMED';
    await this.dataSource.transaction(async (m) => {
      const changed = returnedRows<{ id: string }>(
        await m.query(
          `UPDATE nphies_payment_reconciliations
              SET status = $3, received_amount = $4, bank_receipt_confirmed_by_user_id = $5, confirmed_at = now(),
                  confirmation_note = $6,
                  mismatch_checks = CASE WHEN $7::boolean THEN mismatch_checks || '[{"check":"BANK_RECEIPT_DIFFERS"}]'::jsonb ELSE mismatch_checks END,
                  updated_at = now()
            WHERE id = $1 AND "tenantId" = $2 AND status = 'ALLOCATED' RETURNING id`,
          [
            id,
            tenantId,
            next,
            minorText(received),
            actorUserId,
            input.note ? input.note.slice(0, 1000) : null,
            differs,
          ],
        ),
      );
      if (changed.length === 0) {
        throw stateConflict('The reconciliation changed state; reload it.');
      }
      const claims: Array<{ claim_id: string }> = await m.query(
        `SELECT claim_id FROM nphies_reconciliation_allocations WHERE reconciliation_id = $1 AND "tenantId" = $2`,
        [id, tenantId],
      );
      await this.settlement.recompute(
        tenantId,
        claims.map((c) => c.claim_id),
        m,
      );
    });
    await this.audit.record({
      tenantId,
      action: NPHIES_RECONCILIATION_AUDIT.RECEIPT_CONFIRMED,
      entityType: 'NphiesPaymentReconciliation',
      entityId: id,
      actorUserId,
      after: { status: next, differs },
    });
    return this.get(tenantId, id);
  }

  // --- read ----------------------------------------------------------------------------------------------------------

  async get(tenantId: string, id: string): Promise<ReconciliationView> {
    const row = await this.load(tenantId, id);
    const alloc: Array<{ claim_id: string; amount: string; currency: string }> =
      await this.dataSource.query(
        `SELECT claim_id, amount::text AS amount, currency FROM nphies_reconciliation_allocations
          WHERE reconciliation_id = $1 AND "tenantId" = $2 ORDER BY created_at, id`,
        [id, tenantId],
      );
    return {
      id: row.id,
      status: row.status,
      paymentIdentifier: row.payment_identifier,
      paymentDate: row.payment_date
        ? String(
            row.payment_date instanceof Date
              ? row.payment_date.toISOString()
              : row.payment_date,
          ).slice(0, 10)
        : null,
      paymentAmount: String(row.payment_amount),
      currency: row.currency,
      receivedAt: row.received_at,
      mismatchChecks: row.mismatch_checks ?? [],
      mismatchResolution: row.mismatch_resolution,
      resolutionReasonCode: row.resolution_reason_code,
      receivedAmount:
        row.received_amount === null ? null : String(row.received_amount),
      confirmedAt: row.confirmed_at,
      feeComponents: row.fee_components,
      allocations: alloc.map((a) => ({
        claimId: a.claim_id,
        amount: a.amount,
        currency: a.currency,
      })),
    };
  }

  async list(
    tenantId: string,
    filter: { status?: string } = {},
  ): Promise<
    Array<
      Pick<
        ReconciliationView,
        'id' | 'status' | 'paymentAmount' | 'currency' | 'receivedAt'
      >
    >
  > {
    const rows: Json[] = await this.dataSource.query(
      `SELECT id, status, payment_amount::text AS payment_amount, currency, received_at
         FROM nphies_payment_reconciliations
        WHERE "tenantId" = $1 AND ($2::text IS NULL OR status = $2)
        ORDER BY received_at DESC LIMIT 200`,
      [tenantId, filter.status ?? null],
    );
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      paymentAmount: r.payment_amount,
      currency: r.currency,
      receivedAt: r.received_at,
    }));
  }

  private async load(tenantId: string, id: string): Promise<Json> {
    if (!isUuid(id)) throw notFound();
    const [row] = await this.dataSource.query(
      `SELECT * FROM nphies_payment_reconciliations WHERE id = $1 AND "tenantId" = $2`,
      [id, tenantId],
    );
    if (!row) throw notFound();
    return row;
  }
}
