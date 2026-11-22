import { fromCents, toCents } from '../../common/utils/money.util';
import type { Receivables } from '../payments/invoice-queries';
import type {
  FinanceBreakdownRow,
  FinanceMetrics,
} from './financial-analytics.service';

/**
 * The month-close snapshot and its pure helpers (spec 018, Q3, R12, tasks
 * T111/T112). The snapshot is a CLINIC-WIDE record of one closed month, built by
 * `FinancialAnalyticsService.buildMonthSnapshot` and stored by the month-close
 * orchestrator; `FinancialAnalyticsService` serves a window made of whole closed
 * months from it. Everything here is a plain function — no I/O.
 *
 * Grain (a documented narrowing of R12's per-day grain): the month's Financial-tab
 * figures — the summary tiles, each breakdown dimension (branch, doctor, service,
 * channel, and the day grain of the period dimension), month-end receivables and
 * month-end treasury balances. A window that is NOT made of whole closed months,
 * or a branch-scoped caller, is answered live: a closed month is immutable by
 * construction, so the live answer is the same figure.
 */

export const SNAPSHOT_SCHEMA = 1;

export interface SnapshotBreakdownBody {
  rows: FinanceBreakdownRow[];
  unattributed: FinanceBreakdownRow;
  total: Omit<FinanceBreakdownRow, 'key' | 'label'>;
}

export type SnapshotBreakdownKey = 'branch' | 'doctor' | 'service' | 'channel' | 'period';

export interface MonthSnapshot {
  schema: typeof SNAPSHOT_SCHEMA;
  period: string;
  currency: string;
  timezone: string;
  from: string;
  to: string;
  builtAt: string;
  summary: {
    metrics: FinanceMetrics;
    otherCurrency: { count: number; amount: number };
    otherCurrencySales: { count: number; amount: number };
    notTracked: { treasury: boolean; compensation: boolean };
  };
  /** `period` holds the DAY grain. */
  breakdowns: Record<SnapshotBreakdownKey, SnapshotBreakdownBody>;
  /** Receivables as of the month's last day. */
  receivables: Receivables;
  /** Treasury balances at the month's last day. */
  balances: Array<{
    accountId: string;
    name: string;
    kind: string;
    currency: string;
    balance: number;
  }>;
}

/** Narrowing guard: the stored JSON is trusted only when it is this schema for this period. */
export function asMonthSnapshot(
  raw: Record<string, unknown>,
  period: string,
): MonthSnapshot | null {
  if (raw?.schema !== SNAPSHOT_SCHEMA || raw.period !== period) return null;
  return raw as unknown as MonthSnapshot;
}

// ───────────────────────────── months of a window ─────────────────────────── //

const pad2 = (n: number) => String(n).padStart(2, '0');

const daysIn = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

/** First and last clinic-local day of a `YYYY-MM` period. */
export function periodBounds(period: string): { from: string; to: string } {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return {
    from: `${period}-01`,
    to: `${period}-${pad2(daysIn(year, month))}`,
  };
}

/**
 * The `YYYY-MM` periods a window consists of, when (and only when) the window
 * starts on a first day and ends on a last day of a month; otherwise `null`.
 */
export function wholeMonthsOfWindow(from: string, to: string): string[] | null {
  if (from > to || from.slice(8, 10) !== '01') return null;
  const lastPeriod = to.slice(0, 7);
  if (periodBounds(lastPeriod).to !== to) return null;
  const out: string[] = [];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  for (;;) {
    const period = `${year}-${pad2(month)}`;
    out.push(period);
    if (period === lastPeriod) return out;
    if (out.length > 60) return null;
    month += 1;
    if (month === 13) {
      month = 1;
      year += 1;
    }
  }
}

/** Every period a window touches (partial months included), oldest first. */
export function periodsTouched(from: string, to: string): [string, string] {
  return [from.slice(0, 7), to.slice(0, 7)];
}

// ───────────────────────────── additive merges ────────────────────────────── //

const sumNumbers = (values: number[]): number =>
  fromCents(values.reduce((a, v) => a + toCents(v), 0));

const sumNullable = (values: Array<number | null>): number | null => {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : sumNumbers(present);
};

/**
 * The window's summary metrics from its months' snapshots: every flow is a sum in
 * integer cents; the receivables are the LAST month's (a point in time); the
 * operating profit is recomputed from the summed parts (never summed itself), and
 * stays `null` only when compensation was untracked in every month.
 */
