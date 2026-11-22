import {
  queryAccountBalances,
  queryCashFlowByAccount,
  queryCashFlowByCategory,
  queryNetCashFlow,
  type CashFlowByAccountRow,
  type CashFlowByCategoryRow,
} from '../treasury/treasury-balances.sql';
import {
  queryExpensesByCategory,
  queryOperatingExpenses,
} from '../expenses/expense-totals.sql';
import { queryDoctorCompensation } from '../staff/compensation/compensation-totals.sql';
import { PERMISSION } from '../../rbac/rbac.constants';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents, toCents } from '../../common/utils/money.util';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ConsultationSalesService } from '../consultation-sales/consultation-sales.service';
import {
  queryOtherCurrencySales,
  type SalesFigureRow,
  type SalesFigures,
  type SalesScope,
} from '../consultation-sales/sales-figures.sql';
import {
  listClosedPeriods,
  readClosedSnapshots,
} from '../finance-periods/closed-snapshot';
import { isSupportedFinanceCurrency } from '../finance-periods/finance-currency';
import { readFinanceSettings } from '../finance-periods/finance-settings';
import {
  receivableBuckets,
  receivablesAsOf,
  type Receivables,
} from '../payments/invoice-queries';
import {
  queryCollectedRevenueGrouped,
  queryCollectedRevenueTotals,
  queryOtherCurrencyCollected,
  type CollectedRevenueArgs,
  type CollectedRevenueTotals,
} from '../payments/collected-revenue.sql';
import { AdvancedAnalyticsService } from './advanced-analytics.service';
import {
  asMonthSnapshot,
  mergeSnapshotBreakdowns,
  mergeSnapshotMetrics,
  periodBounds,
  SNAPSHOT_SCHEMA,
  wholeMonthsOfWindow,
  type MonthSnapshot,
  type SnapshotBreakdownBody,
  type SnapshotBreakdownKey,
} from './closed-month-snapshot';
import { AnalyticsAggregationService, tzSql } from './analytics-aggregation.service';
import { CACHE_NS, AnalyticsCacheService } from './analytics-cache.service';
import {
  dayRangeInZone,
  inclusiveDayCount,
} from './analytics.constants';
import type {
  FinanceBreakdownDimension,
  FinanceGranularity,
  QueryFinanceBreakdownDto,
  QueryFinanceReceivablesDto,
  QueryFinanceSummaryDto,
} from './dto/financial-analytics-query.dto';

/** The figures the summary reports; `null` = not available yet (its slice has not shipped). */
export interface FinanceMetrics {
  grossSales: number;
  discounts: number;
  netSales: number;
  /** Net of manual (non-visit) invoice sales, voids included — already inside `netSales`. */
  nonVisitSales: number;
  grossCollections: number;
  refunds: CollectedRevenueTotals['refunds'];
  collectedRevenue: number;
  outstandingReceivables: number | null;
  operatingExpenses: number | null;
  doctorCompensation: number | null;
  operatingProfit: number | null;
  netCashFlow: number | null;
}

export type FinanceDeltaPct = Partial<
  Record<
    | 'grossSales'
    | 'discounts'
    | 'netSales'
    | 'grossCollections'
    | 'refundsTotal'
    | 'collectedRevenue'
    | 'operatingExpenses'
    | 'doctorCompensation'
    | 'operatingProfit',
    number | null
  >
>;

export interface FinanceSummary {
  currency: string;
  /** False when the clinic's currency is not one of the supported 2-decimal currencies. */
  currencySupported: boolean;
  timezone: string;
  window: { from: string; to: string };
  scope: { branchId: string | 'ALL' | 'MINE' };
  computedAt: string;
  /** Months served from a stored snapshot (slice 7). */
  closedMonths: string[];
  /** A capability whose go-live is after the whole window: its figures are "not tracked", never 0. */
  notTracked: { treasury: boolean; compensation: boolean };
  /** Metric keys not computed yet because their slice has not shipped (value is null). */
  pending: Array<keyof FinanceMetrics>;
  /** Collections left out of every figure because they are in another currency — disclosed, never converted. */
  otherCurrency: { count: number; amount: number };
  /** Visit sales left out for the same reason. */
  otherCurrencySales: { count: number; amount: number };
  metrics: FinanceMetrics;
  previous: FinanceMetrics;
  deltaPct: FinanceDeltaPct;
  /**
   * What THIS caller may not see (OD-13): `perDoctorCompensation` unless they hold
   * `compensation.read`. The scope totals (`doctorCompensation`, `operatingProfit`)
   * are always returned.
   */
  restricted: FinanceRestriction[];
}

export type FinanceRestriction = 'perDoctorCompensation';

