import { AdvancedAnalyticsService } from '../analytics/advanced-analytics.service';
import { PeopleAnalyticsService } from '../analytics/people/people-analytics.service';
import { QueryAdvancedAnalyticsPageDto } from '../analytics/dto/query-advanced-analytics-page.dto';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import type { ExportColumn } from './export-registry';

/**
 * The "Export Report" button on the Advanced tab of `/app/analytics`: ONE
 * workbook holding every section that tab displays, for the filters applied
 * on screen. Not a member of {@link EXPORT_REGISTRY}, whose entries are each
 * a single-sheet table over one existing query — this report is the union of
 * the on-screen payloads, so it is built from the SAME service methods the
 * screen calls (nothing recomputed; the workbook cannot disagree with the
 * page), and it is always generated in the request (every section is bounded
 * by days in range / catalogue size / staff and tag count, never by event
 * volume), so there is no job to track and no report to pick.
 */
export const ADVANCED_REPORT_KEY = 'advanced-analytics' as const;
export const ADVANCED_REPORT_LABEL = 'Advanced Analytics Report';

export interface ExportSheet {
  /** Worksheet name (Excel caps this at 31 characters). */
  name: string;
  columns: readonly ExportColumn[];
  rows: Record<string, unknown>[];
}

/** Largest page the page DTO accepts; used to pull a whole table in few reads. */
const PAGE = 100;

/** Rates are stored as 0..1 ratios; a spreadsheet reader expects percent. */
const pct = (v: number | null | undefined): number | string =>
  v == null ? '' : Math.round(v * 10_000) / 100;

const cols = (...pairs: [string, string][]): ExportColumn[] =>
  pairs.map(([key, header]) => ({ key, header }));

const METRIC_COLS = cols(['metric', 'Metric'], ['value', 'Value']);

export interface WorkbookInput {
  tenantId: string;
  user: AuthenticatedUser;
  filters: { from: string; to: string; branchId?: string };
  /** Resolves the branch name for the Summary sheet (only called for a branch-pinned report). */
  branchName: (branchId: string) => Promise<string>;
}

