import { randomUUID } from 'crypto';

import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  allocateLargestRemainder,
  fromCents,
  toCents,
} from '../../common/utils/money.util';
import type { BranchScope } from '../../core/branch-scope/branch-scope.service';
import {
  SYSTEM_EXPENSE_CATEGORY_KEYS,
  type ExpenseCategory,
} from '../../entities/Finance/ExpenseCategory';
import type {
  ExpenseAllocationMode,
  ExpenseKind,
  ExpensePaymentStatus,
  ExpenseSource,
  ExpenseStatus,
} from '../../entities/Finance/Expense';

/**
 * The plain-function core of the expenses module (spec 018, internal-hooks §1
 * layering): allocation maths, the expense insert, the one balance writer
 * (`syncExpenseBalance`) and the category seed. Everything here runs over the
 * CALLER's `EntityManager`, so the expense routes, the recurring generator and
 * the payout-fee hook (`expense-system.ts`) share one implementation and one
 * transaction discipline. No Nest module, no analytics import.
 */

// ───────────────────────────── allocation maths ──────────────────────────── //

export interface AllocationRow {
  /** NULL = the share no branch owns (the payout-fee remainder, FR-016). */
  branchId: string | null;
  amountCents: number;
}

export interface AllocationRequest {
  /** One branch, 100%. */
  branchId?: string | null;
  /** A shared expense: percentages (sum 100) or exact amounts (sum = the expense), never both. */
  allocations?: ReadonlyArray<{
    branchId: string;
    percent?: number | string;
    amount?: string | number;
  }>;
}

export interface AllocationPlan {
  mode: ExpenseAllocationMode;
  /** The single branch of a BRANCH expense; NULL for SHARED. */
  branchId: string | null;
  rows: AllocationRow[];
}

const unprocessable = (message: string, field?: string): AppError =>
  new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
    message,
    ...(field ? { publicContext: { field } } : {}),
  });

/**
 * Splits an expense across branches (FR-012, FR-085). Pure.
 *  - `branchId` alone → one BRANCH row for the whole amount.
 *  - `allocations` by percent → basis points, which MUST sum to 10 000, then
 *    largest remainder (the remainder goes to the largest share, ties to the
 *    first by input order): 900 at 50/30/20 → 450/270/180.
 *  - `allocations` by amount → exact cents that MUST sum to the total.
 *  - A single allocation row is a BRANCH expense.
 */
export function planAllocation(
  totalCents: number,
  request: AllocationRequest,
): AllocationPlan {
  if (!Number.isInteger(totalCents) || totalCents <= 0) {
    throw unprocessable('The expense amount must be positive', 'amount');
  }
  const list = request.allocations ?? [];
  if (list.length === 0) {
    if (!request.branchId) {
      throw unprocessable(
        'Name the branch this expense belongs to, or split it across branches',
        'branchId',
      );
    }
    return {
      mode: 'BRANCH',
      branchId: request.branchId,
      rows: [{ branchId: request.branchId, amountCents: totalCents }],
    };
  }
  if (request.branchId) {
    throw unprocessable(
      'Send either branchId or allocations, not both',
      'allocations',
    );
  }
  const ids = list.map((a) => a.branchId);
  if (new Set(ids).size !== ids.length) {
    throw unprocessable('A branch appears twice in the allocation', 'allocations');
  }
  const byPercent = list.every((a) => a.percent !== undefined && a.amount === undefined);
  const byAmount = list.every((a) => a.amount !== undefined && a.percent === undefined);
  if (!byPercent && !byAmount) {
    throw unprocessable(
      'Allocate by percent or by amount for every branch, not a mix',
      'allocations',
    );
  }

  let cents: number[];
  if (byPercent) {
    const bp = list.map((a) => Math.round(Number(a.percent) * 100));
    if (bp.some((b) => !Number.isInteger(b) || b <= 0)) {
      throw unprocessable('Every percentage must be greater than 0', 'allocations');
    }
    if (bp.reduce((s, b) => s + b, 0) !== 10_000) {
      throw unprocessable('The percentages must add up to exactly 100', 'allocations');
    }
    cents = allocateLargestRemainder(totalCents, bp);
  } else {
    cents = list.map((a) => toCents(a.amount as string | number));
    if (cents.some((c) => !Number.isInteger(c) || c <= 0)) {
      throw unprocessable('Every allocated amount must be greater than 0', 'allocations');
    }
    if (cents.reduce((s, c) => s + c, 0) !== totalCents) {
      throw unprocessable(
        'The allocated amounts must add up to exactly the expense amount',
        'allocations',
      );
    }
  }
  if (list.length === 1) {
    return {
      mode: 'BRANCH',
      branchId: list[0].branchId,
      rows: [{ branchId: list[0].branchId, amountCents: totalCents }],
    };
  }
  return {
    mode: 'SHARED',
    branchId: null,
    rows: list.map((a, i) => ({ branchId: a.branchId, amountCents: cents[i] })),
  };
}

