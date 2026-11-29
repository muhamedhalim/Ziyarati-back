import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

/**
 * Claim settlement (spec 020, task T161; research R-31, supersedes the R-22 line "RECEIPT_CONFIRMED moves a claim to
 * SETTLED"; data-model S5; XCV; financial CHK028, CHK029). A claim's payer-settlement status is COMPUTED from facts, never
 * set by one event, and it writes nothing but `nphies_claims.status`: no `payments`, `refunds`, Tap or treasury row.
 *
 *   ADJUDICATED -> PAYMENT_ADVISED      allocated in an ALLOCATED (or later) reconciliation
 *   PAYMENT_ADVISED -> PARTIALLY_SETTLED   the allocations in RECEIPT_CONFIRMED reconciliations are below the payable
 *   -> SETTLED                          they are equal to the payable (the R-22 M3 definition: the `benefit` total of the
 *                                       latest COMPLETE adjudication; refined when MISS-01 defines the fee components)
 *   a claim in a RECEIPT_CONFIRMED_WITH_DIFFERENCE reconciliation stays PAYMENT_ADVISED with the flag RECEIPT_DIFFERENCE
 *   until OQ-PLN-05 is answered and an audited resolution exists.
 *
 * Allocations of a MISMATCH, QUARANTINED or CLOSED_DUPLICATE reconciliation count for nothing. Money is compared in integer
 * minor units.
 */

/** Reconciliation states whose allocations are "advised" (the payer's advice stands). */
export const ADVISED_STATES: readonly string[] = [
  'ALLOCATED',
  'RECEIPT_CONFIRMED',
  'RECEIPT_CONFIRMED_WITH_DIFFERENCE',
  'NOTICE_SENT',
  'NOTICE_ACKNOWLEDGED',
];
/** Reconciliation states where the bank receipt was confirmed with the exact payment amount. */
export const CONFIRMED_STATES: readonly string[] = [
  'RECEIPT_CONFIRMED',
  'NOTICE_SENT',
  'NOTICE_ACKNOWLEDGED',
];

export type SettlementStatus =
  | 'ADJUDICATED'
  | 'PAYMENT_ADVISED'
  | 'PARTIALLY_SETTLED'
  | 'SETTLED';
export type SettlementFlag = 'RECEIPT_DIFFERENCE';

export interface SettlementFacts {
  /** The persisted claim status. */
  status: string;
  /** Minor units of the `benefit` total of the latest complete adjudication; null when there is none. */
  payableMinor: bigint | null;
  allocations: Array<{ reconciliationStatus: string; amountMinor: bigint }>;
}

export interface SettlementResult {
  status: string;
  flags: SettlementFlag[];
  advisedMinor: bigint;
  confirmedMinor: bigint;
}

const SETTLEMENT_BASES: ReadonlySet<string> = new Set([
  'ADJUDICATED',
  'PAYMENT_ADVISED',
  'PARTIALLY_SETTLED',
  'SETTLED',
]);

/** Pure: the oracle the service and the spec share. A status outside the settlement family is returned unchanged. */
export function computeSettlement(f: SettlementFacts): SettlementResult {
  let advised = 0n;
  let confirmed = 0n;
  let difference = false;
  for (const a of f.allocations) {
    if (ADVISED_STATES.includes(a.reconciliationStatus))
      advised += a.amountMinor;
    if (CONFIRMED_STATES.includes(a.reconciliationStatus)) {
      confirmed += a.amountMinor;
    }
    if (a.reconciliationStatus === 'RECEIPT_CONFIRMED_WITH_DIFFERENCE') {
      difference = true;
    }
  }
  const flags: SettlementFlag[] = difference ? ['RECEIPT_DIFFERENCE'] : [];
  if (!SETTLEMENT_BASES.has(f.status)) {
    return {
      status: f.status,
      flags,
      advisedMinor: advised,
      confirmedMinor: confirmed,
    };
  }
  let status: string;
  if (advised === 0n) {
    // Nothing is advised: the claim is back to (or stays) ADJUDICATED.
    status = 'ADJUDICATED';
  } else if (difference || confirmed === 0n) {
    status = 'PAYMENT_ADVISED';
  } else if (f.payableMinor !== null && confirmed >= f.payableMinor) {
    status = 'SETTLED';
  } else {
    status = 'PARTIALLY_SETTLED';
  }
  return { status, flags, advisedMinor: advised, confirmedMinor: confirmed };
}

