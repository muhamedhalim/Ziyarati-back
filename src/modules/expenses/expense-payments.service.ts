import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { recordTransition } from '../finance-periods/finance-transitions';
import {
  expenseMutableInScope,
  expenseVisibleInScope,
  lockExpense,
  type ExpenseRow,
} from './expense-core';
import {
  recordExpensePayment,
  recordPayeeRefund,
  resolveExpenseAccount,
  type ExpensePaymentMethod,
  type ExpensePaymentResult,
} from './expense-payments';
import type {
  PayExpenseDto,
  RefundExpensePaymentDto,
} from './dto/expenses.dto';

interface PaymentCtx {
  key: string;
  actorId: string | null;
  scope: BranchScope;
}

type PaymentRow = {
  id: string;
  amount: string;
  method: ExpensePaymentMethod;
  treasuryAccountId: string;
  reverses_payment_id: string | null;
  idempotency_key: string | null;
};

const view = (r: ExpensePaymentResult, replay: boolean) => ({
  paymentId: r.paymentId,
  movementId: r.movementId,
  amount: fromCents(r.amountCents),
  paid: fromCents(r.paidCents),
  paymentStatus: r.paymentStatus,
  replay,
});

/** Paying an expense after creation and refunding a payment (T075). Needs `expenses.manage`. */
@Injectable()
export class ExpensePaymentsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  async pay(tenantId: string, id: string, dto: PayExpenseDto, ctx: PaymentCtx) {
    const amountCents = toCents(dto.amount);
    const outcome = await this.dataSource.transaction(async (m) => {
      const expense = await this.lockForChange(m, tenantId, id, ctx.scope);

      const prior = await this.findByKey(m, tenantId, ctx.key);
      if (prior) {
        if (
          prior.reverses_payment_id !== null ||
          toCents(prior.amount) !== amountCents ||
          prior.method !== dto.method ||
          (dto.treasuryAccountId !== undefined &&
            prior.treasuryAccountId !== dto.treasuryAccountId)
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { replay: true as const, expense, result: await this.replayOf(m, tenantId, prior, id) };
      }

      const account = await resolveExpenseAccount(m, tenantId, {
        accountId: dto.treasuryAccountId,
        method: dto.method,
        currency: expense.currency,
        scope: ctx.scope,
        cashBoxBranchId: expense.branchId,
        lock: 'update',
      });
      const result = await recordExpensePayment(m, {
        expense,
        account,
        method: dto.method,
        amountCents,
        paidOn: dto.paidOn,
        idempotencyKey: ctx.key,
        actorId: ctx.actorId,
      });
      await recordTransition(m, tenantId, {
        entityType: 'expense',
        entityId: id,
        fromStatus: expense.status,
        toStatus: expense.status,
        actorId: ctx.actorId,
        metadata: {
          event: 'paid',
          paymentId: result.paymentId,
          amount: fromCents(amountCents),
          currency: expense.currency,
          paymentStatus: result.paymentStatus,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { replay: false as const, expense, result };
    });

    if (!outcome.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        action: 'finance.expense.paid',
        entityType: 'expense',
        entityId: id,
        entityLabel: outcome.expense.payee,
        after: {
          amount: fromCents(amountCents),
          currency: outcome.expense.currency,
          paymentStatus: outcome.result.paymentStatus,
        },
      });
    }
    return view(outcome.result, outcome.replay);
  }

  /** A payee refunds (part of) a payment: money comes back into an account (FR-015, S4.3). */
  async refund(
    tenantId: string,
    id: string,
    paymentId: string,
    dto: RefundExpensePaymentDto,
    ctx: PaymentCtx,
  ) {
    const amountCents = toCents(dto.amount);
    const outcome = await this.dataSource.transaction(async (m) => {
      const expense = await this.lockForChange(m, tenantId, id, ctx.scope);

      const prior = await this.findByKey(m, tenantId, ctx.key);
      if (prior) {
        if (
          prior.reverses_payment_id !== paymentId ||
          -toCents(prior.amount) !== amountCents
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { replay: true as const, expense, result: await this.replayOf(m, tenantId, prior, id) };
      }

      if (expense.status === 'VOID') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'A voided expense has no payments to refund',
        });
      }
      const [original] = (await m.query(
        `SELECT "id", "amount", "method", "treasuryAccountId", "reverses_payment_id", "idempotency_key"
           FROM "expense_payments"
          WHERE "tenantId" = $1 AND "expenseId" = $2 AND "id" = $3`,
        [tenantId, id, paymentId],
      )) as PaymentRow[];
      if (!original || original.reverses_payment_id !== null) {
        throw new AppError(ErrorCode.NOT_FOUND, { message: 'Payment not found' });
      }
      const [{ refunded }] = (await m.query(
        `SELECT COALESCE(-SUM("amount"), 0) AS refunded FROM "expense_payments"
          WHERE "tenantId" = $1 AND "reverses_payment_id" = $2`,
        [tenantId, paymentId],
      )) as Array<{ refunded: string }>;
      const refundable = toCents(original.amount) - toCents(refunded);
      if (amountCents > refundable) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The refund is more than what is left of this payment',
          publicContext: { reason: 'OVER_REFUND', refundable: fromCents(refundable) },
        });
      }

      // The refund lands in an account of its own choosing: its kind decides the method.
      const probe = await resolveAnyOpenAccount(m, tenantId, dto.treasuryAccountId, ctx.scope);
      const method: ExpensePaymentMethod =
        probe.kind === 'CASH_BOX' ? 'cash' : 'bank_transfer';
      const account = await resolveExpenseAccount(m, tenantId, {
        accountId: dto.treasuryAccountId,
        method,
        currency: expense.currency,
        scope: ctx.scope,
        lock: 'update',
      });
      const result = await recordPayeeRefund(m, {
        expense,
        account,
        method,
        originalPaymentId: paymentId,
        amountCents,
        paidOn: dto.paidOn,
        reason: dto.reason,
        idempotencyKey: ctx.key,
        actorId: ctx.actorId,
      });
      await recordTransition(m, tenantId, {
        entityType: 'expense',
        entityId: id,
        fromStatus: expense.status,
        toStatus: expense.status,
        actorId: ctx.actorId,
        reason: dto.reason,
        metadata: {
          event: 'payee_refund',
          paymentId: result.paymentId,
          reversesPaymentId: paymentId,
          amount: fromCents(amountCents),
          currency: expense.currency,
          paymentStatus: result.paymentStatus,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { replay: false as const, expense, result };
    });

    if (!outcome.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.actorId,
        action: 'finance.expense.paid',
        entityType: 'expense',
        entityId: id,
        entityLabel: outcome.expense.payee,
        after: {
          amount: fromCents(outcome.result.amountCents),
          currency: outcome.expense.currency,
          paymentStatus: outcome.result.paymentStatus,
        },
      });
    }
    return view(outcome.result, outcome.replay);
  }

  // ─────────────────────────────── helpers ────────────────────────────── //

  private async lockForChange(
    m: EntityManager,
    tenantId: string,
    id: string,
    scope: BranchScope,
  ): Promise<ExpenseRow> {
    const expense = await lockExpense(m, tenantId, id);
    if (!(await expenseVisibleInScope(m, tenantId, id, scope))) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Expense not found' });
    }
    if (!(await expenseMutableInScope(m, tenantId, id, scope))) {
      throw new AppError(ErrorCode.PERMISSION_DENIED, {
        message: 'This expense reaches branches outside yours',
        publicContext: { reason: 'BRANCH_OUT_OF_SCOPE' },
      });
    }
    return expense;
  }

  private async findByKey(
    m: EntityManager,
    tenantId: string,
    key: string,
  ): Promise<PaymentRow | null> {
    const rows = (await m.query(
      `SELECT "id", "amount", "method", "treasuryAccountId", "reverses_payment_id", "idempotency_key"
         FROM "expense_payments" WHERE "tenantId" = $1 AND "idempotency_key" = $2`,
      [tenantId, key],
    )) as PaymentRow[];
    return rows[0] ?? null;
  }

  /** The answer of a request that already ran: its payment row and the expense's current balance. */
  private async replayOf(
    m: EntityManager,
    tenantId: string,
    payment: PaymentRow,
    expenseId: string,
  ): Promise<ExpensePaymentResult> {
    const [row] = (await m.query(
      `SELECT p."id", p."amount", p."treasuryMovementId", e."paid_amount", e."payment_status"
         FROM "expense_payments" p JOIN "expenses" e ON e."id" = p."expenseId"
        WHERE p."tenantId" = $1 AND p."id" = $2 AND e."id" = $3`,
      [tenantId, payment.id, expenseId],
    )) as Array<{
      id: string;
      amount: string;
      treasuryMovementId: string;
      paid_amount: string;
      payment_status: string;
    }>;
    if (!row) throw new AppError(ErrorCode.KEY_REUSED);
    return {
      paymentId: row.id,
      movementId: row.treasuryMovementId,
      amountCents: toCents(row.amount),
      paidCents: toCents(row.paid_amount),
      paymentStatus: row.payment_status,
    };
  }
}

/** Reads an account's kind before the method is known (404 when it is not this clinic's or not in scope). */
async function resolveAnyOpenAccount(
  m: EntityManager,
  tenantId: string,
  accountId: string,
  scope: BranchScope,
): Promise<{ kind: string }> {
  const [row] = (await m.query(
    `SELECT "kind", "branchId" FROM "treasury_accounts" WHERE "tenantId" = $1 AND "id" = $2`,
    [tenantId, accountId],
  )) as Array<{ kind: string; branchId: string | null }>;
  if (
    !row ||
    (scope.branchIds !== null &&
      (row.branchId === null || !scope.branchIds.includes(row.branchId)))
  ) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Account not found' });
  }
  return { kind: row.kind };
}
