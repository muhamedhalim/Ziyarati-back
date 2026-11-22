import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { toCents } from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { assertSupportedCurrency } from '../finance-periods/finance-currency';
import {
  assertBranchesInTenant,
  loadCategory,
  planAllocation,
  readClinicCurrency,
} from './expense-core';
import type { CreateRecurringRuleDto } from './dto/expenses.dto';

type RuleRow = {
  id: string;
  categoryId: string;
  amount: string;
  currency: string;
  payee: string;
  description: string | null;
  allocation: string;
  branchId: string | null;
  allocations: unknown;
  frequency: string;
  day_of_period: number;
  start_on: string | Date;
  end_on: string | Date | null;
  status: string;
  last_generated_period: string | null;
  created_at: Date;
};

const dateOnly = (v: string | Date | null): string | null => {
  if (v === null) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
};

const COLUMNS = `"id", "categoryId", "amount", "currency", "payee", "description", "allocation", "branchId",
  "allocations", "frequency", "day_of_period", "start_on", "end_on", "status", "last_generated_period", "created_at"`;

const view = (r: RuleRow) => ({
  id: r.id,
  categoryId: r.categoryId,
  amount: Number(r.amount),
  currency: r.currency.trim(),
  payee: r.payee,
  description: r.description,
  allocation: r.allocation,
  branchId: r.branchId,
  allocations: r.allocations,
  frequency: r.frequency,
  dayOfPeriod: r.day_of_period,
  startOn: dateOnly(r.start_on),
  endOn: dateOnly(r.end_on),
  status: r.status,
  lastGeneratedPeriod: r.last_generated_period,
  createdAt: r.created_at.toISOString(),
});

/** Recurring expense rules (T079, FR-014). Generation itself is `RecurringExpenseGeneratorService`. */
@Injectable()
export class RecurringRulesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  /** A branch-restricted caller sees only the single-branch rules of their branches. */
  async list(tenantId: string, scope: BranchScope) {
    const rows = (await this.dataSource.query(
      `SELECT ${COLUMNS} FROM "recurring_expense_rules"
        WHERE "tenantId" = $1 AND ($2::uuid[] IS NULL OR "branchId" = ANY($2::uuid[]))
        ORDER BY "status", "created_at" DESC`,
      [tenantId, scope.branchIds],
    )) as RuleRow[];
    return { data: rows.map(view) };
  }

  async create(tenantId: string, dto: CreateRecurringRuleDto, actorId: string | null) {
    if (dto.endOn && dto.endOn < dto.startOn) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'The end date is before the start date',
        publicContext: { field: 'endOn' },
      });
    }
    const amountCents = toCents(dto.amount);
    const row = await this.dataSource.transaction(async (m) => {
      const currency = assertSupportedCurrency(
        dto.currency ?? (await readClinicCurrency(m, tenantId)),
      );
      const category = await loadCategory(m, tenantId, dto.categoryId);
      if (category.archivedAt) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'This category is archived',
          publicContext: { field: 'categoryId' },
        });
      }
      // Validated as an expense would be (data-model §2.4): the same allocation rules.
      const plan = planAllocation(amountCents, {
        branchId: dto.branchId,
        allocations: dto.allocations,
      });
      await assertBranchesInTenant(
        m,
        tenantId,
        plan.rows.map((r) => r.branchId).filter((b): b is string => b !== null),
      );
      const [created] = (await m.query(
        `INSERT INTO "recurring_expense_rules"
           ("tenantId", "categoryId", "amount", "currency", "payee", "description", "allocation",
            "branchId", "allocations", "frequency", "day_of_period", "start_on", "end_on", "created_by_user_id")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::date,$13::date,$14)
         RETURNING ${COLUMNS}`,
        [
          tenantId,
          dto.categoryId,
          dto.amount,
          currency,
          dto.payee,
          dto.description?.trim() || null,
          plan.mode,
          plan.branchId,
          plan.mode === 'SHARED' ? JSON.stringify(dto.allocations) : null,
          dto.frequency,
          dto.dayOfPeriod,
          dto.startOn,
          dto.endOn ?? null,
          actorId,
        ],
      )) as RuleRow[];
      return created;
    });
    void this.record(tenantId, actorId, row, 'created');
    return view(row);
  }

  pause(tenantId: string, id: string, actorId: string | null) {
    return this.transition(tenantId, id, actorId, 'PAUSED', ['ACTIVE'], 'paused');
  }

  resume(tenantId: string, id: string, actorId: string | null) {
    return this.transition(tenantId, id, actorId, 'ACTIVE', ['PAUSED'], 'resumed');
  }

  /** Ending is final: past expenses are untouched and no further period is generated. */
  end(tenantId: string, id: string, actorId: string | null) {
    return this.transition(tenantId, id, actorId, 'ENDED', ['ACTIVE', 'PAUSED'], 'ended');
  }

  /** A status change under the rule's row lock; asking for the status it already has is a no-op replay. */
  private async transition(
    tenantId: string,
    id: string,
    actorId: string | null,
    to: 'ACTIVE' | 'PAUSED' | 'ENDED',
    from: Array<'ACTIVE' | 'PAUSED'>,
    change: string,
  ) {
    const result = await this.dataSource.transaction(async (m) => {
      const [row] = (await m.query(
        `SELECT ${COLUMNS} FROM "recurring_expense_rules"
          WHERE "tenantId" = $1 AND "id" = $2 FOR UPDATE`,
        [tenantId, id],
      )) as RuleRow[];
      if (!row) {
        throw new AppError(ErrorCode.NOT_FOUND, { message: 'Rule not found' });
      }
      if (row.status === to) return { row, changed: false };
      if (!from.includes(row.status as 'ACTIVE' | 'PAUSED')) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: `A ${row.status.toLowerCase()} rule cannot be ${change}`,
        });
      }
      // TypeORM answers an UPDATE … RETURNING as [rows, affected].
      const [updatedRows] = (await m.query(
        `UPDATE "recurring_expense_rules" SET "status" = $3, "updated_at" = now()
          WHERE "tenantId" = $1 AND "id" = $2 RETURNING ${COLUMNS}`,
        [tenantId, id, to],
      )) as [RuleRow[], number];
      return { row: updatedRows[0], changed: true };
    });
    if (result.changed) void this.record(tenantId, actorId, result.row, change);
    return view(result.row);
  }

  private record(tenantId: string, actorId: string | null, row: RuleRow, change: string) {
    return this.activity.record({
      tenantId,
      actorUserId: actorId,
      action: 'finance.expense.recurring_rule.changed',
      entityType: 'recurring_expense_rule',
      entityId: row.id,
      entityLabel: row.payee,
      after: {
        change,
        amount: Number(row.amount),
        currency: row.currency.trim(),
        frequency: row.frequency,
        status: row.status,
      },
    });
  }
}