/** One step of the profit waterfall (contracts/api.md §2). Amounts are in the clinic currency. */
export interface FinanceProfitStep {
  key:
    | 'netSales'
    | 'salesRefunds'
    | 'operatingExpenses'
    | 'doctorCompensation'
    | 'operatingProfit';
  /** `null` = not tracked in this window (compensation before its go-live; the profit waits with it). */
  amount: number | null;
  /** `operatingExpenses` only. */
  byCategory?: Array<{
    categoryId: string;
    key: string;
    name: string | null;
    amount: number;
  }>;
}

export interface FinanceProfit {
  currency: string;
  timezone: string;
  window: { from: string; to: string };
  scope: { branchId: string | 'ALL' | 'MINE' };
  computedAt: string;
  notTracked: { compensation: boolean };
  steps: FinanceProfitStep[];
  restricted: FinanceRestriction[];
}

export interface FinanceCashFlow {
  currency: string;
  timezone: string;
  window: { from: string; to: string };
  scope: { branchId: string | 'ALL' | 'MINE' };
  computedAt: string;
  /** False before treasury go-live: cash flow is "not tracked", never zero. */
  tracked: boolean;
  /** Own-account moves (transfers, payout bank-in) are listed with `excludedFromNet`, never in `netCashFlow`. */
  byCategory: CashFlowByCategoryRow[];
  byAccount: CashFlowByAccountRow[];
  netCashFlow: number | null;
  restricted: FinanceRestriction[];
}

/** The per-doctor compensation figure needs `compensation.read` (OD-13). */
const canSeePerDoctor = (user: AuthenticatedUser): boolean =>
  user.permissions.includes(PERMISSION.COMPENSATION_READ);

const restrictionsFor = (user: AuthenticatedUser): FinanceRestriction[] =>
  canSeePerDoctor(user) ? [] : ['perDoctorCompensation'];

export interface FinanceBreakdownRow extends SalesFigureRow {
  /** NULL on `service` / `channel` rows: a payment has neither. */
  grossCollections: number | null;
  refunds: number | null;
  collectedRevenue: number | null;
  /**
   * Doctor compensation attributed to this row: per branch on `branch`, per doctor on
   * `doctor` (omitted — NULL — without `compensation.read`, OD-13). NULL on the other dimensions.
   */
  doctorCompensation: number | null;
}

export interface FinanceBreakdown {
  currency: string;
  timezone: string;
  window: { from: string; to: string };
  scope: { branchId: string | 'ALL' | 'MINE' };
  computedAt: string;
  dimension: FinanceBreakdownDimension;
  granularity: FinanceGranularity | null;
  /** Rows with an attribute. Σ rows + `unattributed` = `total`, exactly. */
  rows: FinanceBreakdownRow[];
  /** The bucket with no branch / doctor / service / channel; zeros for a branch-restricted caller on `branch`. */
  unattributed: FinanceBreakdownRow;
  total: Omit<FinanceBreakdownRow, 'key' | 'label'>;
  /** See {@link FinanceSummary.restricted}. */
  restricted: FinanceRestriction[];
}

interface FinanceScope {
  /** NULL = every branch incl. unattributed (a clinic-wide caller); an array = only those. */
  branchIds: string[] | null;
  /** Cache/response key: a branch id, `ALL` (clinic-wide) or `MINE` (all of a restricted caller's branches). */
  key: string;
}

/** Every key of the summary's `metrics` (the registry test keeps this in step with it). */
export const FINANCE_METRIC_KEYS: ReadonlyArray<keyof FinanceMetrics> = [
  'grossSales',
  'discounts',
  'netSales',
  'nonVisitSales',
  'grossCollections',
  'refunds',
  'collectedRevenue',
  'outstandingReceivables',
  'operatingExpenses',
  'doctorCompensation',
  'operatingProfit',
  'netCashFlow',
];

/** Not tracked before the compensation go-live: the profit needs the cost, so it waits with it (never shown with a cost missing). */
const NEEDS_COMPENSATION: ReadonlyArray<keyof FinanceMetrics> = [
  'doctorCompensation',
  'operatingProfit',
];

const pct = (current: number, previous: number): number | null =>
  previous === 0
    ? null
    : Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;

const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000)
    .toISOString()
    .slice(0, 10);

/**
 * The Financial tab's figures (spec 018, contracts/api.md §2, task T030).
 *
 * COMPOSITION ONLY — it never re-derives a figure (constitution LXXVI): sales
 * come from `ConsultationSalesService.salesTotals/salesBreakdown`, collections
 * and refunds from `payments/collected-revenue.sql`. Every statement is
 * tenant-scoped (the tenant comes from the request context, never the query) and
 * branch-scoped by the FINANCE rule: a branch-restricted caller is forced onto
 * their own branches and an explicit foreign `branchId` is a 403.
 *
 * Statement budget (cold, summary): sales × 2 periods, collections × 2 periods,

 * other-currency × 2, finance settings, receivables × 2 periods, net cash flow × 2
 * periods = 11, plus the cached currency/timezone.
 * A warm call is 0 (scope-keyed 60 s cache, busted on finance writes).
 */