const minor = (text: string | null | undefined): bigint | null => {
  if (text === null || text === undefined) return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(text));
  if (!m) return null;
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
};

@Injectable()
export class ClaimSettlementService {
  private readonly logger = new Logger('NphiesClaimSettlement');

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** The adjudicated payable of a claim in minor units (R-22 M3): the `benefit` total of its latest complete adjudication. */
  async payableMinor(
    m: EntityManager,
    tenantId: string,
    claimId: string,
  ): Promise<bigint | null> {
    const rows: Array<{ benefit: string | null }> = await m.query(
      `SELECT totals->>'benefit' AS benefit FROM nphies_adjudications
        WHERE "tenantId" = $1 AND subject_type = 'CLAIM' AND subject_id = $2
          AND processing_outcome = 'complete' AND incomplete_response = false
        ORDER BY received_at DESC, created_at DESC LIMIT 1`,
      [tenantId, claimId],
    );
    return minor(rows[0]?.benefit ?? null);
  }

  async facts(
    m: EntityManager,
    tenantId: string,
    claimId: string,
  ): Promise<SettlementFacts | null> {
    const [claim] = await m.query(
      `SELECT status FROM nphies_claims WHERE id = $1 AND "tenantId" = $2`,
      [claimId, tenantId],
    );
    if (!claim) return null;
    const alloc: Array<{ status: string; amount: string }> = await m.query(
      `SELECT r.status, a.amount::text AS amount
         FROM nphies_reconciliation_allocations a
         JOIN nphies_payment_reconciliations r ON r.id = a.reconciliation_id AND r."tenantId" = a."tenantId"
        WHERE a."tenantId" = $1 AND a.claim_id = $2`,
      [tenantId, claimId],
    );
    return {
      status: claim.status,
      payableMinor: await this.payableMinor(m, tenantId, claimId),
      allocations: alloc.map((a) => ({
        reconciliationStatus: a.status,
        amountMinor: minor(a.amount) ?? 0n,
      })),
    };
  }

  /** Recomputes and stores the status of each claim. Only `nphies_claims.status` is written (the snapshot is frozen). */
  async recompute(
    tenantId: string,
    claimIds: string[],
    manager?: EntityManager,
  ): Promise<void> {
    const run = async (m: EntityManager) => {
      for (const claimId of [...new Set(claimIds)]) {
        const facts = await this.facts(m, tenantId, claimId);
        if (!facts || !SETTLEMENT_BASES.has(facts.status)) continue;
        const next = computeSettlement(facts).status;
        if (next === facts.status) continue;
        await m.query(
          `UPDATE nphies_claims SET status = $3, updated_at = now()
            WHERE id = $1 AND "tenantId" = $2 AND status = $4`,
          [claimId, tenantId, next, facts.status],
        );
        this.logger.log(
          JSON.stringify({ claimId, status: next, event: 'SETTLEMENT' }),
        );
      }
    };
    if (manager) await run(manager);
    else await this.dataSource.transaction(run);
  }

  /** What the screen shows for a claim: the status inputs and the `RECEIPT_DIFFERENCE` flag. Read only. */
  async describe(
    tenantId: string,
    claimId: string,
  ): Promise<{
    status: string;
    payable: string | null;
    advised: string;
    confirmed: string;
    flags: SettlementFlag[];
  } | null> {
    const facts = await this.facts(this.dataSource.manager, tenantId, claimId);
    if (!facts) return null;
    const r = computeSettlement(facts);
    const text = (v: bigint) =>
      `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;
    return {
      status: facts.status,
      payable: facts.payableMinor === null ? null : text(facts.payableMinor),
      advised: text(r.advisedMinor),
      confirmed: text(r.confirmedMinor),
      flags: r.flags,
    };
  }
}
