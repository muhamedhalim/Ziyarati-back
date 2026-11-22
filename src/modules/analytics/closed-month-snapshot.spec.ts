import {
  mergeSnapshotBreakdowns,
  mergeSnapshotMetrics,
  periodBounds,
  wholeMonthsOfWindow,
  type MonthSnapshot,
  type SnapshotBreakdownBody,
} from './closed-month-snapshot';
import type { FinanceBreakdownRow, FinanceMetrics } from './financial-analytics.service';

const metrics = (o: Partial<FinanceMetrics> = {}): FinanceMetrics => ({
  grossSales: 1000,
  discounts: 100,
  netSales: 900,
  nonVisitSales: 0,
  grossCollections: 800,
  refunds: { total: 50, sales: 30, collectionReversal: 10, prepayment: 10 },
  collectedRevenue: 750,
  outstandingReceivables: 120,
  operatingExpenses: 200,
  doctorCompensation: 300,
  operatingProfit: 370,
  netCashFlow: 400,
  ...o,
});

const month = (period: string, m: FinanceMetrics): MonthSnapshot =>
  ({
    schema: 1,
    period,
    summary: {
      metrics: m,
      otherCurrency: { count: 1, amount: 10 },
      otherCurrencySales: { count: 0, amount: 0 },
      notTracked: { treasury: false, compensation: m.doctorCompensation === null },
    },
  }) as unknown as MonthSnapshot;

const row = (key: string | null, net: number, comp: number | null = 5): FinanceBreakdownRow => ({
  key,
  label: key ? `L-${key}` : null,
  grossSales: net,
  discounts: 0,
  netSales: net,
  count: 1,
  grossCollections: net,
  refunds: 0,
  collectedRevenue: net,
  doctorCompensation: comp,
});

describe('wholeMonthsOfWindow', () => {
  it('lists the months of a window made of whole months', () => {
    expect(wholeMonthsOfWindow('2026-10-01', '2026-10-31')).toEqual(['2026-10']);
    expect(wholeMonthsOfWindow('2026-11-01', '2027-01-31')).toEqual([
      '2026-11',
      '2026-12',
      '2027-01',
    ]);
  });
  it('refuses a partial month on either side', () => {
    expect(wholeMonthsOfWindow('2026-10-02', '2026-10-31')).toBeNull();
    expect(wholeMonthsOfWindow('2026-10-01', '2026-10-30')).toBeNull();
    expect(wholeMonthsOfWindow('2026-10-01', '2026-02-28')).toBeNull();
  });
  it('knows February', () => {
    expect(periodBounds('2028-02').to).toBe('2028-02-29');
    expect(wholeMonthsOfWindow('2027-02-01', '2027-02-28')).toEqual(['2027-02']);
  });
});

describe('mergeSnapshotMetrics', () => {
  it('one month is the month itself', () => {
    const merged = mergeSnapshotMetrics([month('2026-10', metrics())]);
    expect(merged.metrics).toEqual(metrics());
  });

  it('sums flows, takes the last receivables and recomputes the profit', () => {
    const merged = mergeSnapshotMetrics([
      month('2026-10', metrics({ outstandingReceivables: 120 })),
      month('2026-11', metrics({ outstandingReceivables: 90 })),
    ]).metrics;
    expect(merged.netSales).toBe(1800);
    expect(merged.refunds).toEqual({
      total: 100,
      sales: 60,
      collectionReversal: 20,
      prepayment: 20,
    });
    expect(merged.outstandingReceivables).toBe(90);
    // 1800 − 60 − 400 − 600
    expect(merged.operatingProfit).toBe(740);
  });

  it('keeps compensation and profit null when no month tracked it', () => {
    const untracked = metrics({ doctorCompensation: null, operatingProfit: null });
    const merged = mergeSnapshotMetrics([month('2026-10', untracked)]).metrics;
    expect(merged.doctorCompensation).toBeNull();
    expect(merged.operatingProfit).toBeNull();
  });

  it('adds without float drift', () => {
    const merged = mergeSnapshotMetrics([
      month('2026-10', metrics({ netSales: 0.1 })),
      month('2026-11', metrics({ netSales: 0.2 })),
    ]).metrics;
    expect(merged.netSales).toBe(0.3);
  });
});

describe('mergeSnapshotBreakdowns', () => {
  const body = (rows: FinanceBreakdownRow[], un: FinanceBreakdownRow): SnapshotBreakdownBody => ({
    rows,
    unattributed: un,
    total: (() => {
      const all = [...rows, un];
      const { key: _k, label: _l, ...t } = row(null, all.reduce((a, r) => a + r.netSales, 0), 0);
      void _k;
      void _l;
      return t;
    })(),
  });

  it('merges rows by key across months and orders by net sales', () => {
    const merged = mergeSnapshotBreakdowns(
      [
        body([row('a', 100), row('b', 300)], row(null, 10)),
        body([row('a', 250)], row(null, 5)),
      ],
      false,
    );
    expect(merged.rows.map((r) => [r.key, r.netSales])).toEqual([
      ['a', 350],
      ['b', 300],
    ]);
    expect(merged.unattributed.netSales).toBe(15);
    expect(merged.total.netSales).toBe(665);
    expect(merged.rows[0].doctorCompensation).toBe(10);
  });

  it('blanks the per-doctor compensation for a caller without compensation.read, keeping the total', () => {
    const b = body([row('a', 100, 40)], row(null, 0, 0));
    b.total.doctorCompensation = 40;
    const merged = mergeSnapshotBreakdowns([b], true);
    expect(merged.rows[0].doctorCompensation).toBeNull();
    expect(merged.unattributed.doctorCompensation).toBeNull();
    expect(merged.total.doctorCompensation).toBe(40);
  });
});