/** A reversal's allocation: the original shares, scaled to `reversalCents` by largest remainder. Negative. */
export function planReversalAllocation(
  reversalCents: number,
  original: ReadonlyArray<AllocationRow>,
): AllocationRow[] {
  const parts = allocateLargestRemainder(
    reversalCents,
    original.map((o) => o.amountCents),
  );
  return original
    .map((o, i) => ({ branchId: o.branchId, amountCents: -parts[i] }))
    .filter((r) => r.amountCents !== 0);
}

/** 404 unless every named branch belongs to this clinic (never reveals another clinic's branch). */
export async function assertBranchesInTenant(
  m: EntityManager,
  tenantId: string,
  branchIds: ReadonlyArray<string>,
): Promise<void> {
  const ids = [...new Set(branchIds)];
  if (ids.length === 0) return;
  const rows = (await m.query(
    `SELECT "id" FROM "branches" WHERE "tenantId" = $1 AND "id" = ANY($2::uuid[]) AND "deleted_at" IS NULL`,
    [tenantId, ids],
  )) as Array<{ id: string }>;
  if (rows.length !== ids.length) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
  }
}

// ──────────────────────────────── categories ─────────────────────────────── //

/**
 * Seeds the ten system categories of a clinic: ONE statement, idempotent
 * (`ON CONFLICT DO NOTHING`), so it is safe to call on every read.
 */
export async function ensureSystemCategories(
  m: EntityManager,
  tenantId: string,
): Promise<void> {
  await m.query(
    `INSERT INTO "expense_categories" ("tenantId", "key", "is_system")
     SELECT $1, k, true FROM unnest($2::text[]) AS k
     ON CONFLICT ("tenantId", "key") DO NOTHING`,
    [tenantId, [...SYSTEM_EXPENSE_CATEGORY_KEYS]],
  );
}

export type CategoryRow = Pick<
  ExpenseCategory,
  'id' | 'key' | 'name' | 'isSystem' | 'archivedAt'
>;

/** A category of the clinic by id (404 when it is not theirs). */
export async function loadCategory(
  m: EntityManager,
  tenantId: string,
  categoryId: string,
): Promise<CategoryRow> {
  const rows = (await m.query(
    `SELECT "id", "key", "name", "is_system", "archived_at" FROM "expense_categories"
      WHERE "tenantId" = $1 AND "id" = $2`,
    [tenantId, categoryId],
  )) as Array<{
    id: string;
    key: string;
    name: string | null;
    is_system: boolean;
    archived_at: Date | null;
  }>;
  if (!rows[0]) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Category not found' });
  }
  return {
    id: rows[0].id,
    key: rows[0].key,
    name: rows[0].name,
    isSystem: rows[0].is_system,
    archivedAt: rows[0].archived_at,
  };
}

/** The `payment_processing_fees` category id (seeding first), for the payout-fee expenses (FR-016). */
export async function paymentProcessingFeesCategoryId(
  m: EntityManager,
  tenantId: string,
): Promise<string> {
  await ensureSystemCategories(m, tenantId);
  const rows = (await m.query(
    `SELECT "id" FROM "expense_categories" WHERE "tenantId" = $1 AND "key" = 'payment_processing_fees'`,
    [tenantId],
  )) as Array<{ id: string }>;
  return rows[0].id;
}

