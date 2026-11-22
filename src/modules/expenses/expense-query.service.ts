import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { todayInZone } from '../analytics/analytics.constants';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  queryExpensesByCategory,
  queryOperatingExpenses,
  type OperatingExpenseArgs,
} from './expense-totals.sql';
import type { QueryExpensesDto } from './dto/expenses.dto';

const toDate = (v: string | Date | null): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
};

type ListRow = {
  id: string;
  categoryId: string;
  category_key: string;
  category_name: string | null;
  amount: string;
  currency: string;
  kind: string;
  reverses_expense_id: string | null;
  incurred_on: string | Date;
  original_incurred_on: string | Date | null;
  due_on: string | Date | null;
  payee: string;
  allocation: string;
  branchId: string | null;
  branch_name: string | null;
  status: string;
  paid_amount: string;
  payment_status: string;
  source: string;
  has_receipt: boolean;
  created_by_user_id: string | null;
  created_at: Date;
  scope_amount: string;
  total_count: string;
};

/** Reads of the expense register (T074 list/detail, T080 totals). Writes live in the other expense services. */
@Injectable()
export class ExpenseQueryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
  ) {}

  /** `expenses.read` holders see the register in their branch scope; a limited creator sees only the rows they created. */
  private async visibility(tenantId: string, user: AuthenticatedUser) {
    const canRead = user.permissions.includes(PERMISSION.EXPENSES_READ);
    const scope = await this.branchScope.resolve(tenantId, user);
    return { canRead, scope, ownOnly: !canRead };
  }

  /** The operating-expense authority (one statement per window). */
  totals(args: OperatingExpenseArgs) {
    return queryOperatingExpenses(this.dataSource, args);
  }

  byCategory(args: OperatingExpenseArgs) {
    return queryExpensesByCategory(this.dataSource, args);
  }

  async list(tenantId: string, user: AuthenticatedUser, dto: QueryExpensesDto) {
    const { scope, ownOnly } = await this.visibility(tenantId, user);
    if (dto.branchId) this.branchScope.assertBranchAllowed(scope, dto.branchId);

    const params: unknown[] = [tenantId, scope.branchIds];
    const where = [
      `e."tenantId" = $1`,
      // Branch scope runs through the allocations (FR-071).
      `($2::uuid[] IS NULL OR EXISTS (SELECT 1 FROM "expense_allocations" sa
          WHERE sa."expenseId" = e."id" AND sa."branchId" = ANY($2::uuid[])))`,
    ];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (ownOnly) add(`e."created_by_user_id" = ?`, user.id);
    if (dto.from) add(`e."incurred_on" >= ?::date`, dto.from);
    if (dto.to) add(`e."incurred_on" <= ?::date`, dto.to);
    if (dto.categoryId) add(`e."categoryId" = ?`, dto.categoryId);
    if (dto.paymentStatus) add(`e."payment_status" = ?`, dto.paymentStatus);
    if (dto.status) add(`e."status" = ?`, dto.status);
    if (dto.source) add(`e."source" = ?`, dto.source);
    if (dto.branchId) {
      add(
        `EXISTS (SELECT 1 FROM "expense_allocations" fa WHERE fa."expenseId" = e."id" AND fa."branchId" = ?)`,
        dto.branchId,
      );
    }
    if (dto.overdue === 'true') {
      const tz = await queryReportingTimezone(this.dataSource, tenantId);
      add(
        `(e."due_on" < ?::date AND e."status" = 'POSTED' AND e."kind" = 'EXPENSE' AND e."payment_status" <> 'PAID')`,
        todayInZone(tz, new Date()),
      );
    }

    const offset = (dto.page - 1) * dto.limit;
    const rows = (await this.dataSource.query(
      `SELECT e."id", e."categoryId", c."key" AS category_key, c."name" AS category_name,
              e."amount", e."currency", e."kind", e."reverses_expense_id", e."incurred_on",
              e."original_incurred_on", e."due_on", e."payee", e."allocation", e."branchId",
              b."name" AS branch_name, e."status", e."paid_amount", e."payment_status", e."source",
              (e."receipt_file_key" IS NOT NULL) AS has_receipt, e."created_by_user_id", e."created_at",
              COALESCE((SELECT SUM(ra."amount") FROM "expense_allocations" ra
                         WHERE ra."expenseId" = e."id"
                           AND ($2::uuid[] IS NULL OR ra."branchId" = ANY($2::uuid[]))), 0) AS scope_amount,
              COUNT(*) OVER() AS total_count
         FROM "expenses" e
         JOIN "expense_categories" c ON c."id" = e."categoryId"
         LEFT JOIN "branches" b ON b."id" = e."branchId"
        WHERE ${where.join(' AND ')}
        ORDER BY e."incurred_on" DESC, e."created_at" DESC, e."id"
        LIMIT ${Number(dto.limit)} OFFSET ${offset}`,
      params,
    )) as ListRow[];

    return {
      data: rows.map((r) => ({
        id: r.id,
        categoryId: r.categoryId,
        categoryKey: r.category_key,
        categoryName: r.category_name,
        amount: Number(r.amount),
        currency: r.currency.trim(),
        kind: r.kind,
        reversesExpenseId: r.reverses_expense_id,
        incurredOn: toDate(r.incurred_on),
        originalIncurredOn: toDate(r.original_incurred_on),
        dueOn: toDate(r.due_on),
        payee: r.payee,
        allocation: r.allocation,
        branchId: r.branchId,
        branchName: r.branch_name,
        status: r.status,
        paid: Number(r.paid_amount),
        paymentStatus: r.payment_status,
        source: r.source,
        hasReceipt: r.has_receipt,
        createdByUserId: r.created_by_user_id,
        createdAt: r.created_at.toISOString(),
        // What a branch-restricted caller carries of a shared expense (equals `amount` for a clinic-wide caller).
        scopeAmount: Number(r.scope_amount),
      })),
      total: rows[0] ? Number(rows[0].total_count) : 0,
      page: dto.page,
      limit: dto.limit,
    };
  }

  async detail(tenantId: string, user: AuthenticatedUser, id: string) {
    const { scope, ownOnly } = await this.visibility(tenantId, user);
    const [head] = (await this.dataSource.query(
      `SELECT e."id", e."categoryId", c."key" AS category_key, c."name" AS category_name,
              e."amount", e."currency", e."kind", e."reverses_expense_id", e."incurred_on",
              e."original_incurred_on", e."due_on", e."payee", e."description", e."allocation",
              e."branchId", e."status", e."paid_amount", e."payment_status", e."source",
              e."recurringRuleId", (e."receipt_file_key" IS NOT NULL) AS has_receipt,
              e."created_by_user_id", e."created_at"
         FROM "expenses" e JOIN "expense_categories" c ON c."id" = e."categoryId"
        WHERE e."tenantId" = $1 AND e."id" = $2
          AND ($3::uuid[] IS NULL OR EXISTS (SELECT 1 FROM "expense_allocations" sa
                WHERE sa."expenseId" = e."id" AND sa."branchId" = ANY($3::uuid[])))
          AND ($4::uuid IS NULL OR e."created_by_user_id" = $4)`,
      [tenantId, id, scope.branchIds, ownOnly ? user.id : null],
    )) as Array<Record<string, any>>;
    if (!head) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Expense not found' });
    }
    const [allocations, payments, reversals, history] = await Promise.all([
      this.dataSource.query(
        `SELECT a."branchId", b."name" AS branch_name, a."amount"
           FROM "expense_allocations" a LEFT JOIN "branches" b ON b."id" = a."branchId"
          WHERE a."tenantId" = $1 AND a."expenseId" = $2
            AND ($3::uuid[] IS NULL OR a."branchId" = ANY($3::uuid[]))
          ORDER BY a."created_at", a."id"`,
        [tenantId, id, scope.branchIds],
      ) as Promise<Array<{ branchId: string | null; branch_name: string | null; amount: string }>>,
      this.dataSource.query(
        `SELECT p."id", p."amount", p."paid_on", p."method", p."treasuryAccountId",
                t."name" AS account_name, p."reverses_payment_id", p."reason", p."created_at"
           FROM "expense_payments" p JOIN "treasury_accounts" t ON t."id" = p."treasuryAccountId"
          WHERE p."tenantId" = $1 AND p."expenseId" = $2
          ORDER BY p."created_at", p."id"`,
        [tenantId, id],
      ) as Promise<Array<Record<string, any>>>,
      this.dataSource.query(
        `SELECT "id", "amount", "incurred_on", "description", "created_at"
           FROM "expenses" WHERE "tenantId" = $1 AND "reverses_expense_id" = $2
          ORDER BY "created_at", "id"`,
        [tenantId, id],
      ) as Promise<Array<Record<string, any>>>,
      this.dataSource.query(
        `SELECT "from_status", "to_status", "actor_user_id", "reason", "metadata", "created_at"
           FROM "finance_state_transitions"
          WHERE "tenantId" = $1 AND "entity_type" = 'expense' AND "entity_id" = $2
          ORDER BY "created_at", "id"`,
        [tenantId, id],
      ) as Promise<Array<Record<string, any>>>,
    ]);

    return {
      id: head.id,
      categoryId: head.categoryId,
      categoryKey: head.category_key,
      categoryName: head.category_name,
      amount: Number(head.amount),
      currency: String(head.currency).trim(),
      kind: head.kind,
      reversesExpenseId: head.reverses_expense_id,
      incurredOn: toDate(head.incurred_on),
      originalIncurredOn: toDate(head.original_incurred_on),
      dueOn: toDate(head.due_on),
      payee: head.payee,
      description: head.description,
      allocation: head.allocation,
      branchId: head.branchId,
      status: head.status,
      paid: Number(head.paid_amount),
      paymentStatus: head.payment_status,
      source: head.source,
      recurringRuleId: head.recurringRuleId,
      hasReceipt: head.has_receipt,
      createdByUserId: head.created_by_user_id,
      createdAt: (head.created_at as Date).toISOString(),
      allocations: allocations.map((a) => ({
        branchId: a.branchId,
        branchName: a.branch_name,
        amount: Number(a.amount),
      })),
      payments: payments.map((p) => ({
        id: p.id,
        amount: Number(p.amount),
        paidOn: toDate(p.paid_on),
        method: p.method,
        accountId: p.treasuryAccountId,
        accountName: p.account_name,
        reversesPaymentId: p.reverses_payment_id,
        reason: p.reason,
        createdAt: (p.created_at as Date).toISOString(),
      })),
      reversals: reversals.map((r) => ({
        id: r.id,
        amount: Number(r.amount),
        incurredOn: toDate(r.incurred_on),
        reason: r.description,
        createdAt: (r.created_at as Date).toISOString(),
      })),
      history: history.map((h) => ({
        from: h.from_status,
        to: h.to_status,
        actorUserId: h.actor_user_id,
        reason: h.reason,
        event: (h.metadata as Record<string, unknown> | null)?.event ?? null,
        amount: (h.metadata as Record<string, unknown> | null)?.amount ?? null,
        createdAt: (h.created_at as Date).toISOString(),
      })),
    };
  }
}

