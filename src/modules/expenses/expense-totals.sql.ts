/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager. */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface OperatingExpenseArgs {
  tenantId: string;
  /** The reporting currency: expenses in another currency are NEVER added in (R19a). */
  currency: string;
  /** Clinic-local days, inclusive (`YYYY-MM-DD`) — an expense counts in full on its incurred date (FR-017). */
  from: string;
  to: string;
  /** NULL = every branch including the unattributed share (a clinic-wide caller); an array = only those branches. */
  branchIds: string[] | null;
}

export interface OperatingExpenseTotals {
  /** Net of reversals; excludes voided expenses. */
  total: number;
  /** The share no branch owns (payout-fee remainder): clinic-wide callers only. */
  unattributed: number;
}

/**
 * THE operating-expense authority (spec 018, internal-hooks §2): Σ of the
 * allocation rows of non-voided expenses on their incurred date, in the
 * reporting currency. Reversals are negative rows dated when they were made, so
 * a closed month never changes. ONE statement per window. The Financial tab, the
 * profit steps and the exports all read this function.
 */
export async function queryOperatingExpenses(
  db: Db,
  a: OperatingExpenseArgs,
): Promise<OperatingExpenseTotals> {
  const [row]: Array<{ total: string; unattributed: string }> = await db.query(
    `SELECT COALESCE(SUM(a."amount"), 0) AS total,
            COALESCE(SUM(a."amount") FILTER (WHERE a."branchId" IS NULL), 0) AS unattributed
       FROM "expense_allocations" a
       JOIN "expenses" e ON e."id" = a."expenseId" AND e."tenantId" = a."tenantId"
      WHERE a."tenantId" = $1
        AND e."currency" = $2
        AND e."status" <> 'VOID'
        AND e."incurred_on" BETWEEN $3::date AND $4::date
        AND ($5::uuid[] IS NULL OR a."branchId" = ANY($5::uuid[]))`,
    [a.tenantId, a.currency, a.from, a.to, a.branchIds],
  );
  return {
    total: Number(row?.total ?? 0),
    unattributed: Number(row?.unattributed ?? 0),
  };
}

export interface ExpensesByCategoryRow {
  categoryId: string;
  key: string;
  name: string | null;
  total: number;
}

/** Operating expenses by category (the profit steps and the register export). One statement. */
export async function queryExpensesByCategory(
  db: Db,
  a: OperatingExpenseArgs,
): Promise<ExpensesByCategoryRow[]> {
  const rows: Array<{
    category_id: string;
    key: string;
    name: string | null;
    total: string;
  }> = await db.query(
    `SELECT c."id" AS category_id, c."key", c."name", COALESCE(SUM(a."amount"), 0) AS total
       FROM "expense_allocations" a
       JOIN "expenses" e ON e."id" = a."expenseId" AND e."tenantId" = a."tenantId"
       JOIN "expense_categories" c ON c."id" = e."categoryId"
      WHERE a."tenantId" = $1
        AND e."currency" = $2
        AND e."status" <> 'VOID'
        AND e."incurred_on" BETWEEN $3::date AND $4::date
        AND ($5::uuid[] IS NULL OR a."branchId" = ANY($5::uuid[]))
      GROUP BY c."id", c."key", c."name"
      ORDER BY total DESC, c."key"`,
    [a.tenantId, a.currency, a.from, a.to, a.branchIds],
  );
  return rows.map((r) => ({
    categoryId: r.category_id,
    key: r.key,
    name: r.name,
    total: Number(r.total),
  }));
}