// ───────────────────────────────── the insert ────────────────────────────── //

export interface NewExpense {
  tenantId: string;
  categoryId: string;
  /** Signed: > 0 for an EXPENSE, < 0 for a REVERSAL. */
  amountCents: number;
  currency: string;
  kind?: ExpenseKind;
  reversesExpenseId?: string | null;
  incurredOn: string;
  originalIncurredOn?: string | null;
  dueOn?: string | null;
  payee: string;
  description?: string | null;
  plan: AllocationPlan;
  /** Allocation rows when they differ from `plan.rows` (a reversal's negative shares). */
  rows?: AllocationRow[];
  source: ExpenseSource;
  recurringRuleId?: string | null;
  sourceKey?: string | null;
  idempotencyKey?: string | null;
  receiptFileKey?: string | null;
  createdByUserId: string | null;
}

export interface InsertedExpense {
  id: string;
  /** False when `source_key` / `idempotency_key` already existed: nothing was written. */
  created: boolean;
}

/**
 * Inserts an expense and its allocation rows (T074). `ON CONFLICT DO NOTHING`
 * on the two partial unique keys makes a replay or a lost race return the
 * existing row with `created: false`. Σ allocation = amount is asserted here,
 * in the creating transaction (data-model §2.4).
 */
export async function insertExpense(
  m: EntityManager,
  e: NewExpense,
): Promise<InsertedExpense> {
  const rows = e.rows ?? e.plan.rows;
  const sum = rows.reduce((s, r) => s + r.amountCents, 0);
  if (sum !== e.amountCents) {
    throw new AppError(ErrorCode.INTERNAL_ERROR, {
      message: 'Expense allocation does not add up to the expense amount',
    });
  }
  const inserted = (await m.query(
    `INSERT INTO "expenses"
       ("tenantId", "categoryId", "amount", "currency", "kind", "reverses_expense_id",
        "incurred_on", "original_incurred_on", "due_on", "payee", "description",
        "allocation", "branchId", "source", "recurringRuleId", "source_key",
        "idempotency_key", "receipt_file_key", "created_by_user_id")
     VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9::date,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     ON CONFLICT DO NOTHING
     RETURNING "id"`,
    [
      e.tenantId,
      e.categoryId,
      fromCents(e.amountCents),
      e.currency,
      e.kind ?? 'EXPENSE',
      e.reversesExpenseId ?? null,
      e.incurredOn,
      e.originalIncurredOn ?? null,
      e.dueOn ?? null,
      e.payee,
      e.description ?? null,
      e.plan.mode,
      e.plan.branchId,
      e.source,
      e.recurringRuleId ?? null,
      e.sourceKey ?? null,
      e.idempotencyKey ?? null,
      e.receiptFileKey ?? null,
      e.createdByUserId,
    ],
  )) as Array<{ id: string }>;

  if (!inserted[0]) {
    const existing = (await m.query(
      `SELECT "id" FROM "expenses" WHERE "tenantId" = $1
          AND (("source_key" IS NOT NULL AND "source_key" = $2)
            OR ("idempotency_key" IS NOT NULL AND "idempotency_key" = $3))`,
      [e.tenantId, e.sourceKey ?? null, e.idempotencyKey ?? null],
    )) as Array<{ id: string }>;
    if (!existing[0]) {
      throw new AppError(ErrorCode.INTERNAL_ERROR, {
        message: 'Expense vanished after a conflict',
      });
    }
    return { id: existing[0].id, created: false };
  }

  const id = inserted[0].id;
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    values.push(e.tenantId, id, r.branchId, fromCents(r.amountCents));
    const o = i * 4;
    return `($${o + 1},$${o + 2},$${o + 3},$${o + 4})`;
  });
  await m.query(
    `INSERT INTO "expense_allocations" ("tenantId", "expenseId", "branchId", "amount")
     VALUES ${tuples.join(',')}`,
    values,
  );
  return { id, created: true };
}

// ──────────────────────────── locking and reading ────────────────────────── //

