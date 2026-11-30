import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents } from '../../common/utils/money.util';
import {
  isTrackedAt,
  readFinanceSettings,
} from '../finance-periods/finance-settings';
import {
  ensureCashBox,
  ensureClearing,
  ensureDefaultBank,
  loadAccount,
  type TreasuryAccountRef,
} from './treasury-accounts';
import {
  recordTreasuryMovement,
  type RecordedMovement,
} from './treasury-movements';

/**
 * The write-path hooks that put money events into the treasury ledger (spec
 * 018, internal-hooks §1, T060–T063). Plain functions over the caller's
 * `EntityManager` — each runs in the SAME transaction as the money event it
 * mirrors and is idempotent by its source key (`payment:{id}:collect`,
 * `refund:{id}:paid`, `payment:{id}:capture`, `settlement:{id}:*`).
 *
 * Every hook first asks whether treasury was tracking at the event's instant
 * (Q4, R11): before the go-live it writes — and resolves — nothing.
 */

async function trackedAt(
  m: EntityManager,
  tenantId: string,
  at: Date,
): Promise<boolean> {
  const settings = await readFinanceSettings(m, tenantId);
  return isTrackedAt(settings.treasuryTrackingStartedAt, at);
}

/** A bank or cash-box account the caller named, checked to be this clinic's, in `currency`, and open. */
export async function resolveChosenAccount(
  m: EntityManager,
  tenantId: string,
  accountId: string,
  currency: string,
  kinds: ReadonlyArray<TreasuryAccountRef['kind']>,
): Promise<TreasuryAccountRef> {
  const account = await loadAccount(m, tenantId, accountId);
  if (!kinds.includes(account.kind) || account.archivedAt) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
  }
  if (account.currency !== currency.trim().toUpperCase()) {
    throw new AppError(ErrorCode.CURRENCY_MISMATCH);
  }
  return account;
}

// ───────────────────────────── counter payment ───────────────────────────── //

export interface CounterPaymentMovementInput {
  tenantId: string;
  paymentId: string;
  /** `cash` goes to a cash box; anything else (card, bank transfer) to a bank account. */
  method: string;
  amountCents: number;
  currency: string;
  /** The invoice's branch; NULL for a branchless invoice. */
  invoiceBranchId: string | null;
  /** Required for cash on a branchless invoice. */
  requestedBranchId?: string | null;
  treasuryAccountId?: string | null;
  paidAt: Date;
  actorUserId: string | null;
}

async function assertLiveBranch(
  m: EntityManager,
  tenantId: string,
  branchId: string,
): Promise<void> {
  const rows: unknown[] = await m.query(
    `SELECT 1 FROM "branches" WHERE "id" = $1 AND "tenantId" = $2 AND "deleted_at" IS NULL`,
    [branchId, tenantId],
  );
  if (rows.length === 0) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
  }
}

/**
 * Counter money → treasury (T060): cash into the invoice branch's cash box (a
 * branchless invoice needs an explicit branch), card / bank transfer into the
 * chosen bank account or the clinic's default. `payment:{id}:collect`.
 */
export async function recordCounterPaymentMovement(
  m: EntityManager,
  a: CounterPaymentMovementInput,
): Promise<RecordedMovement | null> {
  if (!(await trackedAt(m, a.tenantId, a.paidAt))) return null;

  let account: TreasuryAccountRef;
  if (a.method === 'cash') {
    const branchId = a.invoiceBranchId ?? a.requestedBranchId ?? null;
    if (!branchId) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Name the branch whose cash box receives this payment',
        publicContext: { field: 'branchId', reason: 'CASH_BRANCH_REQUIRED' },
      });
    }
    // A branch the CALLER named must be a live branch of this clinic.
    if (!a.invoiceBranchId) await assertLiveBranch(m, a.tenantId, branchId);
    account = await ensureCashBox(m, a.tenantId, branchId, a.currency);
  } else if (a.treasuryAccountId) {
    account = await resolveChosenAccount(
      m,
      a.tenantId,
      a.treasuryAccountId,
      a.currency,
      ['BANK'],
    );
  } else {
    account = await ensureDefaultBank(m, a.tenantId, a.currency);
  }
  return recordTreasuryMovement(m, {
    account,
    direction: 'IN',
    amountCents: a.amountCents,
    currency: a.currency,
    category: 'PATIENT_COLLECTION',
    paymentMethod: a.method,
    occurredAt: a.paidAt,
    sourceType: 'payment',
    sourceId: a.paymentId,
    sourceKey: `payment:${a.paymentId}:collect`,
    createdByUserId: a.actorUserId,
    skipTrackingCheck: true,
  });
}