export async function buildAdvancedReportSheets(
  deps: { advanced: AdvancedAnalyticsService; people: PeopleAnalyticsService },
  input: WorkbookInput,
): Promise<ExportSheet[]> {
  const { advanced, people } = deps;
  const { tenantId, user, filters } = input;

  const pageDto = (page: number) =>
    Object.assign(new QueryAdvancedAnalyticsPageDto(), {
      ...filters,
      page,
      limit: PAGE,
    });
  /** Walks a paginated table to the end (aggregates are cached across pages). */
  const allRows = async <T>(
    loadPage: (dto: QueryAdvancedAnalyticsPageDto) => Promise<{
      data: T[];
      total: number;
    }>,
  ): Promise<T[]> => {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const res = await loadPage(pageDto(page));
      out.push(...res.data);
      if (res.data.length === 0 || out.length >= res.total) return out;
    }
  };

  const base = Object.assign(new QueryAdvancedAnalyticsPageDto(), filters);
  const [
    appointments,
    sales,
    rates,
    retention,
    services,
    branches,
    channels,
    staff,
    customers,
  ] = await Promise.all([
    advanced.appointmentsTrend(tenantId, user, base),
    advanced.salesTrend(tenantId, user, base),
    advanced.rates(tenantId, user, base),
    advanced.retention(tenantId, user, base),
    allRows((d) => advanced.performanceServices(tenantId, user, d)),
    allRows((d) => advanced.performanceBranches(tenantId, user, d)),
    allRows((d) => advanced.performanceChannels(tenantId, user, d)),
    people.staffOverview(tenantId, user, base),
    people.customersOverview(tenantId, user, base),
  ]);

  const scopeBranch = appointments.scope.branchId;
  const branchLabel =
    scopeBranch === 'ALL'
      ? 'All branches'
      : await input.branchName(scopeBranch);
  /** Collected-money currency (payments) — staff revenue below. */
  const cur = appointments.currency;
  /** Sales currency (paid consultations) — the Sales sheets. */
  const salesCur = sales.currency;

  const sheets: ExportSheet[] = [];

  sheets.push({
    name: 'Summary',
    columns: cols(['item', 'Item'], ['value', 'Value']),
    rows: [
      { item: 'Report', value: ADVANCED_REPORT_LABEL },
      { item: 'From', value: appointments.range.from },
      { item: 'To', value: appointments.range.to },
      { item: 'Branch', value: branchLabel },
      { item: 'Sales currency', value: salesCur },
      { item: 'Total sales', value: sales.summary.totalSales },
      {
        item: 'Paid consultations',
        value: sales.summary.consultations,
      },
      { item: 'Average sales value', value: sales.summary.averageSale },
      { item: 'Collected revenue currency', value: cur },
      { item: 'Timezone', value: appointments.timezone },
      { item: 'Generated at', value: new Date().toISOString() },
    ],
  });

  sheets.push({
    name: 'Appointments Trend',
    columns: cols(
      ['date', 'Date'],
      ['total', 'Total'],
      ['completed', 'Completed'],
      ['cancelled', 'Cancelled'],
      ['noShow', 'No-shows'],
    ),
    rows: appointments.data.map((r) => ({ ...r })),
  });

  sheets.push({
    name: 'Sales Trend',
    columns: cols(
      ['date', 'Date'],
      ['sales', `Sales (${salesCur})`],
      ['consultations', 'Paid consultations'],
    ),
    rows: sales.data.map((r) => ({ ...r })),
  });

  sheets.push({
    name: 'Rates',
    columns: METRIC_COLS,
    // `empty` payloads carry no rate fields at all — narrowed by presence.
    rows: !('completionRate' in rates)
      ? []
      : [
          { metric: 'Appointments scheduled', value: rates.totalAppointments },
          {
            metric: 'Still open (no outcome yet)',
            value: rates.openAppointments,
          },
          { metric: 'Completion rate (%)', value: pct(rates.completionRate) },
          {
            metric: 'Cancellation rate (%)',
            value: pct(rates.cancellationRate),
          },
          {
            metric: 'Cancelled by patient',
            value: rates.cancellationByPatient,
          },
          { metric: 'Cancelled by clinic', value: rates.cancellationByClinic },
          {
            metric: 'Cancelled, origin unknown',
            value: rates.cancellationUnattributed,
          },
          { metric: 'No-show rate (%)', value: pct(rates.noShowRate) },
        ],
  });

  const repeatLabel = (visits: number) =>
    visits >= 3
      ? 'Patients with 3+ visits'
      : `Patients with ${visits} visit${visits === 1 ? '' : 's'}`;
  sheets.push({
    name: 'Retention',
    columns: METRIC_COLS,
    rows: !('retentionRate' in retention)
      ? []
      : [
          { metric: 'Retention rate (%)', value: pct(retention.retentionRate) },
          { metric: 'Retained patients', value: retention.retainedPatients },
          {
            metric: 'Prior-period patients',
            value: retention.priorPeriodPatients,
          },
          ...retention.repeatDistribution.map((b) => ({
            metric: repeatLabel(b.visits),
            value: b.patients,
          })),
        ],
  });

  sheets.push({
    name: 'Services',
    columns: cols(
      ['name', 'Service'],
      ['appointments', 'Appointments'],
      ['revenue', `Booked value (${cur})`],
    ),
    rows: services.map((r) => ({
      name: r.name,
      appointments: r.appointments,
      revenue: r.revenue,
    })),
  });
  sheets.push({
    name: 'Branches',
    columns: cols(
      ['name', 'Branch'],
      ['appointments', 'Appointments'],
      ['sales', `Sales (${salesCur})`],
      ['consultations', 'Paid consultations'],
    ),
    rows: branches.map((r) => ({
      name: r.name,
      appointments: r.appointments,
      sales: r.sales,
      consultations: r.consultations,
    })),
  });
  sheets.push({
    name: 'Channels',
    columns: cols(
      ['source', 'Channel'],
      ['appointments', 'Appointments'],
      ['completionRate', 'Completion rate (%)'],
      ['sales', `Sales (${salesCur})`],
      ['consultations', 'Paid consultations'],
    ),
    rows: channels.map((r) => ({
      source: r.source,
      appointments: r.appointments,
      completionRate: pct(r.completionRate),
      sales: r.sales,
      consultations: r.consultations,
    })),
  });

  sheets.push({
    name: 'Staff by Role',
    columns: cols(['role', 'Role'], ['members', 'Members']),
    rows: [
      { role: 'Total staff', members: staff.staff.total },
      ...staff.staff.byRole.map((r) => ({
        role: r.name ?? 'No role assigned',
        members: r.members,
      })),
    ],
  });
  sheets.push({
    name: 'Staff Performance',
    columns: cols(
      ['name', 'Staff'],
      ['appointments', 'Appointments'],
      ['completed', 'Completed'],
      ['cancelled', 'Cancelled'],
      ['noShow', 'No-shows'],
      ['noShowRate', 'No-show rate (%)'],
      ['clients', 'Clients'],
      ['revenue', `Collected revenue (net of refunds) (${cur})`],
      ['avgRating', 'Avg rating'],
      ['activities', 'Activities'],
    ),
    rows: staff.data.map((r) => ({
      name: r.name ?? '',
      appointments: r.appointments,
      completed: r.completedAppointments,
      cancelled: r.cancelledAppointments,
      noShow: r.noShowAppointments,
      noShowRate: pct(r.noShowRate),
      clients: r.clients,
      revenue: r.revenue,
      avgRating: r.avgRating ?? '',
      activities: r.activities ?? '',
    })),
  });

  const c = customers;
  const metricRow = (
    metric: string,
    current: number | string | null,
    previous: number | string | null,
  ) => ({ metric, current: current ?? '', previous: previous ?? '' });
  sheets.push({
    name: 'Customers',
    columns: cols(
      ['metric', 'Metric'],
      ['current', `${c.range.from} to ${c.range.to}`],
      ['previous', `${c.previousRange.from} to ${c.previousRange.to}`],
    ),
    rows: [
      metricRow('Total customers (now)', c.totalCustomers, null),
      metricRow(
        'New customers',
        c.current.newCustomers,
        c.previous.newCustomers,
      ),
      metricRow(
        'Active customers',
        c.current.activeCustomers,
        c.previous.activeCustomers,
      ),
      metricRow(
        'Engaged customers',
        c.current.engagedCustomers,
        c.previous.engagedCustomers,
      ),
      metricRow(
        'New customers who booked',
        c.current.newCustomersBooked,
        c.previous.newCustomersBooked,
      ),
      metricRow('Booking rate (%)', pct(c.rates.bookingRate), null),
      metricRow(
        'New-customer booking rate (%)',
        pct(c.rates.newCustomerBookingRate),
        null,
      ),
    ],
  });
  sheets.push({
    name: 'Customer Tags',
    columns: cols(['tag', 'Tag'], ['customers', 'Customers']),
    rows: c.tags
      ? [
          ...c.tags.data.map((t) => ({ tag: t.name, customers: t.customers })),
          { tag: 'No tag', customers: c.tags.untagged },
        ]
      : [],
  });

  return sheets;
}
