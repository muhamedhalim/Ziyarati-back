import { createHash } from 'crypto';

import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import {
  BranchScopeService,
  type BranchScope,
} from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { assertSupportedCurrency } from '../finance-periods/finance-currency';
import { scheduleFinanceCacheBust } from '../finance-periods/finance-cache-bust';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import { recordTransition } from '../finance-periods/finance-transitions';
import { assertFinancialDateOpen } from '../finance-periods/period-lock';
import { StorageService } from '../storage/storage.service';
import {
  assertBranchesInTenant,
  expenseMutableInScope,
  expenseVisibleInScope,
  findExpenseByIdempotencyKey,
  insertExpense,
  loadAllocations,
  loadCategory,
  lockExpense,
  planAllocation,
  planReversalAllocation,
  readClinicCurrency,
  type ExpenseRow,
} from './expense-core';
import {
  recordExpensePayment,
  resolveExpenseAccount,
} from './expense-payments';
import type {
  CreateExpenseDto,
  ReverseExpenseDto,
  VoidExpenseDto,
} from './dto/expenses.dto';

/** The receipt doc type: its own segment of the tenant prefix, never reachable through the generic `/uploads` gateway (F-43). */
export const EXPENSE_RECEIPT_DOC_TYPE = 'expense_receipt';

export interface ExpenseCtx {
  key: string;
  user: AuthenticatedUser;
  scope: BranchScope;
}

/** `expenses.create` WITHOUT `expenses.manage` is a limited creator (C5, FR-063). */
export const isLimitedCreator = (user: AuthenticatedUser): boolean =>
  !user.permissions.includes(PERMISSION.EXPENSES_MANAGE);

const denied = (message: string, reason: string): AppError =>
  new AppError(ErrorCode.PERMISSION_DENIED, {
    message,
    publicContext: { reason },
  });

const keyHash = (tenantId: string, key: string): string =>
  createHash('sha256').update(`expense:${tenantId}:${key}`).digest('hex').slice(0, 32);