export interface ExpenseRow {
  id: string;
  tenantId: string;
  categoryId: string;
  amountCents: number;
  currency: string;
  kind: ExpenseKind;
  reversesExpenseId: string | null;
  incurredOn: string;
  payee: string;
  allocation: ExpenseAllocationMode;
  branchId: string | null;
  status: ExpenseStatus;
  paidCents: number;
  paymentStatus: ExpensePaymentStatus;
  source: ExpenseSource;
  idempotencyKey: string | null;
  receiptFileKey: string | null;
  createdByUserId: string | null;
}

type RawExpense = {
  id: string;
  tenantId: string;
  categoryId: string;
  amount: string;
  currency: string;
  kind: ExpenseKind;
  reverses_expense_id: string | null;
  incurred_on: string | Date;
  payee: string;
  allocation: ExpenseAllocationMode;
  branchId: string | null;
  status: ExpenseStatus;
  paid_amount: string;
  payment_status: ExpensePaymentStatus;
  source: ExpenseSource;
  idempotency_key: string | null;
  receipt_file_key: string | null;
  created_by_user_id: string | null;
};

/** `date` columns arrive as local-midnight Dates from pg; format without a UTC shift. */
export const asDateOnly = (v: string | Date | null): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
};

const toRow = (r: RawExpense): ExpenseRow => ({
  id: r.id,
  tenantId: r.tenantId,
  categoryId: r.categoryId,
  amountCents: toCents(r.amount),
  currency: r.currency.trim(),
  kind: r.kind,
  reversesExpenseId: r.reverses_expense_id,
  incurredOn: asDateOnly(r.incurred_on) as string,
  payee: r.payee,
  allocation: r.allocation,
  branchId: r.branchId,
  status: r.status,
  paidCents: toCents(r.paid_amount),
  paymentStatus: r.payment_status,
  source: r.source,
  idempotencyKey: r.idempotency_key,
  receiptFileKey: r.receipt_file_key,
  createdByUserId: r.created_by_user_id,
});

const EXPENSE_COLUMNS = `"id", "tenantId", "categoryId", "amount", "currency", "kind", "reverses_expense_id",
  "incurred_on", "payee", "allocation", "branchId", "status", "paid_amount", "payment_status",
  "source", "idempotency_key", "receipt_file_key", "created_by_user_id"`;

/** The expense of the clinic, row-locked (404 when it is not theirs). Serialises payments, voids and reversals. */
export async function lockExpense(
  m: EntityManager,
  tenantId: string,
  expenseId: string,
): Promise<ExpenseRow> {
  const rows = (await m.query(
    `SELECT ${EXPENSE_COLUMNS} FROM "expenses" WHERE "tenantId" = $1 AND "id" = $2 FOR UPDATE`,
    [tenantId, expenseId],
  )) as RawExpense[];
  if (!rows[0]) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Expense not found' });
  }
  return toRow(rows[0]);
}

export async function findExpenseByIdempotencyKey(
  m: EntityManager,
  tenantId: string,
  key: string,
): Promise<ExpenseRow | null> {
  const rows = (await m.query(
    `SELECT ${EXPENSE_COLUMNS} FROM "expenses" WHERE "tenantId" = $1 AND "idempotency_key" = $2`,
    [tenantId, key],
  )) as RawExpense[];
  return rows[0] ? toRow(rows[0]) : null;
}

export async function loadAllocations(
  m: EntityManager,
  tenantId: string,
  expenseId: string,
): Promise<AllocationRow[]> {
  const rows = (await m.query(
    `SELECT "branchId", "amount" FROM "expense_allocations"
      WHERE "tenantId" = $1 AND "expenseId" = $2 ORDER BY "created_at", "id"`,
    [tenantId, expenseId],
  )) as Array<{ branchId: string | null; amount: string }>;
  return rows.map((r) => ({ branchId: r.branchId, amountCents: toCents(r.amount) }));
}

// ───────────────────────────────── scope rules ───────────────────────────── //

/**
 * Is the expense inside the caller's branch scope? A clinic-wide caller sees
 * everything; a branch-restricted one sees an expense when ANY of its
 * allocations is theirs (FR-071). One statement.
 */
