import { randomUUID } from 'crypto';

import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { PAYMENT_PROCESSING_FEES_KEY } from '../../entities/Finance/ExpenseCategory';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { ensureSystemCategories } from './expense-core';
import type {
  CreateExpenseCategoryDto,
  UpdateExpenseCategoryDto,
} from './dto/expenses.dto';

type Row = {
  id: string;
  key: string;
  name: string | null;
  is_system: boolean;
  archived_at: Date | null;
  expense_count?: string;
};

const view = (r: Row) => ({
  id: r.id,
  key: r.key,
  // System names come from the i18n dictionaries; only custom categories carry one.
  name: r.name,
  isSystem: r.is_system,
  archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
  expenseCount: r.expense_count === undefined ? undefined : Number(r.expense_count),
});

/** Expense categories (T073, FR-011): lazily seeded, never deleted, system ones not renamable. */
@Injectable()
export class ExpenseCategoriesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activity: ActivityAuditService,
  ) {}

  /** A statement with `RETURNING`: TypeORM answers an UPDATE as `[rows, affected]`, not as the rows. */
  private async updated(sql: string, params: unknown[]): Promise<Row> {
    const result = (await this.dataSource.query(sql, params)) as [Row[], number];
    return result[0][0];
  }

  /** Seeds the ten defaults (one `INSERT … ON CONFLICT DO NOTHING`) and lists the clinic's categories. */
  async list(tenantId: string) {
    await ensureSystemCategories(this.dataSource.manager, tenantId);
    const rows = (await this.dataSource.query(
      `SELECT c."id", c."key", c."name", c."is_system", c."archived_at",
              (SELECT COUNT(*) FROM "expenses" e WHERE e."categoryId" = c."id") AS expense_count
         FROM "expense_categories" c
        WHERE c."tenantId" = $1
        ORDER BY c."is_system" DESC, c."created_at", c."key"`,
      [tenantId],
    )) as Row[];
    return { data: rows.map(view) };
  }

  async create(tenantId: string, dto: CreateExpenseCategoryDto, actorId: string | null) {
    const name = dto.name.trim();
    const [existing] = (await this.dataSource.query(
      `SELECT 1 FROM "expense_categories"
        WHERE "tenantId" = $1 AND "is_system" = false AND lower("name") = lower($2) AND "archived_at" IS NULL`,
      [tenantId, name],
    )) as unknown[];
    if (existing) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'A category with this name already exists',
      });
    }
    const key = `custom:${randomUUID()}`;
    const [row] = (await this.dataSource.query(
      `INSERT INTO "expense_categories" ("tenantId", "key", "name", "is_system")
       VALUES ($1, $2, $3, false)
       RETURNING "id", "key", "name", "is_system", "archived_at"`,
      [tenantId, key, name],
    )) as Row[];
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      action: 'finance.expense.category.changed',
      entityType: 'expense_category',
      entityId: row.id,
      entityLabel: name,
      after: { change: 'created' },
    });
    return view(row);
  }

  async rename(
    tenantId: string,
    id: string,
    dto: UpdateExpenseCategoryDto,
    actorId: string | null,
  ) {
    const name = dto.name.trim();
    const [current] = (await this.dataSource.query(
      `SELECT "id", "key", "name", "is_system", "archived_at" FROM "expense_categories"
        WHERE "tenantId" = $1 AND "id" = $2`,
      [tenantId, id],
    )) as Row[];
    if (!current) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Category not found' });
    }
    if (current.is_system) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'A default category cannot be renamed',
        publicContext: { reason: 'SYSTEM_CATEGORY' },
      });
    }
    const row = await this.updated(
      `UPDATE "expense_categories" SET "name" = $3, "updated_at" = now()
        WHERE "tenantId" = $1 AND "id" = $2
        RETURNING "id", "key", "name", "is_system", "archived_at"`,
      [tenantId, id, name],
    );
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      action: 'finance.expense.category.changed',
      entityType: 'expense_category',
      entityId: id,
      entityLabel: name,
      before: { name: current.name },
      after: { name },
    });
    return view(row);
  }

  /** Archives a category (it stays on its expenses). `payment_processing_fees` cannot be archived (FR-011). Idempotent. */
  async archive(tenantId: string, id: string, actorId: string | null) {
    const [current] = (await this.dataSource.query(
      `SELECT "id", "key", "name", "is_system", "archived_at" FROM "expense_categories"
        WHERE "tenantId" = $1 AND "id" = $2`,
      [tenantId, id],
    )) as Row[];
    if (!current) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Category not found' });
    }
    if (current.key === PAYMENT_PROCESSING_FEES_KEY) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'Payment processing fees is posted to automatically and cannot be archived',
        publicContext: { reason: 'REQUIRED_CATEGORY' },
      });
    }
    if (current.archived_at) return view(current);
    // A live recurring rule would keep generating into it.
    const [rule] = (await this.dataSource.query(
      `SELECT 1 FROM "recurring_expense_rules"
        WHERE "tenantId" = $1 AND "categoryId" = $2 AND "status" <> 'ENDED' LIMIT 1`,
      [tenantId, id],
    )) as unknown[];
    if (rule) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'End the recurring rules that use this category first',
        publicContext: { reason: 'IN_USE_BY_RULE' },
      });
    }
    const row = await this.updated(
      `UPDATE "expense_categories" SET "archived_at" = now(), "updated_at" = now()
        WHERE "tenantId" = $1 AND "id" = $2
        RETURNING "id", "key", "name", "is_system", "archived_at"`,
      [tenantId, id],
    );
    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      action: 'finance.expense.category.changed',
      entityType: 'expense_category',
      entityId: id,
      entityLabel: current.name ?? current.key,
      after: { change: 'archived' },
    });
    return view(row);
  }
}
