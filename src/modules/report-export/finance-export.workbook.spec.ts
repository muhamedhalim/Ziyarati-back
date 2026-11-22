import { PERMISSION } from '../../rbac/rbac.constants';
import { buildFinanceExportSheets } from './finance-export.workbook';

/**
 * T118 (spec 018, US6): the workbook copies the screen's figures through and
 * applies the OD-13 column rule; headers name the measure (FR-051).
 */
const METRICS = {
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
  netCashFlow: null,
};

const breakdownRow = (label: string, comp: number | null) => ({
  key: label,
  label,
  grossSales: 10,
  discounts: 1,
  netSales: 9,
  count: 1,
  grossCollections: 8,
  refunds: 0,
  collectedRevenue: 8,
  doctorCompensation: comp,
});

describe('buildFinanceExportSheets (T118)', () => {
  const user = (...permissions: string[]) =>
    ({ id: 'u1', tenantId: 't1', roles: [], permissions }) as any;

  const deps = (restricted: boolean) => {
    const breakdown = jest.fn(async (_t: string, _u: unknown, dto: { dimension: string }) => ({
      currency: 'SAR',
      dimension: dto.dimension,
      rows: [breakdownRow('A', restricted ? null : 5)],
      unattributed: breakdownRow('Unattributed', null),
      total: breakdownRow('Total', restricted ? null : 5),
      restricted: restricted ? ['perDoctorCompensation'] : [],
    }));
    const summary = jest.fn(async () => ({
      currency: 'SAR',
      window: { from: '2026-08-01', to: '2026-08-31' },
      metrics: METRICS,
      previous: METRICS,
      deltaPct: {},
      otherCurrency: { count: 0, amount: 0 },
    }));
    return {
      finance: { summary, breakdown } as any,
      expenses: { list: jest.fn() } as any,
      compensation: {} as any,
      treasury: { movements: jest.fn() } as any,
    };
  };

  const input = (u: unknown, filters: Record<string, unknown> = {}) => ({
    tenantId: 't1',
    user: u as any,
    filters: { from: '2026-08-01', to: '2026-08-31', ...filters },
    rowCap: 100,
  });

  it('finance-summary carries the screen metrics verbatim and a sheet per breakdown dimension', async () => {
    const d = deps(false);
    const sheets = await buildFinanceExportSheets(
      'finance-summary',
      d,
      input(user(PERMISSION.FINANCE_ANALYTICS_READ, PERMISSION.COMPENSATION_READ)),
    );
    expect(sheets.map((s) => s.name)).toEqual([
      'Summary',
      'By branch',
      'By doctor',
      'By service',
      'By channel',
      'By day',
    ]);
    const find = (m: string) => sheets[0].rows.find((r) => r.measure === m);
    expect(find('Net sales')?.value).toBe(900);
    expect(find('Collected revenue (net of refunds)')?.value).toBe(750);
    expect(find('Refunds — sales refunds')?.value).toBe(30);
    expect(find('Operating profit')?.value).toBe(370);
    // Not tracked = empty cell, never 0.
    expect(find('Net cash flow')?.value).toBe('');
  });

  it('no header is the bare word "Revenue"', async () => {
    const sheets = await buildFinanceExportSheets(
      'finance-summary',
      deps(false),
      input(user()),
    );
    for (const s of sheets) {
      for (const c of s.columns) {
        expect(c.header.trim().toLowerCase()).not.toBe('revenue');
      }
    }
  });

  it('OD-13: without compensation.read the by-doctor sheet has no compensation column or value', async () => {
    const sheets = await buildFinanceExportSheets(
      'finance-summary',
      deps(true),
      input(user(PERMISSION.FINANCE_ANALYTICS_READ)),
    );
    const doctor = sheets.find((s) => s.name === 'By doctor')!;
    expect(doctor.columns.map((c) => c.key)).not.toContain('doctorCompensation');
    for (const r of doctor.rows) expect(r).not.toHaveProperty('doctorCompensation');
    // The scope total is still part of the summary (always returned).
    expect(sheets[0].rows.find((r) => r.measure === 'Doctor compensation')?.value).toBe(300);
  });

  it('with compensation.read the by-doctor sheet includes the per-doctor figure', async () => {
    const sheets = await buildFinanceExportSheets(
      'finance-summary',
      deps(false),
      input(user(PERMISSION.COMPENSATION_READ)),
    );
    const doctor = sheets.find((s) => s.name === 'By doctor')!;
    expect(doctor.columns.map((c) => c.key)).toContain('doctorCompensation');
    expect(doctor.rows[0].doctorCompensation).toBe(5);
  });

  it('breakdown rows + unattributed + total are all present so the file adds up like the screen', async () => {
    const sheets = await buildFinanceExportSheets('finance-summary', deps(false), input(user()));
    const branch = sheets.find((s) => s.name === 'By branch')!;
    expect(branch.rows.map((r) => r.label)).toEqual(['A', 'Unattributed', 'Total']);
  });

  it('a paged export over the cap is refused, not truncated', async () => {
    const d = deps(false);
    d.expenses.list.mockResolvedValue({ data: [{}], total: 101, page: 1, limit: 100 });
    await expect(
      buildFinanceExportSheets('expense-register', d, input(user(), {})),
    ).rejects.toMatchObject({ publicContext: { rows: 101, limit: 100 } });
  });

  it('treasury-movements exports the requested account through the screen query', async () => {
    const d = deps(false);
    d.treasury.movements.mockResolvedValue({
      data: [
        {
          businessDate: '2026-08-02',
          direction: 'IN',
          amount: 40,
          currency: 'SAR',
          category: 'COLLECTION',
          paymentMethod: 'CASH',
          sourceType: 'PAYMENT',
          reason: null,
          matched: false,
          statementRef: null,
        },
      ],
      total: 1,
      page: 1,
      limit: 100,
    });
    const u = user(PERMISSION.TREASURY_READ);
    const sheets = await buildFinanceExportSheets(
      'treasury-movements',
      d,
      input(u, { accountId: 'acc-1' }),
    );
    expect(d.treasury.movements).toHaveBeenCalledWith('t1', u, 'acc-1', expect.objectContaining({ page: 1, limit: 100 }));
    expect(sheets[0].rows).toHaveLength(1);
    expect(sheets[0].rows[0].amount).toBe(40);
    expect(sheets[0].columns.find((c) => c.key === 'amount')?.header).toBe('Movement amount');
  });
});