// ─────────────────────────────── refunds ─────────────────────────────────── //

export interface RefundMovementInput {
  tenantId: string;
  refundId: string;
  paymentId: string;
  amountCents: number;
  completedAt: Date;
  /** The account a counter refund was told to pay from (`refunds.treasury_account_id`). */
  treasuryAccountId?: string | null;
}

/**
 * Refund completion → treasury (T061, R7): an ONLINE refund goes OUT of gateway
 * clearing; a COUNTER refund goes OUT of the account named at creation, else the
 * account that received the original payment, else the method's default (the
 * branch cash box / default bank). Automatic event: a closed month shifts it
 * forward with `original_business_date` kept. `refund:{id}:paid`.
 */
export async function recordRefundMovement(
  m: EntityManager,
  a: RefundMovementInput,
): Promise<RecordedMovement | null> {
  if (!(await trackedAt(m, a.tenantId, a.completedAt))) return null;

  const [p] = (await m.query(
    `SELECT "gateway", "currency", "branchId", "payment_method" FROM "payments"
      WHERE "id" = $1 AND "tenantId" = $2`,
    [a.paymentId, a.tenantId],
  )) as Array<{
    gateway: string;
    currency: string;
    branchId: string | null;
    payment_method: string | null;
  }>;
  if (!p) return null;
  const currency = p.currency.trim().toUpperCase();

  let account: TreasuryAccountRef;
  let method: string | null = p.payment_method;
  if (p.gateway !== 'counter') {
    account = await ensureClearing(m, a.tenantId, currency);
    method = 'gateway';
  } else if (a.treasuryAccountId) {
    account = await resolveChosenAccount(
      m,
      a.tenantId,
      a.treasuryAccountId,
      currency,
      ['BANK', 'CASH_BOX'],
    );
  } else {
    const [original] = (await m.query(
      `SELECT "accountId" FROM "treasury_movements"
        WHERE "tenantId" = $1 AND "source_key" = $2`,
      [a.tenantId, `payment:${a.paymentId}:collect`],
    )) as Array<{ accountId: string }>;
    if (original) {
      account = await loadAccount(m, a.tenantId, original.accountId);
    } else if (p.payment_method === 'cash' && p.branchId) {
      account = await ensureCashBox(m, a.tenantId, p.branchId, currency);
    } else {
      account = await ensureDefaultBank(m, a.tenantId, currency);
    }
  }
  return recordTreasuryMovement(m, {
    account,
    direction: 'OUT',
    amountCents: a.amountCents,
    currency,
    category: 'PATIENT_REFUND',
    paymentMethod: method,
    occurredAt: a.completedAt,
    sourceType: 'refund',
    sourceId: a.refundId,
    sourceKey: `refund:${a.refundId}:paid`,
    skipTrackingCheck: true,
  });
}

// ─────────────────────────── online capture (outbox) ─────────────────────── //

/**
 * An online capture → gateway clearing IN (T062). Called by the treasury
 * consumer of `PaymentOutcomeService.applyPaid` in its own short transaction;
 * at-least-once delivery is safe because of the source key
 * `payment:{id}:capture`.
 */