@Injectable()
export class FinancialAnalyticsService {
  constructor(
    private readonly advanced: AdvancedAnalyticsService,
    private readonly sales: ConsultationSalesService,
    private readonly aggregation: AnalyticsAggregationService,
    private readonly branchScope: BranchScopeService,
    private readonly cache: AnalyticsCacheService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Which branches this caller's figures cover. A branch id from the client is
   * never trusted: a restricted caller is held to their `branch_users`
   * membership (explicit foreign branch → 403 `BRANCH_OUT_OF_SCOPE`), and a
   * clinic-wide caller's requested branch must exist in THEIR tenant.
   */
  async resolveScope(
    tenantId: string,
    user: AuthenticatedUser,
    requestedBranchId?: string,
  ): Promise<FinanceScope> {
    const scope = await this.branchScope.resolve(tenantId, user);
    if (scope.branchIds !== null) {
      if (scope.branchIds.length === 0) {
        throw new AppError(ErrorCode.PERMISSION_DENIED, {
          message: 'No branch is assigned to this account',
        });
      }
      if (requestedBranchId) {
        this.branchScope.assertBranchAllowed(scope, requestedBranchId);
        return { branchIds: [requestedBranchId], key: requestedBranchId };
      }
      return { branchIds: scope.branchIds, key: 'MINE' };
    }
    if (requestedBranchId) {
      await this.aggregation.assertBranch(tenantId, requestedBranchId);
      return { branchIds: [requestedBranchId], key: requestedBranchId };
    }
    return { branchIds: null, key: 'ALL' };
  }

  async summary(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryFinanceSummaryDto,
  ): Promise<FinanceSummary> {
    const { from, to } = this.advanced.validateRange(dto);
    const scope = await this.resolveScope(tenantId, user, dto.branchId);

    const cached = await this.cache.wrap(
      tenantId,
      CACHE_NS.FINANCE,
      `summary:${from}:${to}:${scope.key}`,
      async () => {
        const { currency, timezone: tz } =
          await this.advanced.reportingCurrency(tenantId);
        const days = inclusiveDayCount(from, to);
        const prevFrom = addDays(from, -days);
        const prevTo = addDays(from, -1);
        const win = this.window(from, to, tz);

        const [settings, closed] = await Promise.all([
          readFinanceSettings(this.dataSource.manager, tenantId),
          this.closedWindow(tenantId, scope, from, to, currency, tz),
        ]);
        // A window made of whole closed months answers from their snapshots (the
        // previous window stays live: it is a comparison, not a served month).
        const [current, prior] = await Promise.all([
          closed.months
            ? Promise.resolve(mergeSnapshotMetrics(closed.months))
            : this.liveFigures(tenantId, currency, tz, scope, from, to, settings),
          this.liveFigures(tenantId, currency, tz, scope, prevFrom, prevTo, settings, this.dataSource, false),
        ]);
        const metrics = current.metrics;
        const previous = prior.metrics;
        const otherCollections = current.otherCurrency;
        const otherSales = current.otherCurrencySales;
        const notTracked = (startedAt: Date | null) =>
          startedAt === null || win.end.getTime() < startedAt.getTime();

        return {
          currency,
          currencySupported: isSupportedFinanceCurrency(currency),
          timezone: tz,
          window: { from, to },
          scope: { branchId: scope.key as FinanceSummary['scope']['branchId'] },
          computedAt: new Date().toISOString(),
          closedMonths: closed.served,
          notTracked: {
            treasury: notTracked(settings.treasuryTrackingStartedAt),
            compensation: notTracked(settings.compensationTrackingStartedAt),
          },
          pending: [
            ...(notTracked(settings.compensationTrackingStartedAt)
              ? NEEDS_COMPENSATION
              : []),
            ...(notTracked(settings.treasuryTrackingStartedAt)
              ? (['netCashFlow'] as Array<keyof FinanceMetrics>)
              : []),
          ],
          otherCurrency: otherCollections,
          otherCurrencySales: otherSales,
          metrics,
          previous,
          deltaPct: {
            grossSales: pct(metrics.grossSales, previous.grossSales),
            discounts: pct(metrics.discounts, previous.discounts),
            netSales: pct(metrics.netSales, previous.netSales),
            grossCollections: pct(
              metrics.grossCollections,
              previous.grossCollections,
            ),
            refundsTotal: pct(metrics.refunds.total, previous.refunds.total),
            collectedRevenue: pct(
              metrics.collectedRevenue,
              previous.collectedRevenue,
            ),
            operatingExpenses: pct(
              metrics.operatingExpenses ?? 0,
              previous.operatingExpenses ?? 0,
            ),
            doctorCompensation:
              metrics.doctorCompensation === null || previous.doctorCompensation === null
                ? null
                : pct(metrics.doctorCompensation, previous.doctorCompensation),
            operatingProfit:
              metrics.operatingProfit === null || previous.operatingProfit === null
                ? null
                : pct(metrics.operatingProfit, previous.operatingProfit),
          },
        };
      },
    );
    // The cached body is the same for every caller of the scope; only the
    // restriction list depends on the caller's permissions.
    return { ...cached, restricted: restrictionsFor(user) };
  }

  /**
   * Receivables as of a clinic-local day, aged by issue date: the SAME
   * `receivablesAsOf` the Invoices tab calls (spec 018, T043). Branch-scoped
   * like every finance figure.
   */
  async receivables(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryFinanceReceivablesDto,
  ): Promise<Receivables> {
    const scope = await this.resolveScope(tenantId, user, dto.branchId);
    return this.cache.wrap(
      tenantId,
      CACHE_NS.FINANCE,
      `receivables:${dto.asOf ?? 'now'}:${scope.key}`,
      async () => {
        const { currency, timezone: tz } =
          await this.advanced.reportingCurrency(tenantId);
        const asOf = dto.asOf ? dayRangeInZone(dto.asOf, tz).end : null;
        return receivablesAsOf(
          this.dataSource,
          this.receivablesArgs(tenantId, currency, tz, scope, asOf),
        );
      },
    );
  }

  async breakdown(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryFinanceBreakdownDto,
  ): Promise<FinanceBreakdown> {
    const { from, to } = this.advanced.validateRange(dto);
    const scope = await this.resolveScope(tenantId, user, dto.branchId);
    const dimension = dto.dimension ?? 'branch';
    const granularity = dimension === 'period' ? (dto.granularity ?? 'day') : null;

    // The per-doctor compensation column depends on the caller's permission, so it is part of the key.
    const perDoctor = canSeePerDoctor(user);
    const cached = await this.cache.wrap(
      tenantId,
      CACHE_NS.FINANCE,
      `breakdown:${dimension}:${granularity ?? '-'}:${from}:${to}:${scope.key}:${perDoctor ? 'pd' : 'np'}`,
      async () => {
        const { currency, timezone: tz } =
          await this.advanced.reportingCurrency(tenantId);
        const served = await this.closedWindow(
          tenantId,
          scope,
          from,
          to,
          currency,
          tz,
        );
        const snapKey = this.snapshotKey(dimension, granularity);
        const body: SnapshotBreakdownBody =
          served.months && snapKey
            ? mergeSnapshotBreakdowns(
                served.months.map((x) => x.breakdowns[snapKey]),
                dimension === 'doctor' && !perDoctor,
              )
            : await this.breakdownBody(
                tenantId,
                scope,
                dimension,
                granularity,
                from,
                to,
                currency,
                tz,
                perDoctor,
              );
        const { rows, unattributed, total } = body;

        return {
          currency,
          timezone: tz,
          window: { from, to },
          scope: { branchId: scope.key as FinanceBreakdown['scope']['branchId'] },
          computedAt: new Date().toISOString(),
          dimension,
          granularity,
          rows,
          unattributed,
          total,
        };
      },
    );
    return { ...cached, restricted: restrictionsFor(user) };
  }

  /**
   * The profit waterfall: Net Sales − SALES refunds − Operating Expenses − Doctor
   * Compensation (OD-12). Composition of the same authorities the summary tile
   * reads (sales, collected-revenue, expense and compensation SQL) with the same
   * integer-cent arithmetic, so `operatingProfit` equals the summary's. Statement
   * budget (cold): finance settings + sales + collections + expenses by category +
   * compensation = 5. Live even for closed months: a closed month never changes.
   */
  async profit(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryFinanceSummaryDto,
  ): Promise<FinanceProfit> {
    const { from, to } = this.advanced.validateRange(dto);
    const scope = await this.resolveScope(tenantId, user, dto.branchId);
    const cached = await this.cache.wrap(
      tenantId,
      CACHE_NS.FINANCE,
      `profit:${from}:${to}:${scope.key}`,
      async () => {
        const { currency, timezone: tz } =
          await this.advanced.reportingCurrency(tenantId);
        const win = this.window(from, to, tz);
        const args = { tenantId, currency, from, to, branchIds: scope.branchIds };
        const [settings, sales, collected, categories, compensation] =
          await Promise.all([
            readFinanceSettings(this.dataSource.manager, tenantId),
            this.sales.salesTotals({
              tenantId,
              currency,
              window: win,
              branchIds: scope.branchIds,
            }),
            queryCollectedRevenueTotals(this.dataSource, {
              tenantId,
              currency,
              window: win,
              branchIds: scope.branchIds,
            }),
            queryExpensesByCategory(this.dataSource, args),
            queryDoctorCompensation(this.dataSource, args),
          ]);
        const compensationTracked =
          settings.compensationTrackingStartedAt !== null &&
          win.end.getTime() >= settings.compensationTrackingStartedAt.getTime();
        const expensesCents = categories.reduce(
          (a, c) => a + toCents(c.total),
          0,
        );
        const costCents = compensationTracked ? compensation.totalCents : null;
        const steps: FinanceProfitStep[] = [
          { key: 'netSales', amount: sales.netSales },
          { key: 'salesRefunds', amount: collected.refunds.sales },
          {
            key: 'operatingExpenses',
            amount: fromCents(expensesCents),
            byCategory: categories.map((c) => ({
              categoryId: c.categoryId,
              key: c.key,
              name: c.name,
              amount: c.total,
            })),
          },
          {
            key: 'doctorCompensation',
            amount: costCents === null ? null : fromCents(costCents),
          },
          {
            key: 'operatingProfit',
            amount:
              costCents === null
                ? null
                : fromCents(
                    toCents(sales.netSales) -
                      toCents(collected.refunds.sales) -
                      expensesCents -
                      costCents,
                  ),
          },
        ];
        return {
          currency,
          timezone: tz,
          window: { from, to },
          scope: { branchId: scope.key as FinanceProfit['scope']['branchId'] },
          computedAt: new Date().toISOString(),
          notTracked: { compensation: !compensationTracked },
          steps,
        };
      },
    );
    return { ...cached, restricted: restrictionsFor(user) };
  }

  /**
   * Cash flow by category and by account. Net cash flow follows the SAME rule as
   * `queryNetCashFlow` (transfers and payout bank-in excluded), so it equals the
   * summary tile. Statement budget (cold): finance settings + by-category +
   * by-account = 3.
   */
  async cashFlow(
    tenantId: string,
    user: AuthenticatedUser,
    dto: QueryFinanceSummaryDto,
  ): Promise<FinanceCashFlow> {
    const { from, to } = this.advanced.validateRange(dto);
    const scope = await this.resolveScope(tenantId, user, dto.branchId);
    const cached = await this.cache.wrap(
      tenantId,
      CACHE_NS.FINANCE,
      `cashflow:${from}:${to}:${scope.key}`,
      async () => {
        const { currency, timezone: tz } =
          await this.advanced.reportingCurrency(tenantId);
        const win = this.window(from, to, tz);
        const settings = await readFinanceSettings(
          this.dataSource.manager,
          tenantId,
        );
        const tracked =
          settings.treasuryTrackingStartedAt !== null &&
          win.end.getTime() >= settings.treasuryTrackingStartedAt.getTime();
        const args = { tenantId, currency, from, to, branchIds: scope.branchIds };
        const [byCategory, byAccount] = tracked
          ? await Promise.all([
              queryCashFlowByCategory(this.dataSource, args),
              queryCashFlowByAccount(this.dataSource, args),
            ])
          : [[], []];
        const netCents = byCategory
          .filter((r) => !r.excludedFromNet)
          .reduce((a, r) => a + toCents(r.in) - toCents(r.out), 0);
        return {
          currency,
          timezone: tz,
          window: { from, to },
          scope: { branchId: scope.key as FinanceCashFlow['scope']['branchId'] },
          computedAt: new Date().toISOString(),
          tracked,
          byCategory,
          byAccount,
          netCashFlow: tracked ? fromCents(netCents) : null,
        };
      },
    );
    return { ...cached, restricted: restrictionsFor(user) };
  }

  // ───────────────────────────── helpers ───────────────────────────────── //

  /** The snapshot key of a breakdown, or null when the snapshot has no such grain (week / month buckets). */
  private snapshotKey(
    dimension: FinanceBreakdownDimension,
    granularity: FinanceGranularity | null,
  ): SnapshotBreakdownKey | null {
    if (dimension === 'period') return granularity === 'day' ? 'period' : null;
    return dimension;
  }

  /**
   * The summary figures of ONE window, live. Statement budget: sales, collections,
   * other-currency × 2, receivables, net cash flow, expenses and compensation = 8.
   * `compensationDb` lets the month close read the compensation ledger through its
   * own transaction (the period terms it just posted are not committed yet).
   */
  private async liveFigures(
    tenantId: string,
    currency: string,
    tz: string,
    scope: FinanceScope,
    from: string,
    to: string,
    settings: Awaited<ReturnType<typeof readFinanceSettings>>,
    compensationDb: { query(sql: string, params?: unknown[]): Promise<any> } = this
      .dataSource,
    /** Count the other-currency money left out (the window being reported, not the comparison one). */
    discloseOtherCurrency = true,
  ): Promise<Pick<MonthSnapshot['summary'], 'metrics' | 'otherCurrency' | 'otherCurrencySales'>> {
    const win = this.window(from, to, tz);
    const salesScope: SalesScope = {
      tenantId,
      currency,
      window: win,
      branchIds: scope.branchIds,
    };
    const money: CollectedRevenueArgs = {
      tenantId,
      currency,
      window: win,
      branchIds: scope.branchIds,
    };
    const [
      sales,
      collected,
      otherCollections,
      otherSales,
      receivables,
      cashFlow,
      expenses,
      compensation,
    ] = await Promise.all([
      this.sales.salesTotals(salesScope),
      queryCollectedRevenueTotals(this.dataSource, money),
      discloseOtherCurrency
        ? queryOtherCurrencyCollected(this.dataSource, money)
        : Promise.resolve({ count: 0, amount: 0 }),
      discloseOtherCurrency
        ? queryOtherCurrencySales(this.dataSource, salesScope)
        : Promise.resolve({ count: 0, amount: 0 }),
      receivableBuckets(
        this.dataSource,
        this.receivablesArgs(tenantId, currency, tz, scope, win.end),
      ),
      queryNetCashFlow(this.dataSource, {
        tenantId,
        currency,
        branchIds: scope.branchIds,
        from,
        to,
      }),
      // Operating expenses (slice 4): the ExpenseQueryService authority, by clinic-local incurred date.
      queryOperatingExpenses(this.dataSource, {
        tenantId,
        currency,
        from,
        to,
        branchIds: scope.branchIds,
      }),
      // Doctor compensation (slice 6): the compensation ledger authority. A branch-restricted
      // caller's figure covers only entries attributed to their branches (OD-13).
      queryDoctorCompensation(compensationDb, {
        tenantId,
        currency,
        from,
        to,
        branchIds: scope.branchIds,
      }),
    ]);

    // Net cash flow exists only from treasury go-live (Q4): before it the tile says "not tracked".
    const treasuryTracked =
      settings.treasuryTrackingStartedAt !== null &&
      win.end.getTime() >= settings.treasuryTrackingStartedAt.getTime();
    const compensationTracked =
      settings.compensationTrackingStartedAt !== null &&
      win.end.getTime() >= settings.compensationTrackingStartedAt.getTime();
    return {
      metrics: this.metrics(
        sales,
        collected,
        receivables.total,
        treasuryTracked ? cashFlow.net : null,
        expenses.total,
        compensationTracked ? compensation.totalCents : null,
      ),
      otherCurrency: otherCollections,
      otherCurrencySales: otherSales,
    };
  }

  /**
   * The snapshots that answer a window, when the window is made of whole CLOSED
   * months and the caller is clinic-wide; otherwise `months` is null (answer live).
   * `served` lists the months actually served from a snapshot.
   */
  private async closedWindow(
    tenantId: string,
    scope: FinanceScope,
    from: string,
    to: string,
    currency: string,
    tz: string,
  ): Promise<{ months: MonthSnapshot[] | null; served: string[] }> {
    const none = { months: null, served: [] as string[] };
    const whole = wholeMonthsOfWindow(from, to);
    if (!whole || scope.branchIds !== null) return none;
    const closed = await listClosedPeriods(
      this.dataSource,
      tenantId,
      whole[0],
      whole[whole.length - 1],
    );
    if (closed.length !== whole.length) return none;
    const rows = await readClosedSnapshots(this.dataSource, tenantId, closed);
    const months = rows.map((r) => asMonthSnapshot(r.snapshot, r.period));
    if (
      months.length !== whole.length ||
      months.some((m) => m === null || m.currency !== currency || m.timezone !== tz)
    ) {
      return none;
    }
    return { months: months as MonthSnapshot[], served: closed };
  }

  /**
   * The month-close snapshot of one finished month (spec 018, R12, T111): clinic-wide,
   * built from the SAME authorities the live tab uses. Called by the month-close
   * orchestrator inside the exclusive period lock; `db` is its transaction, through
   * which the compensation ledger (the period terms it just posted) is read.
   */
  async buildMonthSnapshot(
    tenantId: string,
    period: string,
    db: { query(sql: string, params?: unknown[]): Promise<any> },
  ): Promise<MonthSnapshot> {
    const { from, to } = periodBounds(period);
    const { currency, timezone: tz } =
      await this.advanced.reportingCurrency(tenantId);
    const settings = await readFinanceSettings(this.dataSource.manager, tenantId);
    const scope: FinanceScope = { branchIds: null, key: 'ALL' };
    const win = this.window(from, to, tz);

    const dims: Array<[SnapshotBreakdownKey, FinanceBreakdownDimension, FinanceGranularity | null]> = [
      ['branch', 'branch', null],
      ['doctor', 'doctor', null],
      ['service', 'service', null],
      ['channel', 'channel', null],
      ['period', 'period', 'day'],
    ];
    const [figures, receivables, accounts, ...bodies] = await Promise.all([
      this.liveFigures(tenantId, currency, tz, scope, from, to, settings, db),
      receivablesAsOf(
        this.dataSource,
        this.receivablesArgs(tenantId, currency, tz, scope, win.end),
      ),
      this.dataSource.query(
        `SELECT "id"::text AS id, "name", "kind", "currency" FROM "treasury_accounts"
          WHERE "tenantId" = $1 AND "currency" = $2 ORDER BY "kind", "name"`,
        [tenantId, currency],
      ) as Promise<Array<{ id: string; name: string; kind: string; currency: string }>>,
      ...dims.map(([, dimension, granularity]) =>
        this.breakdownBody(
          tenantId,
          scope,
          dimension,
          granularity,
          from,
          to,
          currency,
          tz,
          true,
          db,
        ),
      ),
    ]);
    const balances = await queryAccountBalances(
      this.dataSource,
      tenantId,
      accounts.map((a) => a.id),
      to,
    );
    const treasuryNotTracked =
      settings.treasuryTrackingStartedAt === null ||
      win.end.getTime() < settings.treasuryTrackingStartedAt.getTime();
    const compensationNotTracked =
      settings.compensationTrackingStartedAt === null ||
      win.end.getTime() < settings.compensationTrackingStartedAt.getTime();
    return {
      schema: SNAPSHOT_SCHEMA,
      period,
      currency,
      timezone: tz,
      from,
      to,
      builtAt: new Date().toISOString(),
      summary: {
        ...figures,
        notTracked: {
          treasury: treasuryNotTracked,
          compensation: compensationNotTracked,
        },
      },
      breakdowns: Object.fromEntries(
        dims.map(([key], i) => [key, bodies[i]]),
      ) as MonthSnapshot['breakdowns'],
      receivables,
      balances: accounts.map((a) => ({
        accountId: a.id,
        name: a.name,
        kind: a.kind,
        currency: a.currency,
        balance: balances.get(a.id) ?? 0,
      })),
    };
  }

  /**
   * One breakdown, computed live and clinic-scoped by `scope`: the rows with an
   * attribute, the unattributed bucket and the total. `perDoctor` keeps the
   * per-doctor compensation column (callers holding `compensation.read`).
   */
  private async breakdownBody(
    tenantId: string,
    scope: FinanceScope,
    dimension: FinanceBreakdownDimension,
    granularity: FinanceGranularity | null,
    from: string,
    to: string,
    currency: string,
    tz: string,
    perDoctor: boolean,
    compensationDb: { query(sql: string, params?: unknown[]): Promise<any> } = this
      .dataSource,
  ): Promise<SnapshotBreakdownBody> {
    const win = this.window(from, to, tz);
    const salesScope: SalesScope = {
      tenantId,
      currency,
      window: win,
      branchIds: scope.branchIds,
    };
    const money: CollectedRevenueArgs = {
      tenantId,
      currency,
      window: win,
      branchIds: scope.branchIds,
    };

    // A payment has a branch, a visit practitioner and a day — never a service or a channel.
    const keySql: Partial<Record<FinanceBreakdownDimension, string>> = {
      branch: 'e.branch_id',
      doctor: 'e.staff_id',
      period: `to_char(date_trunc('${granularity ?? 'day'}', e.event_at AT TIME ZONE ${tzSql(tz)}), 'YYYY-MM-DD')`,
    };

    const [salesRows, collectedRows, comp] = await Promise.all([
      this.sales.salesBreakdown(salesScope, dimension, {
        granularity: granularity ?? undefined,
        timezone: tz,
      }),
      keySql[dimension]
        ? queryCollectedRevenueGrouped(
            this.dataSource,
            money,
            keySql[dimension]!,
          )
        : Promise.resolve(null),
      queryDoctorCompensation(compensationDb, {
        tenantId,
        currency,
        from,
        to,
        branchIds: scope.branchIds,
        byStaff: dimension === 'doctor' && perDoctor,
      }),
    ]);

    const merged = new Map<string | null, FinanceBreakdownRow>();
    const blank = (key: string | null): FinanceBreakdownRow => ({
      key,
      label: null,
      grossSales: 0,
      discounts: 0,
      netSales: 0,
      count: 0,
      grossCollections: collectedRows ? 0 : null,
      refunds: collectedRows ? 0 : null,
      collectedRevenue: collectedRows ? 0 : null,
      // branch: the branch's compensation; doctor: the doctor's (only with compensation.read).
      doctorCompensation:
        dimension === 'branch' || (dimension === 'doctor' && perDoctor) ? 0 : null,
    });
    for (const r of salesRows) merged.set(r.key, { ...blank(r.key), ...r });
    for (const c of collectedRows ?? []) {
      const row = merged.get(c.key) ?? blank(c.key);
      row.grossCollections = c.grossCollections;
      row.refunds = c.refunds;
      row.collectedRevenue = c.collectedRevenue;
      merged.set(c.key, row);
    }

    // Compensation by branch / doctor: rows that only exist on the compensation side are added.
    const compRows: Array<{ key: string | null; cents: number }> | null =
      dimension === 'branch'
        ? comp.byBranch.map((r) => ({ key: r.branchId, cents: r.cents }))
        : dimension === 'doctor' && perDoctor
          ? (comp.byStaff ?? []).map((r) => ({ key: r.staffId, cents: r.cents }))
          : null;
    for (const c of compRows ?? []) {
      const row = merged.get(c.key) ?? blank(c.key);
      row.doctorCompensation = fromCents(c.cents);
      merged.set(c.key, row);
    }

    // Labels for keys that only appear on the money side (a branch with
    // collections but no sales yet): one extra statement, only when needed.
    const unlabeled = [...merged.values()].filter(
      (r) => r.key !== null && r.label === null,
    );
    if (unlabeled.length > 0 && (dimension === 'branch' || dimension === 'doctor')) {
      const names = await this.labels(
        tenantId,
        dimension,
        unlabeled.map((r) => r.key as string),
      );
      for (const r of unlabeled) r.label = names.get(r.key as string) ?? null;
    }

    const all = [...merged.values()];
    const unattributed = all.find((r) => r.key === null) ?? blank(null);
    const rows = all
      .filter((r) => r.key !== null)
      .sort((a, b) => b.netSales - a.netSales || (a.key! < b.key! ? -1 : 1));
    // Σ in integer cents, so rows + unattributed = total with no float drift.
    const sum = (pick: (r: FinanceBreakdownRow) => number | null) => {
      const parts = [...rows, unattributed].map(pick);
      return parts.some((p) => p === null)
        ? null
        : fromCents(parts.reduce<number>((a, p) => a + toCents(p as number), 0));
    };
    const total = {
      grossSales: sum((r) => r.grossSales) as number,
      discounts: sum((r) => r.discounts) as number,
      netSales: sum((r) => r.netSales) as number,
      count: [...rows, unattributed].reduce((a, r) => a + r.count, 0),
      grossCollections: sum((r) => r.grossCollections),
      refunds: sum((r) => r.refunds),
      collectedRevenue: sum((r) => r.collectedRevenue),
      // The scope total is ALWAYS returned (OD-13), even when the per-doctor column is hidden.
      doctorCompensation: fromCents(comp.totalCents),
    };


    return { rows, unattributed, total };
  }

  /** `[from 00:00, to 23:59:59.999]` instants in the clinic's reporting timezone. */
  private window(from: string, to: string, tz: string) {
    return {
      start: dayRangeInZone(from, tz).start,
      end: dayRangeInZone(to, tz).end,
    };
  }

  /** A window that has not ended yet is "now": the stored balances are read directly. */
  private receivablesArgs(
    tenantId: string,
    currency: string,
    timezone: string,
    scope: FinanceScope,
    end: Date | null,
  ) {
    return {
      tenantId,
      currency,
      timezone,
      branchIds: scope.branchIds,
      asOf: end && end.getTime() < Date.now() ? end : null,
    };
  }

  private metrics(
    sales: SalesFigures,
    collected: CollectedRevenueTotals,
    receivables: number,
    netCashFlow: number | null,
    operatingExpenses: number,
    /** Integer cents; NULL = compensation is not tracked in this window. */
    doctorCompensationCents: number | null,
  ): FinanceMetrics {
    return {
      grossSales: sales.grossSales,
      discounts: sales.discounts,
      netSales: sales.netSales,
      nonVisitSales: sales.nonVisitSales,
      grossCollections: collected.grossCollections,
      refunds: collected.refunds,
      collectedRevenue: collected.collectedRevenue,
      outstandingReceivables: receivables,
      operatingExpenses,
      doctorCompensation:
        doctorCompensationCents === null ? null : fromCents(doctorCompensationCents),
      // Net Sales − SALES refunds − Operating Expenses − Doctor Compensation (OD-12: collection
      // reversals and prepayment refunds are not sales refunds). Never shown with a cost missing.
      operatingProfit:
        doctorCompensationCents === null
          ? null
          : fromCents(
              toCents(sales.netSales) -
                toCents(collected.refunds.sales) -
                toCents(operatingExpenses) -
                doctorCompensationCents,
            ),
      netCashFlow,
    };
  }

  private async labels(
    tenantId: string,
    dimension: 'branch' | 'doctor',
    ids: string[],
  ): Promise<Map<string, string>> {
    const rows: Array<{ id: string; name: string | null }> =
      dimension === 'branch'
        ? await this.dataSource.query(
            `SELECT "id"::text AS id, "name" FROM "branches"
              WHERE "tenantId" = $1 AND "id" = ANY($2::uuid[])`,
            [tenantId, ids],
          )
        : await this.dataSource.query(
            `SELECT sp."id"::text AS id, COALESCE(NULLIF(sp."title", ''), u."full_name") AS name
               FROM "staff_profiles" sp
               LEFT JOIN "users" u ON u."id" = sp."user_id"
              WHERE sp."tenantId" = $1 AND sp."id" = ANY($2::uuid[])`,
            [tenantId, ids],
          );
    return new Map(rows.map((r) => [r.id, r.name ?? '']));
  }
}
