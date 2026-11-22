import { AppError, ErrorCode } from '../../common/errors';
import {
  FinancialAnalyticsService,
  type FinanceBreakdown,
  type FinanceBreakdownRow,
  type FinanceMetrics,
} from '../analytics/financial-analytics.service';
import {
  FINANCE_BREAKDOWN_DIMENSIONS,
  QueryFinanceBreakdownDto,
  QueryFinanceReceivablesDto,
  QueryFinanceSummaryDto,
  type FinanceBreakdownDimension,
} from '../analytics/dto/financial-analytics-query.dto';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { QueryExpensesDto } from '../expenses/dto/expenses.dto';
import { ExpenseQueryService } from '../expenses/expense-query.service';
import { CompensationLedgerService } from '../staff/compensation/compensation-ledger.service';
import { QueryTreasuryMovementsDto } from '../treasury/dto/treasury.dto';
import { TreasuryQueryService } from '../treasury/treasury-query.service';
import type { ExportSheet } from './advanced-report.workbook';
import type { ExportColumn } from './export-registry';
import type { FinanceExportKey } from './finance-export-registry';

/** Largest page the paged sources accept. */
const PAGE = 100;

const cols = (...pairs: [string, string][]): ExportColumn[] =>
  pairs.map(([key, header]) => ({ key, header }));

/** A `null` figure is "not tracked" / "not applicable": an empty cell, never a 0. */
const cell = (v: number | string | null | undefined): number | string =>
  v === null || v === undefined ? '' : v;

export interface FinanceExportDeps {
  finance: FinancialAnalyticsService;
  expenses: ExpenseQueryService;
  compensation: CompensationLedgerService;
  treasury: TreasuryQueryService;
}

export interface FinanceExportInput {
  tenantId: string;
  user: AuthenticatedUser;
  filters: Record<string, unknown>;
  /** Largest number of rows a paged export may hold; more is refused (narrow the range). */
  rowCap: number;
}

/**
 * Builds the sheets of one finance export from the SAME service methods the
 * screen calls, for the calling user (their branch scope and permissions apply
 * inside those methods). Nothing here computes a figure: headers name the
 * measure, values are copied through.
 */
export async function buildFinanceExportSheets(
  key: FinanceExportKey,
  deps: FinanceExportDeps,
  input: FinanceExportInput,
): Promise<ExportSheet[]> {
  switch (key) {
    case 'finance-summary':
      return financeSummarySheets(deps, input);
    case 'expense-register':
      return expenseRegisterSheets(deps, input);
    case 'compensation-statement':
      return compensationStatementSheets(deps, input);
    case 'treasury-movements':
      return treasuryMovementSheets(deps, input);
    case 'receivables-aging':
      return receivablesAgingSheets(deps, input);
  }
}

// ──────────────────────────────── finance-summary ─────────────────────────── //

const SUMMARY_COLS = cols(
  ['measure', 'Measure'],
  ['value', 'This period'],
  ['previous', 'Previous period'],
  ['change', 'Change %'],
);

function summaryRows(
  m: FinanceMetrics,
  p: FinanceMetrics,
  delta: Record<string, number | null | undefined>,
): Record<string, unknown>[] {
  const row = (
    measure: string,
    value: number | null,
    previous: number | null,
    change?: number | null,
  ) => ({
    measure,
    value: cell(value),
    previous: cell(previous),
    change: cell(change ?? null),
  });
  return [
    row('Gross sales', m.grossSales, p.grossSales, delta.grossSales),
    row('Discounts', m.discounts, p.discounts, delta.discounts),
    row('Net sales', m.netSales, p.netSales, delta.netSales),
    row('Non-visit sales (net, included in net sales)', m.nonVisitSales, p.nonVisitSales),
    row('Gross collections', m.grossCollections, p.grossCollections, delta.grossCollections),
    row('Refunds — total', m.refunds.total, p.refunds.total, delta.refundsTotal),
    row('Refunds — sales refunds', m.refunds.sales, p.refunds.sales),
    row('Refunds — collection reversals', m.refunds.collectionReversal, p.refunds.collectionReversal),
    row('Refunds — prepayment refunds', m.refunds.prepayment, p.refunds.prepayment),
    row('Collected revenue (net of refunds)', m.collectedRevenue, p.collectedRevenue, delta.collectedRevenue),
    row('Outstanding receivables', m.outstandingReceivables, p.outstandingReceivables),
    row('Operating expenses', m.operatingExpenses, p.operatingExpenses, delta.operatingExpenses),
    row('Doctor compensation', m.doctorCompensation, p.doctorCompensation, delta.doctorCompensation),
    row('Operating profit', m.operatingProfit, p.operatingProfit, delta.operatingProfit),
    row('Net cash flow', m.netCashFlow, p.netCashFlow),
  ];
}

