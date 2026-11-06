import type ExcelJSType from 'exceljs';

import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { AdvancedAnalyticsService } from '../analytics/advanced-analytics.service';
import { PeopleAnalyticsService } from '../analytics/people/people-analytics.service';
import { buildAdvancedReportSheets } from './advanced-report.workbook';
import { XlsxWriterService } from './xlsx-writer.service';

/**
 * The Advanced tab's one-click workbook: every displayed section, in screen
 * order, built from the SAME service payloads the screen reads. These tests
 * feed fixed payloads in and read the generated `.xlsx` back out, so what is
 * asserted is the file a clinic would actually open.
 */
const USER = { id: 'u1', permissions: [] } as unknown as AuthenticatedUser;

const envelope = (branchId = 'ALL') => ({
  range: { from: '2026-08-01', to: '2026-08-03' },
  scope: { branchId },
  currency: 'SAR',
  timezone: 'Asia/Riyadh',
  generatedAt: '2026-08-04T00:00:00.000Z',
});

function makeDeps(opts: { branchId?: string; withActivity?: boolean } = {}) {
  const env = envelope(opts.branchId);
  const page = <T>(data: T[]) => ({
    ...env,
    empty: data.length === 0,
    data,
    total: data.length,
  });
  const advanced = {
    appointmentsTrend: jest.fn().mockResolvedValue({
      ...env,
      empty: false,
      data: [
        { date: '2026-08-01', total: 3, completed: 2, cancelled: 1, noShow: 0 },
        { date: '2026-08-02', total: 0, completed: 0, cancelled: 0, noShow: 0 },
      ],
    }),
    salesTrend: jest.fn().mockResolvedValue({
      ...env,
      empty: false,
      summary: { totalSales: 250.5, consultations: 3, averageSale: 83.5 },
      data: [{ date: '2026-08-01', sales: 250.5, consultations: 3 }],
    }),
    rates: jest.fn().mockResolvedValue({
      ...env,
      empty: false,
      cancellationRate: 0.3333,
      cancellationByPatient: 1,
      cancellationByClinic: 0,
      cancellationUnattributed: 0,
      noShowRate: 0,
      completionRate: 0.6667,
      totalAppointments: 3,
      openAppointments: 0,
    }),
    retention: jest.fn().mockResolvedValue({ ...env, empty: true }),
    performanceServices: jest
      .fn()
      .mockResolvedValue(
        page([{ name: 'Checkup', appointments: 3, revenue: 300 }]),
      ),
    performanceBranches: jest.fn().mockResolvedValue(page([])),
    performanceChannels: jest.fn().mockResolvedValue(
      page([
        {
          source: 'MANUAL',
          appointments: 3,
          completionRate: 0.5,
          revenue: 250.5,
        },
      ]),
    ),
  };
  const people = {
    staffOverview: jest.fn().mockResolvedValue({
      ...env,
      staff: {
        total: 3,
        byRole: [
          { slug: 'doctor', name: 'Doctor', members: 2 },
          { slug: null, name: null, members: 1 },
        ],
      },
      activitiesIncluded: !!opts.withActivity,
      empty: false,
      data: [
        {
          userId: 'x1',
          // A formula-shaped name: must be neutralised by the writer, not executed by Excel.
          name: '=HYPERLINK("http://evil","Dr")',
          appointments: 3,
          completedAppointments: 2,
          cancelledAppointments: 1,
          noShowAppointments: 0,
          noShowRate: 0,
          revenue: 250.5,
          avgRating: 4.5,
          clients: 2,
          activities: opts.withActivity ? 7 : null,
        },
      ],
      totals: {},
    }),
    customersOverview: jest.fn().mockResolvedValue({
      ...env,
      previousRange: { from: '2026-07-29', to: '2026-07-31' },
      totalCustomers: opts.branchId ? null : 10,
      current: {
        newCustomers: opts.branchId ? null : 4,
        activeCustomers: 5,
        engagedCustomers: 6,
        newCustomersBooked: opts.branchId ? null : 2,
      },
      previous: {
        newCustomers: opts.branchId ? null : 1,
        activeCustomers: 2,
        engagedCustomers: 3,
        newCustomersBooked: opts.branchId ? null : 0,
      },
      rates: {
        bookingRate: opts.branchId ? null : 0.5,
        newCustomerBookingRate: opts.branchId ? null : 0.5,
      },
      tags: opts.branchId
        ? null
        : {
            data: [{ tagId: 't1', name: 'VIP', color: null, customers: 4 }],
            tagged: 4,
            untagged: 6,
          },
    }),
  };
  return { advanced, people };
}

async function build(opts?: Parameters<typeof makeDeps>[0]) {
  const { advanced, people } = makeDeps(opts);
  const sheets = await buildAdvancedReportSheets(
    {
      advanced: advanced as unknown as AdvancedAnalyticsService,
      people: people as unknown as PeopleAnalyticsService,
    },
    {
      tenantId: 'tenant-1',
      user: USER,
      filters: {
        from: '2026-08-01',
        to: '2026-08-03',
        branchId: opts?.branchId,
      },
      branchName: async () => 'Riyadh Branch',
    },
  );
  return { sheets, advanced, people };
}

const rowsOf = (
  sheets: Awaited<ReturnType<typeof build>>['sheets'],
  name: string,
) => sheets.find((s) => s.name === name)!.rows;

