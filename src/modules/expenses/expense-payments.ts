import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents } from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import {
  ensureCashBox,
  loadAccount,
  type TreasuryAccountRef,
} from '../treasury/treasury-accounts';
import { recordTreasuryMovement } from '../treasury/treasury-movements';
import { newId, syncExpenseBalance, type ExpenseRow } from './expense-core';

/**
 * Writing an expense payment or a payee refund (T074/T075, FR-013): the payment
 * row, its treasury movement and the balance sync, in the CALLER's transaction
 * and under the caller's expense row lock. A plain function so the create route
 * (pay now), the payments route and nothing else share one implementation.
 */

export const EXPENSE_PAYMENT_METHODS = ['cash', 'card', 'bank_transfer'] as const;
export type ExpensePaymentMethod = (typeof EXPENSE_PAYMENT_METHODS)[number];

/** Is the account inside the caller's scope? A clinic-wide caller reaches every account. */
const accountVisible = (scope: BranchScope, branchId: string | null): boolean =>
  scope.branchIds === null ||
  (branchId !== null && scope.branchIds.includes(branchId));

/**
 * Resolves and validates the account an expense is paid from (or refunded to):
 * the clinic's own, open, in the expense currency, not gateway clearing, in the
 * caller's scope (a foreign or out-of-scope account is a 404), and consistent
 * with the method — cash comes from a CASH_BOX, card / bank transfer from a BANK.
 */
export async function resolveExpenseAccount(
  m: EntityManager,
  tenantId: string,
  input: {
    accountId: string | null | undefined;
    method: ExpensePaymentMethod;
    currency: string;
    scope: BranchScope;
    /** The branch whose cash box pays when no account is named (cash only). */
    cashBoxBranchId?: string | null;
    lock?: 'update' | 'share';
  },
): Promise<TreasuryAccountRef> {
  let account: TreasuryAccountRef;
  if (input.accountId) {
    account = await loadAccount(m, tenantId, input.accountId, input.lock);
  } else if (input.method === 'cash' && input.cashBoxBranchId) {
    account = await ensureCashBox(
      m,
      tenantId,
      input.cashBoxBranchId,
      input.currency,
    );
    if (input.lock) {
      account = await loadAccount(m, tenantId, account.id, input.lock);
    }
  } else {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: 'Choose the account the money moves through',
      publicContext: { field: 'treasuryAccountId' },
    });
  }
  if (
    !accountVisible(input.scope, account.branchId) ||
    account.kind === 'GATEWAY_CLEARING'
  ) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
  }
  if (account.archivedAt) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'The account is archived',
    });
  }
  if (account.currency !== input.currency.trim().toUpperCase()) {
    throw new AppError(ErrorCode.CURRENCY_MISMATCH);
  }
  const expectedKind = input.method === 'cash' ? 'CASH_BOX' : 'BANK';
  if (account.kind !== expectedKind) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        input.method === 'cash'
          ? 'Cash is paid from a cash box'
          : 'Card and bank-transfer payments go through a bank account',
      publicContext: { field: 'treasuryAccountId' },
    });
  }
  return account;
}

export interface ExpensePaymentResult {
  paymentId: string;
  movementId: string;
  amountCents: number;
  paidCents: number;
  paymentStatus: string;
}

/**
 * Pays `amountCents` of a POSTED expense: an OUT movement on the account, the
 * payment row and the balance sync. The expense row must already be locked by
 * the caller. Refuses (409) when the payment would exceed the balance due.
 */
export async function recordExpensePayment(
  m: EntityManager,
  a: {
    expense: ExpenseRow;
    account: TreasuryAccountRef;
    method: ExpensePaymentMethod;
    amountCents: number;
    paidOn: string;
    idempotencyKey: string | null;
    actorId: string | null;
  },
): Promise<ExpensePaymentResult> {
  if (a.expense.kind !== 'EXPENSE' || a.expense.status !== 'POSTED') {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'Only a posted expense can be paid',
    });
  }
  if (!Number.isInteger(a.amountCents) || a.amountCents <= 0) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'The payment amount must be positive',
    });
  }
  const paymentId = newId();
  const movement = await recordTreasuryMovement(m, {
    account: a.account,
    direction: 'OUT',
    amountCents: a.amountCents,
    currency: a.expense.currency,
    category: 'EXPENSE_PAYMENT',
    paymentMethod: a.method,
    businessDate: a.paidOn,
    sourceType: 'expense_payment',
    sourceId: paymentId,
    sourceKey: `expense-payment:${paymentId}`,
    createdByUserId: a.actorId,
    requireTracked: true,
  });
  if (!movement) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'Treasury tracking has not started for this clinic',
    });
  }
  await m.query(
    `INSERT INTO "expense_payments"
       ("id", "tenantId", "expenseId", "amount", "paid_on", "method", "treasuryAccountId",
        "treasuryMovementId", "idempotency_key", "created_by_user_id")
     VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10)`,
    [
      paymentId,
      a.expense.tenantId,
      a.expense.id,
      fromCents(a.amountCents),
      a.paidOn,
      a.method,
      a.account.id,
      movement.id,
      a.idempotencyKey,
      a.actorId,
    ],
  );
  const synced = await syncExpenseBalance(m, a.expense.tenantId, a.expense.id);
  return {
    paymentId,
    movementId: movement.id,
    amountCents: a.amountCents,
    paidCents: synced.paidCents,
    paymentStatus: synced.paymentStatus,
  };
}

/**
 * A payee refund of (part of) a payment: an IN movement, a NEGATIVE payment row
 * that reverses the original, and the balance sync. The caller holds the expense
 * lock and has checked `amountCents` against what is still refundable.
 */
export async function recordPayeeRefund(
  m: EntityManager,
  a: {
    expense: ExpenseRow;
    account: TreasuryAccountRef;
    method: ExpensePaymentMethod;
    originalPaymentId: string;
    amountCents: number;
    paidOn: string;
    reason: string;
    idempotencyKey: string | null;
    actorId: string | null;
  },
): Promise<ExpensePaymentResult> {
  const paymentId = newId();
  const movement = await recordTreasuryMovement(m, {
    account: a.account,
    direction: 'IN',
    amountCents: a.amountCents,
    currency: a.expense.currency,
    category: 'EXPENSE_REFUND',
    paymentMethod: a.method,
    businessDate: a.paidOn,
    sourceType: 'expense_payment',
    sourceId: paymentId,
    sourceKey: `expense-payment:${paymentId}`,
    createdByUserId: a.actorId,
    reason: a.reason,
    requireTracked: true,
  });
  if (!movement) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'Treasury tracking has not started for this clinic',
    });
  }
  await m.query(
    `INSERT INTO "expense_payments"
       ("id", "tenantId", "expenseId", "amount", "paid_on", "method", "treasuryAccountId",
        "treasuryMovementId", "reverses_payment_id", "idempotency_key", "reason", "created_by_user_id")
     VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12)`,
    [
      paymentId,
      a.expense.tenantId,
      a.expense.id,
      fromCents(-a.amountCents),
      a.paidOn,
      a.method,
      a.account.id,
      movement.id,
      a.originalPaymentId,
      a.idempotencyKey,
      a.reason,
      a.actorId,
    ],
  );
  const synced = await syncExpenseBalance(m, a.expense.tenantId, a.expense.id);
  return {
    paymentId,
    movementId: movement.id,
    amountCents: -a.amountCents,
    paidCents: synced.paidCents,
    paymentStatus: synced.paymentStatus,
  };
}
