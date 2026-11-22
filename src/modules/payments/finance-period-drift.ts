import { toCents } from '../../common/utils/money.util';
import { dayRangeInZone } from '../analytics/analytics.constants';
import { queryOperatingExpenses } from '../expenses/expense-totals.sql';
import { queryDoctorCompensation } from '../staff/compensation/compensation-totals.sql';
import { queryCollectedRevenueTotals } from './collected-revenue.sql';

/**
 * The closed-month drift check (spec 018, R12, T113): a closed month is immutable by
 * construction, so recomputing it must give the snapshot's figures. A difference
 * means a write reached a closed month (a missed guard, a manual SQL fix) and
 * raises the `finance_period_drift` gauge.
 *
 * Covered figures: gross collections, refunds, collected revenue, operating expenses
 * and doctor compensation — the money authorities that are plain SQL functions. Sales
 * are recognised "now" and read through the sales service, which this payments-layer
 * gauge cannot depend on; the month-close e2e (T115) proves them.
 */

interface Db {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface StoredMonth {
  tenantId: string;
  period: string;
  snapshot: {
    currency?: string;
    timezone?: string;
    from?: string;
    to?: string;
    summary?: {
      metrics?: {
        grossCollections?: number;
        refunds?: { total?: number };
        collectedRevenue?: number;
        operatingExpenses?: number | null;
        doctorCompensation?: number | null;
      };
    };
  };
}

export type DriftedFigure =
  | 'grossCollections'
  | 'refundsTotal'
  | 'collectedRevenue'
  | 'operatingExpenses'
  | 'doctorCompensation';

const cents = (v: number | null | undefined): number =>
  v == null ? 0 : toCents(v);

/** Compares a stored month with its live recomputation; returns the figures that differ. */
export async function detectMonthDrift(
  db: Db,
  month: StoredMonth,
): Promise<DriftedFigure[]> {
  const { snapshot, tenantId } = month;
  const metrics = snapshot.summary?.metrics;
  if (
    !metrics ||
    !snapshot.currency ||
    !snapshot.timezone ||
    !snapshot.from ||
    !snapshot.to
  ) {
    return [];
  }
  const { currency, timezone: tz, from, to } = snapshot;
  const window = {
    start: dayRangeInZone(from, tz).start,
    end: dayRangeInZone(to, tz).end,
  };
  const [collected, expenses, compensation] = await Promise.all([
    queryCollectedRevenueTotals(db, {
      tenantId,
      currency,
      window,
      branchIds: null,
    }),
    queryOperatingExpenses(db, {
      tenantId,
      currency,
      from,
      to,
      branchIds: null,
    }),
    queryDoctorCompensation(db, {
      tenantId,
      currency,
      from,
      to,
      branchIds: null,
    }),
  ]);
  const drifted: DriftedFigure[] = [];
  if (cents(collected.grossCollections) !== cents(metrics.grossCollections)) {
    drifted.push('grossCollections');
  }
  if (cents(collected.refunds.total) !== cents(metrics.refunds?.total)) {
    drifted.push('refundsTotal');
  }
  if (cents(collected.collectedRevenue) !== cents(metrics.collectedRevenue)) {
    drifted.push('collectedRevenue');
  }
  if (cents(expenses.total) !== cents(metrics.operatingExpenses)) {
    drifted.push('operatingExpenses');
  }
  // A month where compensation was untracked stores null: nothing to compare.
  if (
    metrics.doctorCompensation != null &&
    compensation.totalCents !== cents(metrics.doctorCompensation)
  ) {
    drifted.push('doctorCompensation');
  }
  return drifted;
}

/** Latest closed months per tenant: at most `perTenant` each, `limit` in all. */
export async function sampleClosedMonths(
  db: Db,
  perTenant = 3,
  limit = 60,
): Promise<StoredMonth[]> {
  const rows = (await db.query(
    `SELECT "tenantId", "period", "snapshot" FROM (
       SELECT "tenantId", "period", "snapshot",
              ROW_NUMBER() OVER (PARTITION BY "tenantId" ORDER BY "period" DESC) AS rn
         FROM "financial_periods" WHERE "status" = 'CLOSED'
     ) x WHERE rn <= $1
     ORDER BY "period" DESC LIMIT $2`,
    [perTenant, limit],
  )) as Array<{ tenantId: string; period: string; snapshot: StoredMonth['snapshot'] }>;
  return rows.map((r) => ({
    tenantId: r.tenantId,
    period: r.period.trim(),
    snapshot: r.snapshot,
  }));
}

/** The gauge: closed months (sampled, run-time bounded) whose live figures differ from the snapshot. */
export async function countPeriodDrift(
  db: Db,
  options: { budgetMs?: number; perTenant?: number; limit?: number } = {},
): Promise<{ checked: number; drifted: number }> {
  const deadline = Date.now() + (options.budgetMs ?? 5_000);
  const months = await sampleClosedMonths(db, options.perTenant, options.limit);
  let checked = 0;
  let drifted = 0;
  for (const month of months) {
    if (Date.now() > deadline) break;
    checked += 1;
    if ((await detectMonthDrift(db, month)).length > 0) drifted += 1;
  }
  return { checked, drifted };
}
