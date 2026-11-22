/**
 * Treasury balances and net cash flow — the ONE authority (spec 018, internal-
 * hooks §2, LXXVI), as plain SQL functions so the Treasury tab, the cash-close
 * preview and the Financial tab all read the same numbers without a module cycle.
 *
 * Balance(account, D) = Σ IN − Σ OUT over `business_date <= D`.
 * Net cash flow = Σ IN − Σ OUT over a window, EXCLUDING movements that only move
 * money between the clinic's own accounts: `TRANSFER` (both legs of a manual
 * transfer, and the clearing-out leg of a payout) and `PAYOUT_RECEIVED` (the bank-in
 * leg of that payout, whose money was already counted when the gateway captured it).
 */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export const NET_CASH_FLOW_EXCLUDED_CATEGORIES = [
  'TRANSFER',
  'PAYOUT_RECEIVED',
] as const;

const SIGNED = `CASE mv."direction" WHEN 'IN' THEN mv."amount" ELSE -mv."amount" END`;

/** Balances of the given accounts in ONE grouped statement (no per-account loop). */
export async function queryAccountBalances(
  db: Db,
  tenantId: string,
  accountIds: string[],
  asOfDate: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (accountIds.length === 0) return out;
  const rows: Array<{ accountId: string; balance: string }> = await db.query(
    `SELECT mv."accountId", SUM(${SIGNED}) AS balance
       FROM "treasury_movements" mv
      WHERE mv."tenantId" = $1 AND mv."accountId" = ANY($2::uuid[])
        AND mv."business_date" <= $3::date
      GROUP BY mv."accountId"`,
    [tenantId, accountIds, asOfDate],
  );
  for (const r of rows) out.set(r.accountId, Number(r.balance));
  return out;
}

export interface NetCashFlowArgs {
  tenantId: string;
  currency: string;
  /** `null` = clinic-wide (every account, including bank and clearing). */
  branchIds: string[] | null;
  /** Inclusive clinic-local dates. */
  from: string;
  to: string;
}

export interface NetCashFlow {
  in: number;
  out: number;
  net: number;
}

export async function queryNetCashFlow(
  db: Db,
  a: NetCashFlowArgs,
): Promise<NetCashFlow> {
  const [row]: Array<{ inflow: string; outflow: string }> = await db.query(
    `SELECT COALESCE(SUM(mv."amount") FILTER (WHERE mv."direction" = 'IN'), 0) AS inflow,
            COALESCE(SUM(mv."amount") FILTER (WHERE mv."direction" = 'OUT'), 0) AS outflow
       FROM "treasury_movements" mv
      WHERE mv."tenantId" = $1 AND mv."currency" = $2
        AND mv."business_date" BETWEEN $3::date AND $4::date
        AND mv."category" <> ALL($5::text[])
        AND ($6::uuid[] IS NULL OR mv."branchId" = ANY($6::uuid[]))`,
    [
      a.tenantId,
      a.currency,
      a.from,
      a.to,
      [...NET_CASH_FLOW_EXCLUDED_CATEGORIES],
      a.branchIds,
    ],
  );
  const inflow = Math.round(Number(row.inflow) * 100) / 100;
  const outflow = Math.round(Number(row.outflow) * 100) / 100;
  return {
    in: inflow,
    out: outflow,
    net: Math.round((inflow - outflow) * 100) / 100,
  };
}

export interface CashFlowByCategoryRow {
  category: string;
  in: number;
  out: number;
  /** True for the own-account moves (transfers, payout bank-in): shown, never part of net cash flow. */
  excludedFromNet: boolean;
}

const round2 = (v: unknown): number => Math.round(Number(v) * 100) / 100;

/**
 * Cash flow by movement category — ONE grouped statement over the SAME rows and
 * filter as {@link queryNetCashFlow}, so Σ (in − out) over the rows that are not
 * `excludedFromNet` equals `queryNetCashFlow(...).net` exactly.
 */
export async function queryCashFlowByCategory(
  db: Db,
  a: NetCashFlowArgs,
): Promise<CashFlowByCategoryRow[]> {
  const rows: Array<{ category: string; inflow: string; outflow: string }> =
    await db.query(
      `SELECT mv."category",
              COALESCE(SUM(mv."amount") FILTER (WHERE mv."direction" = 'IN'), 0) AS inflow,
              COALESCE(SUM(mv."amount") FILTER (WHERE mv."direction" = 'OUT'), 0) AS outflow
         FROM "treasury_movements" mv
        WHERE mv."tenantId" = $1 AND mv."currency" = $2
          AND mv."business_date" BETWEEN $3::date AND $4::date
          AND ($5::uuid[] IS NULL OR mv."branchId" = ANY($5::uuid[]))
        GROUP BY mv."category"
        ORDER BY mv."category"`,
      [a.tenantId, a.currency, a.from, a.to, a.branchIds],
    );
  const excluded = new Set<string>(NET_CASH_FLOW_EXCLUDED_CATEGORIES);
  return rows.map((r) => ({
    category: r.category,
    in: round2(r.inflow),
    out: round2(r.outflow),
    excludedFromNet: excluded.has(r.category),
  }));
}

export interface CashFlowByAccountRow {
  accountId: string;
  name: string;
  kind: string;
  opening: number;
  in: number;
  out: number;
  closing: number;
}

/**
 * Per-account opening / in / out / closing for a window — ONE grouped statement.
 * `opening` = balance before `from`; `closing` = `opening + in − out` (the same
 * balance {@link queryAccountBalances} reports as of `to`). Accounts with no
 * movement up to `to` are omitted (their balance is zero).
 */
export async function queryCashFlowByAccount(
  db: Db,
  a: NetCashFlowArgs,
): Promise<CashFlowByAccountRow[]> {
  const rows: Array<{
    id: string;
    name: string;
    kind: string;
    opening: string;
    inflow: string;
    outflow: string;
  }> = await db.query(
    `SELECT acc."id", acc."name", acc."kind",
            COALESCE(SUM(${SIGNED}) FILTER (WHERE mv."business_date" < $3::date), 0) AS opening,
            COALESCE(SUM(mv."amount") FILTER (WHERE mv."direction" = 'IN'
              AND mv."business_date" >= $3::date), 0) AS inflow,
            COALESCE(SUM(mv."amount") FILTER (WHERE mv."direction" = 'OUT'
              AND mv."business_date" >= $3::date), 0) AS outflow
       FROM "treasury_movements" mv
       JOIN "treasury_accounts" acc ON acc."id" = mv."accountId" AND acc."tenantId" = mv."tenantId"
      WHERE mv."tenantId" = $1 AND mv."currency" = $2
        AND mv."business_date" <= $4::date
        AND ($5::uuid[] IS NULL OR mv."branchId" = ANY($5::uuid[]))
      GROUP BY acc."id", acc."name", acc."kind"
      ORDER BY acc."kind", acc."name", acc."id"`,
    [a.tenantId, a.currency, a.from, a.to, a.branchIds],
  );
  return rows.map((r) => {
    const opening = round2(r.opening);
    const inflow = round2(r.inflow);
    const outflow = round2(r.outflow);
    return {
      accountId: r.id,
      name: r.name,
      kind: r.kind,
      opening,
      in: inflow,
      out: outflow,
      closing: round2(opening + inflow - outflow),
    };
  });
}