const DIMENSION_SHEETS: Record<
  FinanceBreakdownDimension,
  { name: string; label: string }
> = {
  branch: { name: 'By branch', label: 'Branch' },
  doctor: { name: 'By doctor', label: 'Doctor' },
  service: { name: 'By service', label: 'Service' },
  channel: { name: 'By channel', label: 'Channel' },
  period: { name: 'By day', label: 'Day' },
};

function breakdownSheet(
  dimension: FinanceBreakdownDimension,
  b: FinanceBreakdown,
): ExportSheet {
  const { name, label } = DIMENSION_SHEETS[dimension];
  // OD-13: the per-doctor compensation column only exists for a holder of `compensation.read`.
  const withComp =
    (dimension === 'doctor' || dimension === 'branch') &&
    !(dimension === 'doctor' && b.restricted.includes('perDoctorCompensation'));
  const columns = cols(
    ['label', label],
    ['grossSales', 'Gross sales'],
    ['discounts', 'Discounts'],
    ['netSales', 'Net sales'],
    ['count', 'Sales count'],
    ['grossCollections', 'Gross collections'],
    ['refunds', 'Refunds'],
    ['collectedRevenue', 'Collected revenue (net of refunds)'],
  );
  if (withComp) columns.push({ key: 'doctorCompensation', header: 'Doctor compensation' });
  const toRow = (r: Pick<FinanceBreakdownRow, 'grossSales' | 'discounts' | 'netSales' | 'count' | 'grossCollections' | 'refunds' | 'collectedRevenue' | 'doctorCompensation'>, rowLabel: string) => ({
    label: rowLabel,
    grossSales: r.grossSales,
    discounts: r.discounts,
    netSales: r.netSales,
    count: r.count,
    grossCollections: cell(r.grossCollections),
    refunds: cell(r.refunds),
    collectedRevenue: cell(r.collectedRevenue),
    ...(withComp ? { doctorCompensation: cell(r.doctorCompensation) } : {}),
  });
  return {
    name,
    columns,
    rows: [
      ...b.rows.map((r) => toRow(r, r.label ?? r.key ?? '')),
      toRow(b.unattributed, 'Unattributed'),
      toRow(b.total, 'Total'),
    ],
  };
}

async function financeSummarySheets(
  { finance }: FinanceExportDeps,
  { tenantId, user, filters }: FinanceExportInput,
): Promise<ExportSheet[]> {
  const base = Object.assign(new QueryFinanceSummaryDto(), filters);
  const summary = await finance.summary(tenantId, user, base);
  const breakdowns = await Promise.all(
    FINANCE_BREAKDOWN_DIMENSIONS.map((dimension) =>
      finance.breakdown(
        tenantId,
        user,
        Object.assign(new QueryFinanceBreakdownDto(), filters, { dimension }),
      ),
    ),
  );
  const head = (label: string, value: string) => ({
    measure: label,
    value,
    previous: '',
    change: '',
  });
  return [
    {
      name: 'Summary',
      columns: SUMMARY_COLS,
      rows: [
        head('Currency', summary.currency),
        head('Period', `${summary.window.from} to ${summary.window.to}`),
        ...summaryRows(
          summary.metrics,
          summary.previous,
          summary.deltaPct as Record<string, number | null | undefined>,
        ),
        ...(summary.otherCurrency.count > 0
          ? [
              head(
                'Collections in another currency (excluded, not converted)',
                `${summary.otherCurrency.count} payments, ${summary.otherCurrency.amount}`,
              ),
            ]
          : []),
      ],
    },
    ...breakdowns.map((b, i) => breakdownSheet(FINANCE_BREAKDOWN_DIMENSIONS[i], b)),
  ];
}