describe('buildAdvancedReportSheets', () => {
  it('has one sheet per displayed section, in screen order, staff and customers included', async () => {
    const { sheets } = await build();
    expect(sheets.map((s) => s.name)).toEqual([
      'Summary',
      'Appointments Trend',
      'Sales Trend',
      'Rates',
      'Retention',
      'Services',
      'Branches',
      'Channels',
      'Staff by Role',
      'Staff Performance',
      'Customers',
      'Customer Tags',
    ]);
    for (const s of sheets) expect(s.name.length).toBeLessThanOrEqual(31);
  });

  it('states the applied filters on the Summary sheet', async () => {
    const { sheets } = await build();
    expect(rowsOf(sheets, 'Summary')).toEqual(
      expect.arrayContaining([
        { item: 'From', value: '2026-08-01' },
        { item: 'To', value: '2026-08-03' },
        { item: 'Branch', value: 'All branches' },
        { item: 'Sales currency', value: 'SAR' },
        { item: 'Total sales', value: 250.5 },
      ]),
    );
  });

  it('names the branch (not its id) when the report is branch-pinned', async () => {
    const { sheets } = await build({ branchId: 'b-1' });
    expect(rowsOf(sheets, 'Summary')).toContainEqual({
      item: 'Branch',
      value: 'Riyadh Branch',
    });
  });

  it('writes rates as percentages and leaves an empty section as headers only', async () => {
    const { sheets } = await build();
    expect(rowsOf(sheets, 'Rates')).toContainEqual({
      metric: 'Completion rate (%)',
      value: 66.67,
    });
    expect(rowsOf(sheets, 'Retention')).toEqual([]);
    expect(rowsOf(sheets, 'Branches')).toEqual([]);
  });

  it('exports the staff distribution and per-staff rows, with activity blank unless audit.read was held', async () => {
    const without = await build({ withActivity: false });
    expect(rowsOf(without.sheets, 'Staff by Role')).toEqual([
      { role: 'Total staff', members: 3 },
      { role: 'Doctor', members: 2 },
      { role: 'No role assigned', members: 1 },
    ]);
    expect(rowsOf(without.sheets, 'Staff Performance')[0]).toMatchObject({
      appointments: 3,
      clients: 2,
      noShowRate: 0,
      activities: '',
    });
    const withAct = await build({ withActivity: true });
    expect(rowsOf(withAct.sheets, 'Staff Performance')[0]).toMatchObject({
      activities: 7,
    });
  });

  it('exports customers against the previous period, with the tag split and an untagged row', async () => {
    const { sheets } = await build();
    const customers = rowsOf(sheets, 'Customers');
    expect(customers).toContainEqual({
      metric: 'Active customers',
      current: 5,
      previous: 2,
    });
    expect(customers).toContainEqual({
      metric: 'Booking rate (%)',
      current: 50,
      previous: '',
    });
    expect(rowsOf(sheets, 'Customer Tags')).toEqual([
      { tag: 'VIP', customers: 4 },
      { tag: 'No tag', customers: 6 },
    ]);
  });

  it('leaves clinic-wide customer figures blank for a branch-pinned report (customers have no branch)', async () => {
    const { sheets } = await build({ branchId: 'b-1' });
    const customers = rowsOf(sheets, 'Customers');
    expect(customers).toContainEqual({
      metric: 'New customers',
      current: '',
      previous: '',
    });
    expect(customers).toContainEqual({
      metric: 'Total customers (now)',
      current: '',
      previous: '',
    });
    expect(rowsOf(sheets, 'Customer Tags')).toEqual([]);
  });

  it('walks every page of a paginated table', async () => {
    const { advanced } = makeDeps();
    const rows = Array.from({ length: 150 }, (_, i) => ({
      name: `S${i}`,
      appointments: 1,
      revenue: 1,
    }));
    advanced.performanceServices.mockImplementation(
      async (
        _t: string,
        _u: unknown,
        dto: { page: number; limit: number },
      ) => ({
        ...envelope(),
        empty: false,
        data: rows.slice((dto.page - 1) * dto.limit, dto.page * dto.limit),
        total: rows.length,
      }),
    );
    const { people } = makeDeps();
    const sheets = await buildAdvancedReportSheets(
      {
        advanced: advanced as unknown as AdvancedAnalyticsService,
        people: people as unknown as PeopleAnalyticsService,
      },
      {
        tenantId: 'tenant-1',
        user: USER,
        filters: { from: '2026-08-01', to: '2026-08-03' },
        branchName: async () => '',
      },
    );
    expect(rowsOf(sheets, 'Services')).toHaveLength(150);
    expect(advanced.performanceServices).toHaveBeenCalledTimes(2);
  });
});

describe('XlsxWriterService.writeSheetsToBuffer — the real .xlsx', () => {
  beforeAll(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('exceljs');
  }, 60_000);

  it('round-trips every sheet with its header row, and neutralises a formula-shaped cell', async () => {
    const { sheets } = await build({ withActivity: true });
    const { buffer, rowCount } =
      await new XlsxWriterService().writeSheetsToBuffer(sheets);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ExcelJS = require('exceljs') as typeof ExcelJSType;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);

    expect(workbook.worksheets.map((w) => w.name)).toEqual(
      sheets.map((s) => s.name),
    );
    expect(rowCount).toBe(sheets.reduce((n, s) => n + s.rows.length, 0));

    // An empty section still opens as a labelled sheet.
    expect(workbook.getWorksheet('Retention')!.getRow(1).getCell(1).value).toBe(
      'Metric',
    );

    const staff = workbook.getWorksheet('Staff Performance')!;
    expect(staff.getRow(1).values).toEqual(
      expect.arrayContaining(['Staff', 'Clients', 'Activities']),
    );
    expect(String(staff.getRow(2).getCell(1).value).startsWith("'=")).toBe(
      true,
    );
  });
});