/** Expense creation, void and reverse, and receipts (T074, T076, T077). Reads live in `ExpenseQueryService`. */
@Injectable()
export class ExpensesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
    private readonly activity: ActivityAuditService,
    private readonly storage: StorageService,
  ) {}

  // ─────────────────────────────── context ────────────────────────────── //

  /**
   * What the new-expense dialog needs to explain itself: the clinic currency and,
   * for a LIMITED creator (C5), the per-expense limit and their own branches
   * (OD-6). Anyone else gets `limited: false` and no limit, so the receptionist
   * limit is not disclosed to roles it does not bind.
   */
  async context(tenantId: string, user: AuthenticatedUser) {
    const limited = isLimitedCreator(user);
    const [currency, settings, branchIds] = await Promise.all([
      readClinicCurrency(this.dataSource.manager, tenantId),
      limited ? readFinanceSettings(this.dataSource.manager, tenantId) : null,
      limited ? this.branchScope.getMembershipBranchIds(tenantId, user.id) : [],
    ]);
    return {
      currency,
      limited,
      limit: settings ? settings.receptionistExpenseLimit : null,
      branchIds,
    };
  }

  // ─────────────────────────────── create ─────────────────────────────── //

  async create(tenantId: string, dto: CreateExpenseDto, ctx: ExpenseCtx) {
    const amountCents = toCents(dto.amount);
    const limited = isLimitedCreator(ctx.user);
    // A limited creator's "own branch" is their membership (OD-6), not the RBAC scope.
    const memberBranches = limited
      ? await this.branchScope.getMembershipBranchIds(tenantId, ctx.user.id)
      : [];

    const result = await this.dataSource.transaction(async (m) => {
      const prior = await findExpenseByIdempotencyKey(m, tenantId, ctx.key);
      if (prior) {
        if (
          prior.amountCents !== amountCents ||
          prior.categoryId !== dto.categoryId ||
          prior.incurredOn !== dto.incurredOn ||
          prior.payee !== dto.payee
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { id: prior.id, replay: true as const };
      }

      const settings = await readFinanceSettings(m, tenantId);
      const clinicCurrency = await readClinicCurrency(m, tenantId);
      const currency = assertSupportedCurrency(dto.currency ?? clinicCurrency);

      const category = await loadCategory(m, tenantId, dto.categoryId);
      if (category.archivedAt) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'This category is archived',
          publicContext: { field: 'categoryId' },
        });
      }

      if (limited) {
        if (dto.allocations?.length) {
          throw denied(
            'A shared expense needs expense management permission',
            'SHARED_NOT_ALLOWED',
          );
        }
        if (!dto.branchId || !memberBranches.includes(dto.branchId)) {
          throw denied(
            'You can only record expenses for your own branch',
            'BRANCH_OUT_OF_SCOPE',
          );
        }
        if (currency !== clinicCurrency) {
          throw new AppError(ErrorCode.CURRENCY_MISMATCH);
        }
        if (amountCents > toCents(settings.receptionistExpenseLimit)) {
          throw new AppError(ErrorCode.LIMIT_EXCEEDED, {
            message: 'This expense is above the limit set for your role',
            publicContext: { limit: settings.receptionistExpenseLimit, currency },
          });
        }
        if (dto.payNow && dto.payNow.method !== 'cash') {
          throw denied(
            'You can only pay an expense in cash, from your branch cash box',
            'CASH_ONLY',
          );
        }
      }

      const plan = planAllocation(amountCents, {
        branchId: dto.branchId,
        allocations: dto.allocations,
      });
      const branchIds = plan.rows
        .map((r) => r.branchId)
        .filter((b): b is string => b !== null);
      for (const branchId of branchIds) {
        this.branchScope.assertBranchAllowed(ctx.scope, branchId);
      }
      await assertBranchesInTenant(m, tenantId, branchIds);

      await assertFinancialDateOpen(m, tenantId, dto.incurredOn, 'refuse');

      if (dto.receiptFileKey) {
        this.storage.assertKeyInDocType(
          dto.receiptFileKey,
          tenantId,
          EXPENSE_RECEIPT_DOC_TYPE,
        );
      }

      const inserted = await insertExpense(m, {
        tenantId,
        categoryId: dto.categoryId,
        amountCents,
        currency,
        incurredOn: dto.incurredOn,
        dueOn: dto.dueOn ?? null,
        payee: dto.payee,
        description: dto.description?.trim() || null,
        plan,
        source: 'MANUAL',
        idempotencyKey: ctx.key,
        receiptFileKey: dto.receiptFileKey ?? null,
        createdByUserId: ctx.user.id,
      });
      if (!inserted.created) {
        // A concurrent request with the same key won the insert.
        return { id: inserted.id, replay: true as const };
      }

      await recordTransition(m, tenantId, {
        entityType: 'expense',
        entityId: inserted.id,
        fromStatus: null,
        toStatus: 'POSTED',
        actorId: ctx.user.id,
        metadata: {
          event: 'created',
          amount: fromCents(amountCents),
          currency,
          allocation: plan.mode,
          source: 'MANUAL',
        },
      });

      let payment: Awaited<ReturnType<typeof recordExpensePayment>> | null = null;
      if (dto.payNow) {
        const expense = await lockExpense(m, tenantId, inserted.id);
        const account = await resolveExpenseAccount(m, tenantId, {
          accountId: dto.payNow.treasuryAccountId,
          method: dto.payNow.method,
          currency,
          // A limited creator pays from THEIR branch's cash box only.
          scope: limited ? { branchIds: [dto.branchId as string] } : ctx.scope,
          cashBoxBranchId: plan.branchId,
          lock: 'update',
        });
        if (limited && account.branchId !== dto.branchId) {
          throw denied(
            'You can only pay from your own branch cash box',
            'CASH_BOX_OUT_OF_SCOPE',
          );
        }
        payment = await recordExpensePayment(m, {
          expense,
          account,
          method: dto.payNow.method,
          amountCents,
          paidOn: dto.payNow.paidOn,
          idempotencyKey: `${ctx.key}:pay`,
          actorId: ctx.user.id,
        });
      }
      scheduleFinanceCacheBust(m, tenantId);
      return { id: inserted.id, replay: false as const, payment, plan, currency };
    });

    if (!result.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.user.id,
        action: 'finance.expense.created',
        entityType: 'expense',
        entityId: result.id,
        entityLabel: dto.payee,
        after: {
          amount: fromCents(amountCents),
          currency: result.currency,
          categoryId: dto.categoryId,
          allocation: result.plan.mode,
        },
      });
      if (result.payment) {
        void this.activity.record({
          tenantId,
          actorUserId: ctx.user.id,
          action: 'finance.expense.paid',
          entityType: 'expense',
          entityId: result.id,
          entityLabel: dto.payee,
          after: {
            amount: fromCents(result.payment.amountCents),
            currency: result.currency,
            paymentStatus: result.payment.paymentStatus,
          },
        });
      }
    }
    return { id: result.id, replay: result.replay };
  }

  // ─────────────────────────────── void ───────────────────────────────── //

  /**
   * Voids an UNPAID expense (FR-015). Refused (409) while it holds an
   * unreversed payment or a reversal, and — because it removes the expense from
   * its month — when that month is closed (use a reversal then).
   */
  async void(tenantId: string, id: string, dto: VoidExpenseDto, ctx: ExpenseCtx) {
    const hash = keyHash(tenantId, ctx.key);
    const reasonHash = createHash('sha256').update(dto.reason).digest('hex').slice(0, 32);
    const outcome = await this.dataSource.transaction(async (m) => {
      const expense = await this.lockForChange(m, tenantId, id, ctx.scope);

      const [replayed] = (await m.query(
        `SELECT "metadata"->>'reasonHash' AS "reasonHash" FROM "finance_state_transitions"
          WHERE "tenantId" = $1 AND "entity_type" = 'expense' AND "entity_id" = $2
            AND "to_status" = 'VOID' AND "metadata"->>'keyHash' = $3`,
        [tenantId, id, hash],
      )) as Array<{ reasonHash: string | null }>;
      if (replayed) {
        // The same key with another reason is a different request: never answer it with the old result.
        if (replayed.reasonHash && replayed.reasonHash !== reasonHash)
          throw new AppError(ErrorCode.KEY_REUSED);
        return { replay: true as const, expense };
      }

      if (expense.kind !== 'EXPENSE' || expense.status !== 'POSTED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This expense can no longer be voided',
        });
      }
      if (expense.paidCents > 0) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message:
            'A paid expense cannot be voided: reverse it and record the payee refund',
          publicContext: { reason: 'HAS_PAYMENTS' },
        });
      }
      const [reversal] = (await m.query(
        `SELECT 1 FROM "expenses" WHERE "tenantId" = $1 AND "reverses_expense_id" = $2 LIMIT 1`,
        [tenantId, id],
      )) as unknown[];
      if (reversal) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'An expense that has a reversal cannot be voided',
          publicContext: { reason: 'HAS_REVERSAL' },
        });
      }
      await assertFinancialDateOpen(m, tenantId, expense.incurredOn, 'refuse');

      await m.query(
        `UPDATE "expenses" SET "status" = 'VOID', "updated_at" = now()
          WHERE "id" = $2 AND "tenantId" = $1`,
        [tenantId, id],
      );
      await recordTransition(m, tenantId, {
        entityType: 'expense',
        entityId: id,
        fromStatus: 'POSTED',
        toStatus: 'VOID',
        actorId: ctx.user.id,
        reason: dto.reason,
        metadata: {
          event: 'voided',
          keyHash: hash,
          reasonHash,
          amount: fromCents(expense.amountCents),
          currency: expense.currency,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { replay: false as const, expense };
    });

    if (!outcome.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.user.id,
        action: 'finance.expense.voided',
        entityType: 'expense',
        entityId: id,
        entityLabel: outcome.expense.payee,
        before: { status: 'POSTED' },
        after: {
          status: 'VOID',
          amount: fromCents(outcome.expense.amountCents),
          currency: outcome.expense.currency,
        },
      });
    }
    return { id, status: 'VOID' as const, replay: outcome.replay };
  }

  // ─────────────────────────────── reverse ────────────────────────────── //

  /**
   * Reverses all or part of an expense: a NEGATIVE REVERSAL row (and negative
   * allocations, pro rata) dated today, never a rewrite of the original. A full
   * reversal marks the original REVERSED; a partial one leaves it POSTED. Any
   * payment stays as it is — the payee refund is recorded separately.
   */
  async reverse(
    tenantId: string,
    id: string,
    dto: ReverseExpenseDto,
    ctx: ExpenseCtx,
  ) {
    const requestedCents = dto.amount ? toCents(dto.amount) : null;
    const outcome = await this.dataSource.transaction(async (m) => {
      const expense = await this.lockForChange(m, tenantId, id, ctx.scope);

      const prior = await findExpenseByIdempotencyKey(m, tenantId, ctx.key);
      if (prior) {
        if (
          prior.reversesExpenseId !== id ||
          (requestedCents !== null && -prior.amountCents !== requestedCents)
        ) {
          throw new AppError(ErrorCode.KEY_REUSED);
        }
        return { replay: true as const, expense, reversalId: prior.id, reversedCents: -prior.amountCents, full: expense.status === 'REVERSED' };
      }

      if (expense.kind !== 'EXPENSE' || expense.status !== 'POSTED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'This expense cannot be reversed',
        });
      }
      const [{ reversed }] = (await m.query(
        `SELECT COALESCE(-SUM("amount"), 0) AS reversed FROM "expenses"
          WHERE "tenantId" = $1 AND "reverses_expense_id" = $2`,
        [tenantId, id],
      )) as Array<{ reversed: string }>;
      const remaining = expense.amountCents - toCents(reversed);
      const reverseCents = requestedCents ?? remaining;
      if (reverseCents <= 0 || reverseCents > remaining) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'The reversal is more than what is left of the expense',
          publicContext: { field: 'amount', remaining: fromCents(remaining) },
        });
      }

      const tz = await queryReportingTimezone(m, tenantId);
      const today = todayInZone(tz, new Date());
      const open = await assertFinancialDateOpen(m, tenantId, today, 'shift');

      const original = await loadAllocations(m, tenantId, id);
      const rows = planReversalAllocation(reverseCents, original);
      const inserted = await insertExpense(m, {
        tenantId,
        categoryId: expense.categoryId,
        amountCents: -reverseCents,
        currency: expense.currency,
        kind: 'REVERSAL',
        reversesExpenseId: id,
        incurredOn: open.date,
        originalIncurredOn: open.originalDate,
        payee: expense.payee,
        description: dto.reason,
        plan: { mode: expense.allocation, branchId: expense.branchId, rows },
        rows,
        source: 'MANUAL',
        idempotencyKey: ctx.key,
        createdByUserId: ctx.user.id,
      });
      if (!inserted.created) {
        return { replay: true as const, expense, reversalId: inserted.id, reversedCents: reverseCents, full: false };
      }

      const full = reverseCents === remaining;
      if (full) {
        await m.query(
          `UPDATE "expenses" SET "status" = 'REVERSED', "updated_at" = now()
            WHERE "id" = $2 AND "tenantId" = $1`,
          [tenantId, id],
        );
      }
      await recordTransition(m, tenantId, {
        entityType: 'expense',
        entityId: id,
        fromStatus: 'POSTED',
        toStatus: full ? 'REVERSED' : 'POSTED',
        actorId: ctx.user.id,
        reason: dto.reason,
        metadata: {
          event: 'reversed',
          reversalId: inserted.id,
          amount: fromCents(reverseCents),
          currency: expense.currency,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { replay: false as const, expense, reversalId: inserted.id, reversedCents: reverseCents, full };
    });

    if (!outcome.replay) {
      void this.activity.record({
        tenantId,
        actorUserId: ctx.user.id,
        action: 'finance.expense.reversed',
        entityType: 'expense',
        entityId: id,
        entityLabel: outcome.expense.payee,
        after: {
          amount: fromCents(outcome.reversedCents),
          currency: outcome.expense.currency,
          status: outcome.full ? 'REVERSED' : 'POSTED',
        },
      });
    }
    return {
      id,
      reversalId: outcome.reversalId,
      reversedAmount: fromCents(outcome.reversedCents),
      status: outcome.full ? ('REVERSED' as const) : ('POSTED' as const),
      replay: outcome.replay,
    };
  }

  // ─────────────────────────────── receipts ───────────────────────────── //

  /** Stores a receipt in private storage and returns its key; the key is then sent with `POST /expenses`. */
  async uploadReceipt(
    tenantId: string,
    file: { originalname: string; mimetype: string; size: number; buffer: Buffer },
  ) {
    const stored = await this.storage.upload({
      tenantId,
      docType: EXPENSE_RECEIPT_DOC_TYPE,
      originalName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      buffer: file.buffer,
    });
    return {
      storageKey: stored.storageKey,
      filename: stored.filename,
      mimeType: stored.mimeType,
      size: stored.size,
    };
  }

  /**
   * A short-lived signed URL for an expense's receipt. `expenses.read` holders
   * in the expense's branch scope, and a limited creator for their OWN expense
   * (FR-010); anything else — including another clinic's expense — is a 404.
   */
  async receiptUrl(tenantId: string, id: string, ctx: Omit<ExpenseCtx, 'key'>) {
    const [row] = (await this.dataSource.query(
      `SELECT "receipt_file_key", "created_by_user_id" FROM "expenses"
        WHERE "tenantId" = $1 AND "id" = $2`,
      [tenantId, id],
    )) as Array<{ receipt_file_key: string | null; created_by_user_id: string | null }>;
    const canRead = ctx.user.permissions.includes(PERMISSION.EXPENSES_READ);
    const own = row?.created_by_user_id === ctx.user.id;
    if (!row || !row.receipt_file_key) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Receipt not found' });
    }
    if (canRead) {
      if (!(await expenseVisibleInScope(this.dataSource.manager, tenantId, id, ctx.scope))) {
        throw new AppError(ErrorCode.NOT_FOUND, { message: 'Receipt not found' });
      }
    } else if (!own) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Receipt not found' });
    }
    const url = await this.storage.getSignedDownloadUrl(row.receipt_file_key, tenantId);
    return { url, expiresIn: this.storage.signedUrlTtlSeconds };
  }

  // ─────────────────────────────── helpers ────────────────────────────── //

  /** The locked expense, after the scope rules of a CHANGE: 404 when not visible, 403 when visible but not wholly the caller's. */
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
      throw denied(
        'This expense reaches branches outside yours',
        'BRANCH_OUT_OF_SCOPE',
      );
    }
    return expense;
  }
}

