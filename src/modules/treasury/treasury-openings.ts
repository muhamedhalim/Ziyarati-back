import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { CAPTURED_PAYMENT_STATUSES_SQL } from '../payments/payment-status-sql';
import { assertSupportedCurrency } from '../finance-periods/finance-currency';
import { ensureClearing, type TreasuryAccountRef } from './treasury-accounts';
import {
  recordTreasuryMovement,
  type RecordedMovement,
} from './treasury-movements';

/**
 * Opening balances and the system-calculated clearing opening (spec 018, T056,
 * T057, US7, OD-11).
 */

// ───────────────────────── account opening balances ──────────────────────── //

export const openingSourceKey = (accountId: string): string =>
  `opening:${accountId}`;

/**
 * Posts an account's opening balance, ONCE (source key `opening:{accountId}`).
 * Refused for the gateway-clearing account (its opening is calculated and needs
 * the Owner's approval, OD-11), after the first month close (use an adjustment
 * instead), and when one already exists (409 `OPENING_BALANCE_EXISTS`).
 */
export async function recordOpeningBalance(
  m: EntityManager,
  input: {
    account: TreasuryAccountRef;
    amountCents: number;
    actorId: string | null;
    /** The approval of a clearing-opening proposal posts through here too. */
    allowClearing?: boolean;
    reason?: string;
  },
): Promise<RecordedMovement> {
  const { account } = input;
  if (account.kind === 'GATEWAY_CLEARING' && !input.allowClearing) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message:
        'The gateway clearing opening is calculated by the system and posted on approval',
    });
  }
  const [{ closed }] = (await m.query(
    `SELECT COUNT(*)::int AS closed FROM "financial_periods"
      WHERE "tenantId" = $1 AND "status" = 'CLOSED'`,
    [account.tenantId],
  )) as Array<{ closed: number }>;
  if (closed > 0 && !input.allowClearing) {
    throw new AppError(ErrorCode.PERIOD_CLOSED, {
      message:
        'A month has already been closed: record an adjustment instead of an opening balance',
    });
  }
  const recorded = await recordTreasuryMovement(m, {
    account,
    direction: 'IN',
    amountCents: input.amountCents,
    currency: account.currency,
    category: 'OPENING_BALANCE',
    sourceType: 'opening',
    sourceId: account.id,
    sourceKey: openingSourceKey(account.id),
    createdByUserId: input.actorId,
    reason: input.reason ?? 'Opening balance',
    requireTracked: true,
  });
  if (!recorded) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'Treasury tracking has not started for this clinic',
    });
  }
  if (!recorded.created) {
    throw new AppError(ErrorCode.OPENING_BALANCE_EXISTS, {
      publicContext: { accountId: account.id },
    });
  }
  return recorded;
}

// ───────────────────────── clearing opening (OD-11) ──────────────────────── //

export interface ClearingOpeningCalculation {
  currency: string;
  /** Σ (captured − refunded before go-live) over captures not yet paid out at go-live. */
  amountCents: number;
  trackingStartedAt: Date;
  /** Captured gateway payments before go-live, with how each was treated. */
  includedPaymentIds: string[];
  paidOutPaymentIds: string[];
  capturedCents: number;
  paidOutCents: number;
  refundedCents: number;
}

/**
 * The gateway-clearing opening for a currency, calculated from recorded
 * payments, refunds and settlements — ONE statement (spec 018, R7, OD-11):
 *
 *   captured clinic gateway payments with `paid_at` before treasury go-live
 *   − those already paid out (their settlement was PAID before go-live)
 *   − refunds completed before go-live on the payments still waiting for payout.
 *
 * (Per payment, so a refunded payment that was also paid out is never
 * subtracted twice.) Counter payments never touch clearing. Returns `null` when
 * treasury tracking has not started.
 */