export function mergeSnapshotMetrics(
  months: readonly MonthSnapshot[],
): MonthSnapshot['summary'] {
  const metrics = months.map((s) => s.summary.metrics);
  const refund = (pick: (r: FinanceMetrics['refunds']) => number) =>
    sumNumbers(metrics.map((x) => pick(x.refunds)));
  const operatingExpenses = sumNullable(metrics.map((x) => x.operatingExpenses));
  const doctorCompensation = sumNullable(
    metrics.map((x) => x.doctorCompensation),
  );
  const netSales = sumNumbers(metrics.map((x) => x.netSales));
  const salesRefunds = refund((r) => r.sales);
  const merged: FinanceMetrics = {
    grossSales: sumNumbers(metrics.map((x) => x.grossSales)),
    discounts: sumNumbers(metrics.map((x) => x.discounts)),
    netSales,
    nonVisitSales: sumNumbers(metrics.map((x) => x.nonVisitSales)),
    grossCollections: sumNumbers(metrics.map((x) => x.grossCollections)),
    refunds: {
      total: refund((r) => r.total),
      sales: salesRefunds,
      collectionReversal: refund((r) => r.collectionReversal),
      prepayment: refund((r) => r.prepayment),
    },
    collectedRevenue: sumNumbers(metrics.map((x) => x.collectedRevenue)),
    outstandingReceivables:
      metrics[metrics.length - 1]?.outstandingReceivables ?? null,
    operatingExpenses,
    doctorCompensation,
    operatingProfit:
      doctorCompensation === null
        ? null
        : fromCents(
            toCents(netSales) -
              toCents(salesRefunds) -
              toCents(operatingExpenses ?? 0) -
              toCents(doctorCompensation),
          ),
    netCashFlow: sumNullable(metrics.map((x) => x.netCashFlow)),
  };
  const pairs = (pick: (s: MonthSnapshot) => { count: number; amount: number }) => ({
    count: months.reduce((a, s) => a + pick(s).count, 0),
    amount: sumNumbers(months.map((s) => pick(s).amount)),
  });
  return {
    metrics: merged,
    otherCurrency: pairs((s) => s.summary.otherCurrency),
    otherCurrencySales: pairs((s) => s.summary.otherCurrencySales),
    notTracked: {
      treasury: months.every((s) => s.summary.notTracked.treasury),
      compensation: months.every((s) => s.summary.notTracked.compensation),
    },
  };
}

type RowNumbers = Omit<FinanceBreakdownRow, 'key' | 'label'>;

const ROW_NULLABLE = [
  'grossCollections',
  'refunds',
  'collectedRevenue',
  'doctorCompensation',
] as const;

function mergeRows(rows: readonly FinanceBreakdownRow[], key: string | null) {
  const out: FinanceBreakdownRow = {
    key,
    label: rows.find((r) => r.label !== null)?.label ?? null,
    grossSales: sumNumbers(rows.map((r) => r.grossSales)),
    discounts: sumNumbers(rows.map((r) => r.discounts)),
    netSales: sumNumbers(rows.map((r) => r.netSales)),
    count: rows.reduce((a, r) => a + r.count, 0),
    grossCollections: null,
    refunds: null,
    collectedRevenue: null,
    doctorCompensation: null,
  };
  for (const f of ROW_NULLABLE) out[f] = sumNullable(rows.map((r) => r[f]));
  return out;
}

const blankRow = (key: string | null): FinanceBreakdownRow => ({
  key,
  label: null,
  grossSales: 0,
  discounts: 0,
  netSales: 0,
  count: 0,
  grossCollections: 0,
  refunds: 0,
  collectedRevenue: 0,
  doctorCompensation: 0,
});

/**
 * One breakdown over several closed months: rows with the same key are summed (the
 * day grain never overlaps, so its rows simply concatenate), then ordered exactly as
 * the live breakdown orders them (net sales descending, key ascending).
 * `maskDoctorCompensation` blanks the per-doctor column for a caller without
 * `compensation.read` (OD-13); the scope total stays.
 */
export function mergeSnapshotBreakdowns(
  bodies: readonly SnapshotBreakdownBody[],
  maskDoctorCompensation: boolean,
): SnapshotBreakdownBody {
  const byKey = new Map<string, FinanceBreakdownRow[]>();
  const loose: FinanceBreakdownRow[] = [];
  for (const body of bodies) {
    for (const r of body.rows) {
      const list = byKey.get(r.key as string) ?? [];
      list.push(r);
      byKey.set(r.key as string, list);
    }
    loose.push(body.unattributed);
  }
  const rows = [...byKey.entries()]
    .map(([key, list]) => mergeRows(list, key))
    .sort((a, b) => b.netSales - a.netSales || (a.key! < b.key! ? -1 : 1));
  const unattributed = loose.length > 0 ? mergeRows(loose, null) : blankRow(null);
  if (maskDoctorCompensation) {
    for (const r of rows) r.doctorCompensation = null;
    unattributed.doctorCompensation = null;
  }
  const totalOf = mergeRows(bodies.map((b) => ({ key: null, label: null, ...b.total })), null);
  const { key: _k, label: _l, ...total } = totalOf;
  void _k;
  void _l;
  return { rows, unattributed, total: total as RowNumbers };
}