// ──────────────────────────────── expense-register ────────────────────────── //

async function expenseRegisterSheets(
  { expenses }: FinanceExportDeps,
  { tenantId, user, filters, rowCap }: FinanceExportInput,
): Promise<ExportSheet[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 1; ; page++) {
    const res = await expenses.list(
      tenantId,
      user,
      Object.assign(new QueryExpensesDto(), filters, { page, limit: PAGE }),
    );
    for (const e of res.data) {
      out.push({
        incurredOn: e.incurredOn,
        category: e.categoryName ?? e.categoryKey,
        payee: e.payee,
        branch: e.branchName ?? '',
        kind: e.kind,
        status: e.status,
        source: e.source,
        amount: e.amount,
        scopeAmount: e.scopeAmount,
        paid: e.paid,
        paymentStatus: e.paymentStatus,
        dueOn: e.dueOn ?? '',
        currency: e.currency,
        hasReceipt: e.hasReceipt ? 'Yes' : 'No',
      });
    }
    assertWithinCap(out.length, res.total, rowCap);
    if (res.data.length === 0 || out.length >= res.total) break;
  }
  return [
    {
      name: 'Expenses',
      columns: cols(
        ['incurredOn', 'Incurred on'],
        ['category', 'Category'],
        ['payee', 'Payee'],
        ['branch', 'Branch'],
        ['kind', 'Kind'],
        ['status', 'Status'],
        ['source', 'Source'],
        ['amount', 'Expense amount'],
        ['scopeAmount', 'Expense amount in your branch scope'],
        ['paid', 'Amount paid'],
        ['paymentStatus', 'Payment status'],
        ['dueOn', 'Due on'],
        ['currency', 'Currency'],
        ['hasReceipt', 'Receipt attached'],
      ),
      rows: out,
    },
  ];
}

// ──────────────────────────── compensation-statement ──────────────────────── //

async function compensationStatementSheets(
  { compensation }: FinanceExportDeps,
  { tenantId, filters }: FinanceExportInput,
): Promise<ExportSheet[]> {
  const s = await compensation.statement(tenantId, String(filters.staffId), {
    from: filters.from as string | undefined,
    to: filters.to as string | undefined,
  });
  const line = (section: string, l: (typeof s.earned)[number]) => ({
    section,
    kind: l.kind,
    earnedOn: l.earnedOn,
    service: l.serviceName ?? '',
    amount: l.amount,
    reason: l.reason ?? '',
  });
  const sum = (measure: string, value: number | string) => ({ measure, value });
  return [
    {
      name: 'Statement',
      columns: cols(['measure', 'Measure'], ['value', 'Value']),
      rows: [
        sum('Doctor', s.staff.name ?? ''),
        sum('Period', `${s.from} to ${s.to}`),
        sum('Currency', s.currency),
        ...(s.tracked ? [] : [sum('Note', 'Compensation was not tracked in this period')]),
        sum('Opening balance', s.opening),
        sum('Earned', s.totals.earned),
        sum('Refund deductions', s.totals.deductions),
        sum('Adjustments', s.totals.adjustments),
        sum('Periodic amounts', s.totals.periodic),
        sum('Payouts', s.totals.payouts),
        sum('Closing balance', s.closing),
        ...(s.truncated ? [sum('Note', 'The period holds more lines than a statement returns')] : []),
      ],
    },
    {
      name: 'Lines',
      columns: cols(
        ['section', 'Section'],
        ['kind', 'Kind'],
        ['earnedOn', 'Date'],
        ['service', 'Service'],
        ['amount', 'Amount'],
        ['reason', 'Reason'],
      ),
      rows: [
        ...s.earned.map((l) => line('Earned', l)),
        ...s.deductions.map((l) => line('Refund deduction', l)),
        ...s.adjustments.map((l) => line('Adjustment', l)),
        ...s.periodic.map((l) => line('Periodic', l)),
      ],
    },
    {
      name: 'Payouts',
      columns: cols(['executedOn', 'Paid on'], ['amount', 'Amount'], ['isAdvance', 'Advance']),
      rows: s.payouts.map((p) => ({
        executedOn: p.executedOn,
        amount: p.amount,
        isAdvance: p.isAdvance ? 'Yes' : 'No',
      })),
    },
  ];
}