export async function proposeClearingOpening(
  m: EntityManager,
  tenantId: string,
  currencyRaw: string,
): Promise<ClearingOpeningCalculation | null> {
  const currency = assertSupportedCurrency(currencyRaw);
  const settings = await readFinanceSettings(m, tenantId);
  const started = settings.treasuryTrackingStartedAt;
  if (!started) return null;

  const rows = (await m.query(
    `SELECT p."id", p."amount",
            EXISTS (SELECT 1 FROM "settlement_items" si
                      JOIN "settlements" st ON st."id" = si."settlement_id"
                     WHERE si."payment_id" = p."id" AND st."status" = 'PAID'
                       AND st."paid_at" < $3) AS paid_out,
            COALESCE((SELECT SUM(r."amount") FROM "refunds" r
                       WHERE r."paymentId" = p."id" AND r."status" = 'SUCCEEDED'
                         AND COALESCE(r."completed_at", r."created_at") < $3), 0) AS refunded
       FROM "payments" p
      WHERE p."tenantId" = $1 AND p."currency" = $2
        AND p."gateway" <> 'counter'
        AND p."purpose" IN ('BOOKING', 'MANUAL')
        AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
        AND p."deleted_at" IS NULL
        AND p."paid_at" < $3
      ORDER BY p."id"`,
    [tenantId, currency, started],
  )) as Array<{
    id: string;
    amount: string;
    paid_out: boolean;
    refunded: string;
  }>;

  const included: string[] = [];
  const paidOut: string[] = [];
  let captured = 0;
  let paidOutCents = 0;
  let refunded = 0;
  let amount = 0;
  for (const r of rows) {
    const gross = toCents(r.amount);
    captured += gross;
    if (r.paid_out) {
      paidOut.push(r.id);
      paidOutCents += gross;
      continue;
    }
    const back = Math.min(toCents(r.refunded), gross);
    included.push(r.id);
    refunded += back;
    amount += gross - back;
  }
  return {
    currency,
    amountCents: amount,
    trackingStartedAt: started,
    includedPaymentIds: included,
    paidOutPaymentIds: paidOut,
    capturedCents: captured,
    paidOutCents,
    refundedCents: refunded,
  };
}

/** Largest list of ids kept in the proposal's metadata (no PII — ids only). */
const MAX_LISTED_IDS = 500;

export interface ClearingOpeningProposal {
  adjustmentId: string;
  accountId: string;
  amountCents: number;
  created: boolean;
}

/**
 * Writes the PROPOSED CLEARING_OPENING adjustment for a currency (system
 * proposer, so approving it is never a self-approval). Nothing is posted until
 * an approver accepts it. Returns `null` when there is nothing to open (new
 * tenants start at 0) and the existing PROPOSED/APPROVED one when there is one
 * already (the partial unique index decides).
 */
export async function createClearingOpeningProposal(
  m: EntityManager,
  tenantId: string,
  currency: string,
): Promise<ClearingOpeningProposal | null> {
  const calc = await proposeClearingOpening(m, tenantId, currency);
  if (!calc || calc.amountCents <= 0) return null;
  const account = await ensureClearing(m, tenantId, calc.currency);

  const metadata = {
    currency: calc.currency,
    trackingStartedAt: calc.trackingStartedAt.toISOString(),
    capturedAmount: fromCents(calc.capturedCents),
    paidOutAmount: fromCents(calc.paidOutCents),
    refundedAmount: fromCents(calc.refundedCents),
    includedPaymentCount: calc.includedPaymentIds.length,
    includedPaymentIds: calc.includedPaymentIds.slice(0, MAX_LISTED_IDS),
    paidOutPaymentCount: calc.paidOutPaymentIds.length,
    truncated: calc.includedPaymentIds.length > MAX_LISTED_IDS,
  };
  const inserted = (await m.query(
    `INSERT INTO "treasury_adjustments"
       ("tenantId", "accountId", "amount", "source", "metadata", "status", "reason", "proposed_by_user_id")
     VALUES ($1, $2, $3, 'CLEARING_OPENING', $4::jsonb, 'PROPOSED', $5, NULL)
     ON CONFLICT ("accountId") WHERE "source" = 'CLEARING_OPENING' AND "status" IN ('PROPOSED','APPROVED')
     DO NOTHING
     RETURNING "id"`,
    [
      tenantId,
      account.id,
      fromCents(calc.amountCents),
      JSON.stringify(metadata),
      'Calculated opening balance of gateway clearing at treasury go-live',
    ],
  )) as Array<{ id: string }>;
  if (inserted[0]) {
    return {
      adjustmentId: inserted[0].id,
      accountId: account.id,
      amountCents: calc.amountCents,
      created: true,
    };
  }
  const [existing] = (await m.query(
    `SELECT "id", "amount" FROM "treasury_adjustments"
      WHERE "tenantId" = $1 AND "accountId" = $2 AND "source" = 'CLEARING_OPENING'
        AND "status" IN ('PROPOSED','APPROVED')`,
    [tenantId, account.id],
  )) as Array<{ id: string; amount: string }>;
  return {
    adjustmentId: existing.id,
    accountId: account.id,
    amountCents: toCents(existing.amount),
    created: false,
  };
}