export async function expenseVisibleInScope(
  m: EntityManager,
  tenantId: string,
  expenseId: string,
  scope: BranchScope,
): Promise<boolean> {
  if (scope.branchIds === null) return true;
  if (scope.branchIds.length === 0) return false;
  const rows = (await m.query(
    `SELECT 1 FROM "expense_allocations"
      WHERE "tenantId" = $1 AND "expenseId" = $2 AND "branchId" = ANY($3::uuid[]) LIMIT 1`,
    [tenantId, expenseId, scope.branchIds],
  )) as unknown[];
  return rows.length > 0;
}

/**
 * May the caller CHANGE the expense (pay, void, reverse)? A clinic-wide caller
 * always; a branch-restricted one only when EVERY allocation is one of their
 * branches (a shared expense that reaches another branch, or the unattributed
 * share, is a clinic-level decision).
 */
export async function expenseMutableInScope(
  m: EntityManager,
  tenantId: string,
  expenseId: string,
  scope: BranchScope,
): Promise<boolean> {
  if (scope.branchIds === null) return true;
  if (scope.branchIds.length === 0) return false;
  const rows = (await m.query(
    `SELECT 1 FROM "expense_allocations"
      WHERE "tenantId" = $1 AND "expenseId" = $2
        AND ("branchId" IS NULL OR "branchId" <> ALL($3::uuid[])) LIMIT 1`,
    [tenantId, expenseId, scope.branchIds],
  )) as unknown[];
  return rows.length === 0;
}

// ─────────────────────────────── the balance writer ──────────────────────── //

export const deriveExpensePaymentStatus = (
  paidCents: number,
  amountCents: number,
): ExpensePaymentStatus =>
  paidCents <= 0 ? 'UNPAID' : paidCents >= amountCents ? 'PAID' : 'PARTIALLY_PAID';

/**
 * THE single writer of `expenses.paid_amount` and `payment_status` (data-model
 * §2.4): paid = Σ payments, under the caller's expense row lock. REFUSES (409)
 * when the sum would exceed the expense amount or drop below zero, so two
 * concurrent payments that together overpay can never both commit.
 */
export async function syncExpenseBalance(
  m: EntityManager,
  tenantId: string,
  expenseId: string,
): Promise<{ paidCents: number; paymentStatus: ExpensePaymentStatus }> {
  const [row] = (await m.query(
    `SELECT e."amount",
            COALESCE((SELECT SUM(p."amount") FROM "expense_payments" p
                       WHERE p."expenseId" = e."id" AND p."tenantId" = e."tenantId"), 0) AS paid
       FROM "expenses" e WHERE e."id" = $2 AND e."tenantId" = $1`,
    [tenantId, expenseId],
  )) as Array<{ amount: string; paid: string }>;
  if (!row) {
    throw new AppError(ErrorCode.NOT_FOUND, { message: 'Expense not found' });
  }
  const amountCents = toCents(row.amount);
  const paidCents = toCents(row.paid);
  if (paidCents > amountCents) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'The payment is more than the balance due',
      publicContext: { reason: 'OVERPAYMENT' },
    });
  }
  if (paidCents < 0) {
    throw new AppError(ErrorCode.INVALID_STATE, {
      message: 'The refund is more than was paid',
      publicContext: { reason: 'OVER_REFUND' },
    });
  }
  const paymentStatus = deriveExpensePaymentStatus(paidCents, amountCents);
  await m.query(
    `UPDATE "expenses" SET "paid_amount" = $3, "payment_status" = $4, "updated_at" = now()
      WHERE "id" = $2 AND "tenantId" = $1`,
    [tenantId, expenseId, fromCents(paidCents), paymentStatus],
  );
  return { paidCents, paymentStatus };
}

/** The clinic currency setting (`tenant_settings.currency`), defaulting to SAR like the rest of the finance code. */
export async function readClinicCurrency(
  m: EntityManager,
  tenantId: string,
): Promise<string> {
  const rows = (await m.query(
    `SELECT "currency" FROM "tenant_settings" WHERE "tenant_id" = $1`,
    [tenantId],
  )) as Array<{ currency: string | null }>;
  return (rows[0]?.currency ?? 'SAR').trim().toUpperCase();
}

export const newId = (): string => randomUUID();