// ──────────────────────────────── treasury-movements ──────────────────────── //

async function treasuryMovementSheets(
  { treasury }: FinanceExportDeps,
  { tenantId, user, filters, rowCap }: FinanceExportInput,
): Promise<ExportSheet[]> {
  const { accountId, ...rest } = filters;
  const out: Record<string, unknown>[] = [];
  for (let page = 1; ; page++) {
    const res = await treasury.movements(
      tenantId,
      user,
      String(accountId),
      Object.assign(new QueryTreasuryMovementsDto(), rest, { page, limit: PAGE }),
    );
    for (const m of res.data) {
      out.push({
        businessDate: m.businessDate ?? '',
        direction: m.direction,
        amount: m.amount,
        currency: m.currency,
        category: m.category,
        paymentMethod: m.paymentMethod ?? '',
        sourceType: m.sourceType ?? '',
        reason: m.reason ?? '',
        matched: m.matched ? 'Yes' : 'No',
        statementRef: m.statementRef ?? '',
      });
    }
    assertWithinCap(out.length, res.total, rowCap);
    if (res.data.length === 0 || out.length >= res.total) break;
  }
  return [
    {
      name: 'Movements',
      columns: cols(
        ['businessDate', 'Business date'],
        ['direction', 'Direction'],
        ['amount', 'Movement amount'],
        ['currency', 'Currency'],
        ['category', 'Category'],
        ['paymentMethod', 'Payment method'],
        ['sourceType', 'Source'],
        ['reason', 'Reason'],
        ['matched', 'Matched to statement'],
        ['statementRef', 'Statement reference'],
      ),
      rows: out,
    },
  ];
}

// ──────────────────────────────── receivables-aging ───────────────────────── //

async function receivablesAgingSheets(
  { finance }: FinanceExportDeps,
  { tenantId, user, filters }: FinanceExportInput,
): Promise<ExportSheet[]> {
  const r = await finance.receivables(
    tenantId,
    user,
    Object.assign(new QueryFinanceReceivablesDto(), filters),
  );
  return [
    {
      name: 'Receivables aging',
      columns: cols(
        ['bucket', 'Age (days since issue)'],
        ['count', 'Invoices'],
        ['amount', 'Balance due'],
      ),
      rows: [
        ...r.buckets.map((b) => ({ bucket: b.bucket, count: b.count, amount: b.amount })),
        { bucket: 'Total receivables', count: r.count, amount: r.total },
        { bucket: 'Insurance-covered (not receivables)', count: r.insuranceCovered.count, amount: r.insuranceCovered.amount },
        { bucket: 'Completed visits not yet invoiced', count: r.uninvoicedCompleted.count, amount: r.uninvoicedCompleted.amount },
        ...(r.otherCurrency.count > 0
          ? [{ bucket: 'Another currency (excluded, not converted)', count: r.otherCurrency.count, amount: r.otherCurrency.amount }]
          : []),
      ],
    },
  ];
}

// ──────────────────────────────────── helpers ─────────────────────────────── //

/** A file over the cap is refused outright: a silently truncated register would be a wrong total. */
function assertWithinCap(fetched: number, total: number, cap: number): void {
  if (total > cap || fetched > cap) {
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message: `This export would hold ${total} rows (limit ${cap}). Narrow the date range or add a filter.`,
      publicContext: { field: 'filters', rows: total, limit: cap },
    });
  }
}
