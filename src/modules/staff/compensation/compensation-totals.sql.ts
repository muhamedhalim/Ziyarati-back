import { toCents } from '../../../common/utils/money.util';

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager. */
interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface DoctorCompensationArgs {
  tenantId: string;
  currency: string;
  /** Clinic-local `YYYY-MM-DD`, inclusive. */
  from: string;
  to: string;
  /** NULL = clinic-wide (branch-less entries included); an array = only entries attributed to those branches. */
  branchIds: string[] | null;
  /** Also return the per-doctor split (callers holding `compensation.read` only). */
  byStaff?: boolean;
}

export interface DoctorCompensation {
  totalCents: number;
  byBranch: Array<{ branchId: string | null; cents: number }>;
  byStaff: Array<{ staffId: string; cents: number }> | null;
}

/**
 * Doctor Compensation for a window (spec 018, internal-hooks §2): Σ EARNED +
 * REFUND_DEDUCTION + PERIODIC + MINIMUM_TOPUP + ADJUSTMENT entries by their
 * clinic-local `earned_on`. A doctor OPENING balance is a debt carried in, never
 * an expense, so it is excluded. A LEAF file (plain function over `query()`): the
 * Financial tab, the doctor breakdown, the month-close snapshot and the exports
 * all call it, so the figure is computed once (LXXVI).
 */
export async function queryDoctorCompensation(
  db: Db,
  args: DoctorCompensationArgs,
): Promise<DoctorCompensation> {
  const params = [
    args.tenantId,
    args.currency,
    args.from,
    args.to,
    args.branchIds,
  ];
  const where = `"tenantId" = $1 AND "currency" = $2 AND "kind" <> 'OPENING_BALANCE'
        AND "earned_on" BETWEEN $3::date AND $4::date
        AND ($5::uuid[] IS NULL OR "branchId" = ANY($5::uuid[]))`;
  const [byBranch, byStaff] = await Promise.all([
    db.query(
      `SELECT "branchId", COALESCE(SUM("amount"), 0) AS total
         FROM "compensation_entries" WHERE ${where} GROUP BY "branchId"`,
      params,
    ) as Promise<Array<{ branchId: string | null; total: string }>>,
    args.byStaff
      ? (db.query(
          `SELECT "staffId", COALESCE(SUM("amount"), 0) AS total
             FROM "compensation_entries" WHERE ${where} GROUP BY "staffId"`,
          params,
        ) as Promise<Array<{ staffId: string; total: string }>>)
      : Promise.resolve(null),
  ]);
  return {
    totalCents: byBranch.reduce((a, r) => a + toCents(r.total), 0),
    byBranch: byBranch.map((r) => ({
      branchId: r.branchId,
      cents: toCents(r.total),
    })),
    byStaff: byStaff
      ? byStaff.map((r) => ({ staffId: r.staffId, cents: toCents(r.total) }))
      : null,
  };
}