export async function recordOnlineCaptureMovement(
  m: EntityManager,
  a: { tenantId: string; paymentId: string },
): Promise<RecordedMovement | null> {
  const [p] = (await m.query(
    `SELECT "amount", "currency", "gateway", "purpose", "status", "paid_at"
       FROM "payments" WHERE "id" = $1 AND "tenantId" = $2 AND "deleted_at" IS NULL`,
    [a.paymentId, a.tenantId],
  )) as Array<{
    amount: string;
    currency: string;
    gateway: string;
    purpose: string;
    status: string;
    paid_at: Date | null;
  }>;
  // Clinic money captured online only: counter money has its own hook, and add-on /
  // billing payments are the platform's revenue, never the clinic's.
  if (
    !p ||
    p.gateway === 'counter' ||
    !['BOOKING', 'MANUAL'].includes(p.purpose) ||
    !p.paid_at
  ) {
    return null;
  }
  if (!(await trackedAt(m, a.tenantId, p.paid_at))) return null;
  const currency = p.currency.trim().toUpperCase();
  const account = await ensureClearing(m, a.tenantId, currency);
  return recordTreasuryMovement(m, {
    account,
    direction: 'IN',
    amountCents: Math.round(Number(p.amount) * 100),
    currency,
    category: 'GATEWAY_CAPTURE',
    paymentMethod: 'gateway',
    occurredAt: p.paid_at,
    sourceType: 'payment',
    sourceId: a.paymentId,
    sourceKey: `payment:${a.paymentId}:capture`,
    skipTrackingCheck: true,
  });
}

// ───────────────────────────────── payouts ───────────────────────────────── //

export interface PayoutMovementInput {
  tenantId: string;
  settlementId: string;
  currency: string;
  grossCents: number;
  netCents: number;
  paidAt: Date;
}

/**
 * A payout reaching PAID → treasury (T063, R7/R9): clearing OUT for the net
 * (a TRANSFER), clearing OUT for the fee (gross − net: every deduction on the
 * payout) and bank IN for the net. Keys `settlement:{id}:out|fee|in`. INTERNAL
 * settlements are never mirrored here (OD-9: the platform never marks them paid).
 * The fee EXPENSE itself is `recordPayoutFeeExpense` (expenses/expense-system.ts), linked to the fee movement written here.
 */
export async function recordPayoutMovements(
  m: EntityManager,
  a: PayoutMovementInput,
): Promise<RecordedMovement[]> {
  if (!(await trackedAt(m, a.tenantId, a.paidAt))) return [];
  const currency = a.currency.trim().toUpperCase();
  const clearing = await ensureClearing(m, a.tenantId, currency);
  const bank = await ensureDefaultBank(m, a.tenantId, currency);
  const base = {
    currency,
    occurredAt: a.paidAt,
    sourceType: 'settlement' as const,
    sourceId: a.settlementId,
    skipTrackingCheck: true,
  };
  const out: RecordedMovement[] = [];
  const push = (r: RecordedMovement | null) => {
    if (r) out.push(r);
  };
  if (a.netCents > 0) {
    push(
      await recordTreasuryMovement(m, {
        ...base,
        account: clearing,
        direction: 'OUT',
        amountCents: a.netCents,
        category: 'TRANSFER',
        paymentMethod: 'gateway',
        sourceKey: `settlement:${a.settlementId}:out`,
      }),
    );
  }
  const feeCents = a.grossCents - a.netCents;
  if (feeCents > 0) {
    push(
      await recordTreasuryMovement(m, {
        ...base,
        account: clearing,
        direction: 'OUT',
        amountCents: feeCents,
        category: 'EXPENSE_PAYMENT',
        paymentMethod: 'gateway',
        reason: `Gateway payout fees ${fromCents(feeCents)}`,
        sourceKey: `settlement:${a.settlementId}:fee`,
      }),
    );
  }
  if (a.netCents > 0) {
    push(
      await recordTreasuryMovement(m, {
        ...base,
        account: bank,
        direction: 'IN',
        amountCents: a.netCents,
        category: 'PAYOUT_RECEIVED',
        paymentMethod: 'bank_transfer',
        sourceKey: `settlement:${a.settlementId}:in`,
      }),
    );
  }
  return out;
}
