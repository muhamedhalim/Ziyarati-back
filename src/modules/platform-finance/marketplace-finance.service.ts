import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';

import { Payment } from '../../entities/Payments/Payment';
import { Transaction } from '../../entities/Payments/Transaction';
import { Refund } from '../../entities/Payments/Refund';
import { AppError, ErrorCode } from '../../common/errors';
import { escapeSpreadsheetCell } from '../../common/import/spreadsheet-escape';
import {
  CLINIC_REVENUE_PURPOSES,
  PLATFORM_REVENUE_PURPOSES,
  round2,
} from '../payments/payments.constants';
import { QueryMarketplaceTransactionsDto } from './dto/query-marketplace-transactions.dto';
import {
  FINANCE_METRICS,
  MEASURE_SQL,
  paymentStatusesOf,
  type MetricDef,
} from './metrics.constants';
import {
  CAPTURED_PAYMENT_STATUSES,
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
} from '../payments/payment-status-sql';
import {
  EVENT_BRANCH_FILTER_SQL,
  clinicMoneyEventsSql,
  queryCollectedRevenueNet,
  queryCollectedRevenueTotals,
  queryPlatformCollectedByCurrency,
  type PlatformCollectedRow,
} from '../payments/collected-revenue.sql';
import { fromCents, toCents } from '../../common/utils/money.util';
import { planMonthlyPriceSql } from '../subscription-billing/subscription-period.util';
import {
  PLATFORM_TIME_ZONE,
  parsePlatformInstant,
  platformDayStartUtc,
  platformMonthStartUtc,
} from '../scheduling/timezone.util';

export interface TrendPoint { label: string; value: number; count: number }
export interface BreakdownRow { key: string | null; label: string | null; value: number; gross: number; count: number }

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** A flattened marketplace transaction row for the admin table/export. */
export interface MarketplaceTransactionRow {
  id: string;
  bookingId: string | null;
  clinicId: string | null;
  clinicName: string | null;
  branchName: string | null;
  patientName: string | null;
  serviceName: string | null;
  gateway: string | null;
  paymentMethod: string | null;
  grossAmount: number;
  gatewayFee: number;
  platformFee: number;
  netAmount: number;
  refundedAmount: number;
  currency: string;
  paymentStatus: string;
  splitStatus: string;
  payoutStatus: string | null;
  refundStatus: string;
  gatewayPaymentId: string | null;
  merchantId: string | null;
  settlementId: string | null;
  settlementDate: string | null;
  paidAt: string | null;
  createdAt: string;
  /** BOOKING / MANUAL (clinic money) or ADDON / BILLING_UPGRADE (platform revenue). */
  purpose: string;
  /** INTERNAL (we batch it), PROVIDER (the gateway settles to the clinic), NONE (platform revenue). */
  settlementMode: string;
  /**
   * Whether the provider fee is final. `PROVISIONAL` = captured but the provider has not
   * reported its fee yet; `RECONCILED` = written from the provider report;
   * `NOT_APPLICABLE` = money was never captured.
   */
  feeStatus: FeeStatus;
  /** The provider payout this payment was settled in, once the report names one. */
  providerPayoutId: string | null;
  /** Reconciliation exceptions still OPEN on this payment. */
  openExceptions: number;
}

export type FeeStatus = 'PROVISIONAL' | 'RECONCILED' | 'NOT_APPLICABLE';

/** What the platform itself collected in one currency (see `kpis().collectedRevenue`). */
export interface PlatformRevenueRow {
  currency: string;
  subscriptions: number;
  addOns: number;
  total: number;
}

/** Statuses where money was captured, so a provider fee exists to be reconciled. */
const CAPTURED_STATUSES: readonly string[] = CAPTURED_PAYMENT_STATUSES;

const feeStatusOf = (status: string, reconciledAt: unknown): FeeStatus =>
  !(CAPTURED_STATUSES as readonly string[]).includes(status)
    ? 'NOT_APPLICABLE'
    : reconciledAt
      ? 'RECONCILED'
      : 'PROVISIONAL';

/** Resolves a `purpose` filter (a purpose, or one of the two groups) to purposes. */
export const purposesOf = (filter: string): string[] =>
  filter === 'CLINIC_MONEY'
    ? [...CLINIC_REVENUE_PURPOSES]
    : filter === 'PLATFORM_REVENUE'
      ? [...PLATFORM_REVENUE_PURPOSES]
      : [filter];

/**
 * Read-only marketplace financial reporting for super-admins. Aggregates ACROSS
 * tenants over the existing ledger tables (`payments` + `settlements`/
 * `settlement_items` + `transactions` + `refunds`) — it never writes financial
 * state and introduces no parallel ledger. All listing is server-side paginated,
 * filtered and sorted.
 */
@Injectable()
export class MarketplaceFinanceService {
  constructor(
    @InjectRepository(Payment)
    private readonly payments: Repository<Payment>,
    @InjectRepository(Transaction)
    private readonly transactions: Repository<Transaction>,
    @InjectRepository(Refund)
    private readonly refunds: Repository<Refund>,
    private readonly dataSource: DataSource,
  ) {}

  // ───────────────────────────── Listing ───────────────────────────────── //

  private base(): SelectQueryBuilder<Payment> {
    return this.payments
      .createQueryBuilder('p')
      .leftJoin('p.tenant', 't')
      .leftJoin('p.branch', 'b')
      .leftJoin('p.customer', 'c')
      .leftJoin('settlement_items', 'si', 'si.payment_id = p.id')
      .leftJoin('settlements', 'st', 'st.id = si.settlement_id');
  }

  private applyFilters(
    qb: SelectQueryBuilder<Payment>,
    q: QueryMarketplaceTransactionsDto,
  ): void {
    if (q.tenantId) qb.andWhere('t.id = :tenantId', { tenantId: q.tenantId });
    if (q.branchId) qb.andWhere('b.id = :branchId', { branchId: q.branchId });
    if (q.customerId) qb.andWhere('c.id = :customerId', { customerId: q.customerId });
    if (q.appointmentId) qb.andWhere('p."appointmentId" = :apptId', { apptId: q.appointmentId });
    if (q.transactionId) qb.andWhere('p.id = :txnId', { txnId: q.transactionId });
    if (q.settlementId) qb.andWhere('st.id = :settlementId', { settlementId: q.settlementId });
    if (q.gatewayPaymentId) qb.andWhere('p.gateway_payment_id = :gpi', { gpi: q.gatewayPaymentId });
    if (q.merchantId) qb.andWhere('p.merchant_id = :mid', { mid: q.merchantId });
    if (q.subMerchantId) qb.andWhere('p.sub_merchant_id = :smid', { smid: q.subMerchantId });
    if (q.gateway) qb.andWhere('p.gateway = :gw', { gw: q.gateway });
    if (q.paymentMethod) qb.andWhere('p.payment_method = :pm', { pm: q.paymentMethod });
    if (q.currency) qb.andWhere('p.currency = :cur', { cur: q.currency });
    // A single status, or a group (CAPTURED / COLLECTED) — the KPI drill-downs use
    // the groups so their totals are taken over the same rows as the tiles.
    if (q.status) {
      qb.andWhere('p.status IN (:...statuses)', {
        statuses: [...paymentStatusesOf(q.status)],
      });
    }
    if (q.settlementStatus) qb.andWhere('p.settlement_status = :ss', { ss: q.settlementStatus });
    if (q.payoutStatus) qb.andWhere('st.status = :ps', { ps: q.payoutStatus });
    if (q.refundStatus) {
      qb.andWhere("COALESCE(p.refund_status, 'NONE') = :rs", { rs: q.refundStatus });
    }
    if (q.serviceId) {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM appointment_services aps WHERE aps."appointmentId" = p."appointmentId" AND aps."serviceId" = :serviceId)`,
        { serviceId: q.serviceId },
      );
    }
    if (q.purpose) {
      qb.andWhere('p.purpose IN (:...purposes)', {
        purposes: purposesOf(q.purpose),
      });
    }
    if (q.feeStatus) {
      // A fee only exists for captured money, so the filter implies it.
      qb.andWhere('p.status IN (:...capturedStatuses)', {
        capturedStatuses: [...CAPTURED_STATUSES],
      });
      qb.andWhere(
        q.feeStatus === 'RECONCILED'
          ? 'p.fees_reconciled_at IS NOT NULL'
          : 'p.fees_reconciled_at IS NULL',
      );
    }
    if (q.refundedOnly === 'true') qb.andWhere('p.refunded_amount > 0');
    if (q.hasOpenException === 'true') {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM payment_reconciliation_exceptions rx WHERE rx.payment_id = p.id AND rx.status = 'OPEN')`,
      );
    }

    this.dateRange(qb, 'p.created_at', q.createdFrom, q.createdTo, 'created');
    this.dateRange(qb, 'p.paid_at', q.paidFrom, q.paidTo, 'paid');
    this.dateRange(qb, 'st.paid_at', q.settlementFrom, q.settlementTo, 'settled');

    this.numRange(qb, 'p.amount', q.grossMin, q.grossMax, 'gross');
    this.numRange(qb, 'p.net_amount', q.netMin, q.netMax, 'net');
    this.numRange(qb, 'p.gateway_fee', q.gatewayFeeMin, q.gatewayFeeMax, 'gwf');
    this.numRange(qb, 'p.platform_fee', q.platformFeeMin, q.platformFeeMax, 'plf');

    if (q.search?.trim()) {
      const term = `%${q.search.trim()}%`;
      qb.andWhere(
        `(t.name ILIKE :term OR b.name ILIKE :term OR c.full_name ILIKE :term
          OR CAST(p.id AS text) ILIKE :term OR CAST(p."appointmentId" AS text) ILIKE :term
          OR p.gateway_payment_id ILIKE :term OR p.merchant_id ILIKE :term)`,
        { term },
      );
    }
  }

  private dateRange(
    qb: SelectQueryBuilder<Payment>,
    col: string,
    from?: string,
    to?: string,
    key = 'd',
  ): void {
    if (from) qb.andWhere(`${col} >= :${key}From`, { [`${key}From`]: new Date(from) });
    if (to) qb.andWhere(`${col} <= :${key}To`, { [`${key}To`]: new Date(to) });
  }

  private numRange(
    qb: SelectQueryBuilder<Payment>,
    col: string,
    min?: string,
    max?: string,
    key = 'n',
  ): void {
    if (min != null) qb.andWhere(`${col} >= :${key}Min`, { [`${key}Min`]: Number(min) });
    if (max != null) qb.andWhere(`${col} <= :${key}Max`, { [`${key}Max`]: Number(max) });
  }

  /**
   * @param extend optional predicate applied AFTER the standard filters — used by
   * metric drill-downs to add metric-specific constraints without duplicating the
   * filter/paginate/select machinery.
   */
  async listTransactions(
    q: QueryMarketplaceTransactionsDto,
    extend?: (qb: SelectQueryBuilder<Payment>) => void,
  ): Promise<{
    data: MarketplaceTransactionRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const countQb = this.base();
    this.applyFilters(countQb, q);
    extend?.(countQb);
    const totalRow = await countQb
      .select('COUNT(DISTINCT p.id)', 'cnt')
      .getRawOne<{ cnt: string }>();
    const total = n(totalRow?.cnt);

    const dataQb = this.base();
    this.applyFilters(dataQb, q);
    extend?.(dataQb);
    const rows = await dataQb
      .select([
        'p.id AS id',
        'p."appointmentId" AS booking_id',
        't.id AS clinic_id',
        't.name AS clinic_name',
        'b.name AS branch_name',
        'c.full_name AS patient_name',
        'p.amount AS gross_amount',
        'p.gateway_fee AS gateway_fee',
        'p.platform_fee AS platform_fee',
        'p.net_amount AS net_amount',
        'p.refunded_amount AS refunded_amount',
        'p.currency AS currency',
        'p.gateway AS gateway',
        'p.payment_method AS payment_method',
        'p.status AS payment_status',
        'p.settlement_status AS split_status',
        "COALESCE(p.refund_status, 'NONE') AS refund_status",
        'p.gateway_payment_id AS gateway_payment_id',
        'p.merchant_id AS merchant_id',
        'st.id AS settlement_id',
        'st.status AS payout_status',
        'st.paid_at AS settlement_date',
        'p.paid_at AS paid_at',
        'p.created_at AS created_at',
        'p.purpose AS purpose',
        'p.settlement_mode AS settlement_mode',
        'p.fees_reconciled_at AS fees_reconciled_at',
        'p.provider_payout_id AS provider_payout_id',
        `(SELECT COUNT(*)::int FROM payment_reconciliation_exceptions rx WHERE rx.payment_id = p.id AND rx.status = 'OPEN') AS open_exceptions`,
        `(SELECT s.name FROM appointment_services aps JOIN services s ON s.id = aps."serviceId" WHERE aps."appointmentId" = p."appointmentId" ORDER BY aps.created_at ASC LIMIT 1) AS service_name`,
      ])
      .orderBy(`p.${q.sortBy}`, q.sortDir)
      .addOrderBy('p.id', 'DESC')
      .offset((q.page - 1) * q.limit)
      .limit(q.limit)
      .getRawMany();

    return {
      data: rows.map((r) => this.mapRow(r)),
      total,
      page: q.page,
      limit: q.limit,
    };
  }

  private mapRow(r: Record<string, unknown>): MarketplaceTransactionRow {
    const iso = (v: unknown): string | null =>
      v ? new Date(v as string).toISOString() : null;
    return {
      id: r.id as string,
      bookingId: (r.booking_id as string) ?? null,
      clinicId: (r.clinic_id as string) ?? null,
      clinicName: (r.clinic_name as string) ?? null,
      branchName: (r.branch_name as string) ?? null,
      patientName: (r.patient_name as string) ?? null,
      serviceName: (r.service_name as string) ?? null,
      gateway: (r.gateway as string) ?? null,
      paymentMethod: (r.payment_method as string) ?? null,
      grossAmount: round2(n(r.gross_amount)),
      gatewayFee: round2(n(r.gateway_fee)),
      platformFee: round2(n(r.platform_fee)),
      netAmount: r.net_amount == null ? round2(n(r.gross_amount)) : round2(n(r.net_amount)),
      refundedAmount: round2(n(r.refunded_amount)),
      currency: (r.currency as string) ?? 'SAR',
      paymentStatus: r.payment_status as string,
      splitStatus: r.split_status as string,
      payoutStatus: (r.payout_status as string) ?? null,
      refundStatus: (r.refund_status as string) ?? 'NONE',
      gatewayPaymentId: (r.gateway_payment_id as string) ?? null,
      merchantId: (r.merchant_id as string) ?? null,
      settlementId: (r.settlement_id as string) ?? null,
      settlementDate: iso(r.settlement_date),
      paidAt: iso(r.paid_at),
      createdAt: new Date(r.created_at as string).toISOString(),
      purpose: (r.purpose as string) ?? 'BOOKING',
      settlementMode: (r.settlement_mode as string) ?? 'INTERNAL',
      feeStatus: feeStatusOf(r.payment_status as string, r.fees_reconciled_at),
      providerPayoutId: (r.provider_payout_id as string) ?? null,
      openExceptions: n(r.open_exceptions),
    };
  }

  // ───────────────────────────── Detail ────────────────────────────────── //

  async getTransaction(id: string) {
    // `payment`, `events`, `refunds` and `settlement` each key off the `id`
    // parameter independently — none consumes another's result — so they run
    // concurrently (PERF-BE-005). `serviceRows` genuinely depends on
    // `payment.appointment.id` and stays sequential after.
    const [payment, events, refunds, settlement, exceptions] = await Promise.all([
      this.payments.findOne({
        where: { id },
        relations: { tenant: true, branch: true, customer: true, appointment: true },
      }),
      this.transactions.find({
        where: { payment: { id } },
        order: { created_at: 'ASC' },
      }),
      this.refunds.find({
        where: { payment: { id } },
        order: { created_at: 'ASC' },
      }),
      this.dataSource.query(
        `SELECT st.id, st.status, st.paid_at, st.period_start, st.period_end,
              st.gross_amount, st.fee_amount, st.net_amount, st.currency
         FROM settlement_items si JOIN settlements st ON st.id = si.settlement_id
        WHERE si.payment_id = $1 LIMIT 1`,
        [id],
      ),
      // What the provider reconciliation has flagged on this payment (any state, newest first).
      this.dataSource.query(
        `SELECT id, kind, status, occurrences, first_seen_at, last_seen_at
           FROM payment_reconciliation_exceptions
          WHERE payment_id = $1
          ORDER BY last_seen_at DESC LIMIT 20`,
        [id],
      ),
    ]);
    if (!payment) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Transaction not found' });
    }

    const serviceRows = await this.dataSource.query(
      `SELECT s.name, aps.price, aps.duration_minutes
         FROM appointment_services aps JOIN services s ON s.id = aps."serviceId"
        WHERE aps."appointmentId" = $1`,
      [payment.appointment?.id ?? null],
    );

    const gross = n(payment.amount);
    return {
      id: payment.id,
      booking: payment.appointment
        ? { id: payment.appointment.id }
        : null,
      clinic: payment.tenant
        ? { id: payment.tenant.id, name: payment.tenant.name }
        : null,
      branch: payment.branch
        ? { id: payment.branch.id, name: payment.branch.name }
        : null,
      patient: payment.customer
        ? { id: payment.customer.id, name: payment.customer.full_name ?? null }
        : null,
      services: serviceRows.map((s: Record<string, unknown>) => ({
        name: s.name as string,
        price: round2(n(s.price)),
        durationMinutes: n(s.duration_minutes),
      })),
      payment: {
        grossAmount: round2(gross),
        gatewayFee: round2(n(payment.gateway_fee)),
        platformFee: round2(n(payment.platform_fee)),
        netAmount: payment.net_amount == null ? round2(gross) : round2(n(payment.net_amount)),
        currency: payment.currency,
        status: payment.status,
        gateway: payment.gateway ?? null,
        paymentMethod: payment.payment_method ?? null,
        gatewayPaymentId: payment.gateway_payment_id ?? null,
        merchantId: payment.merchant_id ?? null,
        subMerchantId: payment.sub_merchant_id ?? null,
        purpose: payment.purpose,
        settlementMode: payment.settlement_mode,
        feeStatus: feeStatusOf(payment.status, payment.fees_reconciled_at),
        feesReconciledAt: payment.fees_reconciled_at?.toISOString() ?? null,
        providerPayoutId: payment.provider_payout_id ?? null,
        failureReason: payment.failure_reason ?? null,
        paidAt: payment.paid_at?.toISOString() ?? null,
        createdAt: payment.created_at.toISOString(),
      },
      settlement: settlement[0]
        ? {
            id: settlement[0].id,
            status: settlement[0].status,
            splitStatus: payment.settlement_status,
            paidAt: settlement[0].paid_at
              ? new Date(settlement[0].paid_at).toISOString()
              : null,
            grossAmount: round2(n(settlement[0].gross_amount)),
            feeAmount: round2(n(settlement[0].fee_amount)),
            netAmount: round2(n(settlement[0].net_amount)),
            currency: settlement[0].currency,
          }
        : { splitStatus: payment.settlement_status },
      refunds: refunds.map((r) => ({
        id: r.id,
        amount: round2(n(r.amount)),
        status: r.status,
        reason: r.reason ?? null,
        gatewayRefundId: r.gateway_refund_id ?? null,
        createdAt: r.created_at.toISOString(),
      })),
      exceptions: (exceptions as Record<string, unknown>[]).map((e) => ({
        id: e.id as string,
        kind: e.kind as string,
        status: e.status as string,
        occurrences: n(e.occurrences),
        firstSeenAt: new Date(e.first_seen_at as string).toISOString(),
        lastSeenAt: new Date(e.last_seen_at as string).toISOString(),
      })),
      webhooks: events.map((e) => ({
        id: e.id,
        type: e.type,
        status: e.status,
        gatewayTransactionId: e.gateway_transaction_id ?? null,
        payload: e.raw_response ?? null,
        receivedAt: e.created_at.toISOString(),
      })),
      timeline: this.buildTimeline(payment, events),
    };
  }

  /** Derives the marketplace lifecycle timeline from persisted facts. */
  private buildTimeline(payment: Payment, events: Transaction[]) {
    const steps: { key: string; label: string; at: string | null; done: boolean }[] = [];
    const firstOf = (pred: (e: Transaction) => boolean) =>
      events.find(pred)?.created_at?.toISOString() ?? null;

    const charge = firstOf((e) => e.type === 'charge');
    const verify = firstOf((e) => e.type === 'verify');
    const webhook = firstOf((e) => e.type === 'webhook');
    const paid = payment.paid_at?.toISOString() ?? null;

    steps.push({ key: 'created', label: 'Payment Created', at: payment.created_at.toISOString(), done: true });
    steps.push({ key: 'charge', label: 'Payment Started', at: charge ?? verify, done: !!(charge || verify) });
    steps.push({ key: 'completed', label: 'Payment Completed', at: paid, done: !!paid });
    steps.push({ key: 'webhook', label: 'Webhook Received', at: webhook, done: !!webhook });
    steps.push({
      key: 'split',
      label: 'Split / In Settlement Batch',
      at: null,
      done: payment.settlement_status === 'IN_BATCH' || payment.settlement_status === 'SETTLED',
    });
    steps.push({
      key: 'payout',
      label: 'Payout Completed',
      at: null,
      done: payment.settlement_status === 'SETTLED',
    });
    return steps;
  }

  // ─────────────────────────────── KPIs ────────────────────────────────── //

  /**
   * The platform calendar's "today" and "this month" as half-open UTC windows —
   * the SAME windows the KPI tiles and their drill-downs use.
   */
  private periodWindows(now = new Date()): Record<'today' | 'month', { start: Date; end: Date }> {
    const dayStart = platformDayStartUtc(now);
    const monthStart = platformMonthStartUtc(now);
    return {
      today: { start: dayStart, end: new Date(dayStart.getTime() + 86_400_000) },
      month: {
        start: monthStart,
        end: platformMonthStartUtc(new Date(monthStart.getTime() + 32 * 86_400_000)),
      },
    };
  }

  /**
   * Collected revenue of the clinics in a window, per currency: payments captured
   * in it − refunds COMPLETED in it. The clinics' own rule and SQL
   * (`collected-revenue.sql`), across every tenant.
   */
  private collectedInWindow(window: { start: Date; end: Date }) {
    return queryPlatformCollectedByCurrency(this.dataSource, { window });
  }

  async kpis() {
    const windows = this.periodWindows();
    // Four independent domains (payments, subscriptions, subscription-plan MRR,
    // tenants) — none depends on another's result, so they run concurrently
    // instead of as four sequential round-trips (PERF-BE-005).
    const [[r], [subs], [mrrRow], [clinics], currencyRows, platformRows, revenueRows, today, month] = await Promise.all([
      // Payment-derived metrics — one pass over the CAPTURED set (audit 2026-12-03):
      // every expression below is the drill-down's own `MEASURE_SQL` over the same
      // status set, so a tile always equals its drill-down. Refund-net figures
      // subtract each payment's refunds (`refunded_amount` mirrors the ledger), so
      // a fully refunded payment nets to −fees, never to its full amount.
      this.dataSource.query(`
      WITH captured AS (
        SELECT * FROM payments p
         WHERE p.status IN (${CAPTURED_PAYMENT_STATUSES_SQL}) AND p.purpose = ANY($1)
           AND p.deleted_at IS NULL
      )
      SELECT
        COALESCE((SELECT COUNT(*) FROM captured WHERE paid_at >= $2 AND paid_at < $3), 0) AS today_transactions,
        COALESCE((SELECT ${MEASURE_SQL.platformFee} FROM captured p), 0) AS platform_fee_total,
        COALESCE((SELECT ${MEASURE_SQL.gatewayFee} FROM captured p), 0) AS gateway_fee_total,
        COALESCE((SELECT ${MEASURE_SQL.netOfGateway} FROM captured p), 0) AS net_of_gateway_total,
        COALESCE((SELECT ${MEASURE_SQL.net} FROM captured p WHERE p.status IN (${COLLECTED_PAYMENT_STATUSES_SQL}) AND p.settlement_status = 'UNSETTLED'), 0) AS waiting_split,
        COALESCE((SELECT SUM(net_amount) FROM settlements WHERE status IN ('PENDING','PROCESSING')), 0) AS waiting_payout,
        COALESCE((SELECT SUM(net_amount) FROM settlements WHERE status = 'PAID'), 0) AS completed_payouts,
        COALESCE((SELECT COUNT(*) FROM settlements WHERE status IN ('PENDING','PROCESSING')), 0) AS pending_settlements,
        COALESCE((SELECT COUNT(*) FROM payments WHERE status = 'FAILED' AND purpose = ANY($1) AND deleted_at IS NULL), 0) AS failed_payments,
        COALESCE((SELECT SUM(rf.amount) FROM refunds rf JOIN payments rp ON rp.id = rf."paymentId" WHERE rf.status = 'SUCCEEDED' AND rp.purpose = ANY($1) AND rp.deleted_at IS NULL), 0) AS refunds_total,
        COALESCE((SELECT ${MEASURE_SQL.avg} FROM captured p), 0) AS avg_booking_value,
        COALESCE((SELECT COUNT(DISTINCT "tenantId") FROM captured), 0) AS clinic_count,
        COALESCE((SELECT ${MEASURE_SQL.netAfterRefunds} FROM captured p), 0) AS net_total
    `, [[...CLINIC_REVENUE_PURPOSES], windows.today.start, windows.today.end]),
      // Subscription metrics (distinct domain — not a payment calculation).
      this.dataSource.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'ACTIVE' AND ends_at > now())::int AS active_subs,
        COUNT(*) FILTER (WHERE ends_at < now() OR status IN ('CANCELLED','SUSPENDED'))::int AS expired_subs
      FROM subscriptions WHERE deleted_at IS NULL
    `),
      this.dataSource.query(`
      SELECT COALESCE(SUM(
        ${planMonthlyPriceSql('sp')}
      ), 0) AS mrr
      FROM subscriptions s JOIN subscription_plans sp ON sp.id = s."planId"
      WHERE s.status = 'ACTIVE' AND s.ends_at > now() AND s.deleted_at IS NULL
    `),
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM tenants WHERE deleted_at IS NULL`),
      // Which currencies the figures above actually mix. Every money aggregate
      // in this method SUMs across `payments` WITHOUT grouping by currency — so
      // the moment a second currency exists, `todayRevenue` and friends become a
      // meaningless addition of unlike units. Reporting the set makes that
      // visible to the caller instead of leaving it to be discovered later; the
      // sums themselves are unchanged (additive field, no contract break).
      this.dataSource.query(
        `SELECT DISTINCT currency FROM payments WHERE status IN (${CAPTURED_PAYMENT_STATUSES_SQL}) AND purpose = ANY($1) AND currency IS NOT NULL AND deleted_at IS NULL ORDER BY currency`,
        [[...CLINIC_REVENUE_PURPOSES]],
      ),
      // What the platform itself collected, per currency (never summed across currencies).
      this.platformRevenueByCurrency(),
      // FIN-X3: the fee figures, one row per currency.
      this.dataSource.query(
        `SELECT currency,
                COALESCE(SUM(gateway_fee), 0) AS gateway_fees,
                COALESCE(SUM(platform_fee), 0) AS platform_fees
           FROM payments
          WHERE status IN (${CAPTURED_PAYMENT_STATUSES_SQL}) AND purpose = ANY($1) AND currency IS NOT NULL
            AND deleted_at IS NULL
          GROUP BY currency ORDER BY currency`,
        [[...CLINIC_REVENUE_PURPOSES]],
      ),
      // Audit 2026-12-03: today's / this month's revenue = captured in the period −
      // refunds COMPLETED in the period, per currency (the clinics' Collected Revenue).
      // It used to net each payment's LATER refunds back into the day it was paid, so
      // yesterday's figure fell when a refund was issued today, and today's never did.
      this.collectedInWindow(windows.today),
      this.collectedInWindow(windows.month),
    ]);

    const clinicCount = n(r.clinic_count);
    const sumCollected = (rows: PlatformCollectedRow[]) =>
      fromCents(rows.reduce((s, x) => s + toCents(x.collectedRevenue), 0));
    const byCurrency = new Map<string, { todayRevenue: number; monthlyRevenue: number; gatewayFees: number; platformFees: number }>();
    const entry = (currency: string) => {
      let e = byCurrency.get(currency);
      if (!e) {
        e = { todayRevenue: 0, monthlyRevenue: 0, gatewayFees: 0, platformFees: 0 };
        byCurrency.set(currency, e);
      }
      return e;
    };
    for (const c of revenueRows as Record<string, unknown>[]) {
      const e = entry(c.currency as string);
      e.gatewayFees = round2(n(c.gateway_fees));
      e.platformFees = round2(n(c.platform_fees));
    }
    for (const c of today) entry(c.currency).todayRevenue = c.collectedRevenue;
    for (const c of month) entry(c.currency).monthlyRevenue = c.collectedRevenue;
    return {
      // Revenue
      todayRevenue: sumCollected(today),
      monthlyRevenue: sumCollected(month),
      platformRevenue: round2(n(r.platform_fee_total)),
      clinicRevenue: round2(n(r.net_total)),
      netRevenue: round2(n(r.net_of_gateway_total)),
      // Fees
      gatewayFees: round2(n(r.gateway_fee_total)),
      platformFees: round2(n(r.platform_fee_total)),
      // Transactions
      todayTransactions: n(r.today_transactions),
      failedPayments: n(r.failed_payments),
      refunds: round2(n(r.refunds_total)),
      // Split & settlement
      moneyWaitingSplit: round2(n(r.waiting_split)),
      moneyWaitingPayout: round2(n(r.waiting_payout)),
      completedPayouts: round2(n(r.completed_payouts)),
      pendingSettlements: n(r.pending_settlements),
      // Subscription
      activeSubscriptions: n(subs.active_subs),
      expiredSubscriptions: n(subs.expired_subs),
      monthlyRecurringRevenue: round2(n(mrrRow.mrr)),
      // Clinics
      totalClinics: n(clinics.total),
      averageClinicRevenue: clinicCount ? round2(n(r.net_total) / clinicCount) : 0,
      // Booking
      averageBookingValue: round2(n(r.avg_booking_value)),
      /**
       * Currencies represented in the PAID set the money figures above were
       * summed over. One entry (or none) means every amount is comparable; more
       * than one means these totals add unlike units and must not be rendered
       * with a single currency symbol.
       */
      currencies: (currencyRows as { currency: string }[]).map((c) => c.currency),
      /** The revenue / fee figures above, split by currency (use these when `currencies` has more than one). */
      revenueByCurrency: [...byCurrency.entries()]
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([currency, e]) => ({ currency, ...e })),
      /**
       * What ZiyaraTech itself collected — NOT clinic money, so none of the figures above
       * include it: paid subscription invoices and the clinics' add-on / billing-upgrade
       * payments, net of refunds, one entry per currency.
       */
      collectedRevenue: platformRows,
    };
  }

  /** Paid subscription invoices + add-on / billing-upgrade payments, net of refunds, by currency. */
  private async platformRevenueByCurrency(): Promise<PlatformRevenueRow[]> {
    const [invoices, payments] = await Promise.all([
      this.dataSource.query(
        `SELECT currency, SUM(amount) AS amount
           FROM subscription_invoices WHERE status = 'PAID' GROUP BY currency`,
      ),
      this.dataSource.query(
        `SELECT currency, SUM(amount - COALESCE(refunded_amount, 0)) AS amount
           FROM payments
          WHERE status IN (${COLLECTED_PAYMENT_STATUSES_SQL}) AND purpose = ANY($1)
          GROUP BY currency`,
        [[...PLATFORM_REVENUE_PURPOSES]],
      ),
    ]);
    const byCurrency = new Map<string, PlatformRevenueRow>();
    const row = (currency: string) => {
      let r = byCurrency.get(currency);
      if (!r) {
        r = { currency, subscriptions: 0, addOns: 0, total: 0 };
        byCurrency.set(currency, r);
      }
      return r;
    };
    for (const i of invoices as Record<string, unknown>[]) {
      row(i.currency as string).subscriptions = round2(n(i.amount));
    }
    for (const p of payments as Record<string, unknown>[]) {
      row(p.currency as string).addOns = round2(n(p.amount));
    }
    return [...byCurrency.values()]
      .map((r) => ({ ...r, total: round2(r.subscriptions + r.addOns) }))
      .sort((a, b) => a.currency.localeCompare(b.currency));
  }

  // ─────────────────────── KPI drill-down (single path) ────────────────── //

  /**
   * Rich drill-down for any dashboard KPI. Resolves the metric from the registry
   * and reuses the SAME base()/applyFilters()/listTransactions() machinery — one
   * aggregation path, no duplicated SQL. Payment metrics return
   * totals/statistics/charts/breakdowns/transactions; settlement/subscription/
   * clinic metrics return their domain summary + rows.
   */
  async metricDrilldown(metric: string, q: QueryMarketplaceTransactionsDto) {
    const def = FINANCE_METRICS[metric];
    if (!def) {
      throw new AppError(ErrorCode.BAD_REQUEST, { message: `Unknown metric "${metric}"` });
    }
    if (def.kind === 'payments') return this.paymentsDrilldown(metric, def, q);
    if (def.kind === 'settlements') return this.settlementsDrilldown(metric, def, q);
    if (def.kind === 'subscriptions') return this.subscriptionsDrilldown(metric, def, q);
    return this.clinicsDrilldown(metric, def, q);
  }

  /** Merge a metric's base filter into the user query; return the query + extras. */
  private applyBase(def: MetricDef, q: QueryMarketplaceTransactionsDto) {
    const merged: QueryMarketplaceTransactionsDto = { ...q };
    // The marketplace metrics are about what patients paid clinics; the platform's own
    // revenue (add-ons, billing upgrades) is reported separately in `collectedRevenue`.
    if (!merged.purpose) merged.purpose = 'CLINIC_MONEY';
    if (def.base?.status && !merged.status) merged.status = def.base.status;
    if (def.base?.settlementStatus && !merged.settlementStatus) {
      merged.settlementStatus = def.base.settlementStatus;
    }
    if (def.base?.period && !merged.paidFrom) {
      // The tile's own window, BOTH ends (audit 2026-12-03: only the start was set, so a
      // payment dated after today — clock skew, imported or test data — counted as
      // "today" in the drill-down but not on the tile).
      const window = this.periodWindows()[def.base.period];
      merged.paidFrom = window.start.toISOString();
      if (!merged.paidTo) {
        // `paidTo` is inclusive in `dateRange`; the window end is exclusive.
        merged.paidTo = new Date(window.end.getTime() - 1).toISOString();
      }
    }
    const extend = def.base?.refunded
      ? (qb: SelectQueryBuilder<Payment>) => qb.andWhere('p.refunded_amount > 0')
      : undefined;
    return { merged, extend };
  }

  private fq(
    merged: QueryMarketplaceTransactionsDto,
    extend?: (qb: SelectQueryBuilder<Payment>) => void,
  ): SelectQueryBuilder<Payment> {
    const qb = this.base();
    this.applyFilters(qb, merged);
    extend?.(qb);
    return qb;
  }

  private mapPoint = (r: Record<string, unknown>): TrendPoint => ({
    label: (r.label as string) ?? '—',
    value: round2(n(r.value)),
    count: n(r.count),
  });

  private async trend(
    merged: QueryMarketplaceTransactionsDto,
    extend: ((qb: SelectQueryBuilder<Payment>) => void) | undefined,
    measureExpr: string,
    unit: 'day' | 'month',
  ): Promise<TrendPoint[]> {
    const fmt = unit === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM';
    const bucket = `to_char(date_trunc('${unit}', COALESCE(p.paid_at, p.created_at)), '${fmt}')`;
    const rows = await this.fq(merged, extend)
      .select([`${bucket} AS label`, `COALESCE(${measureExpr},0) AS value`, 'COUNT(DISTINCT p.id) AS count'])
      .groupBy(bucket)
      .orderBy(bucket, 'ASC')
      .limit(180)
      .getRawMany();
    return rows.map(this.mapPoint);
  }

  private async breakdown(
    merged: QueryMarketplaceTransactionsDto,
    extend: ((qb: SelectQueryBuilder<Payment>) => void) | undefined,
    measureExpr: string,
    group: { by: string; key: string; label: string },
  ): Promise<BreakdownRow[]> {
    const rows = await this.fq(merged, extend)
      .select([
        `${group.key} AS key`,
        `${group.label} AS label`,
        `COALESCE(${measureExpr},0) AS value`,
        'COALESCE(SUM(p.amount),0) AS gross',
        'COUNT(DISTINCT p.id) AS count',
      ])
      .groupBy(group.by)
      .orderBy('value', 'DESC')
      .limit(50)
      .getRawMany();
    return rows.map((r) => ({
      key: (r.key as string) ?? null,
      label: (r.label as string) ?? null,
      value: round2(n(r.value)),
      gross: round2(n(r.gross)),
      count: n(r.count),
    }));
  }

  /** Revenue-by-service uses the service line price (not the payment amount). */
  private async serviceBreakdown(
    merged: QueryMarketplaceTransactionsDto,
    extend?: (qb: SelectQueryBuilder<Payment>) => void,
  ): Promise<BreakdownRow[]> {
    const qb = this.fq(merged, extend)
      .leftJoin('appointment_services', 'aps', 'aps."appointmentId" = p."appointmentId"')
      .leftJoin('services', 's', 's.id = aps."serviceId"');
    const rows = await qb
      .select([
        's.id AS key',
        's.name AS label',
        'COALESCE(SUM(aps.price),0) AS value',
        'COALESCE(SUM(aps.price),0) AS gross',
        'COUNT(DISTINCT p.id) AS count',
      ])
      .andWhere('s.id IS NOT NULL')
      .groupBy('s.id')
      .addGroupBy('s.name')
      .orderBy('value', 'DESC')
      .limit(50)
      .getRawMany();
    return rows.map((r) => ({
      key: (r.key as string) ?? null,
      label: (r.label as string) ?? null,
      value: round2(n(r.value)),
      gross: round2(n(r.gross)),
      count: n(r.count),
    }));
  }

  /**
   * Σ SUCCEEDED refunds COMPLETED in [start, end) on payments matching the drill-down's
   * filters — any capture date (the capture window is dropped), so a refund issued in
   * the period on an older payment counts in the period, as on every clinic report.
   */
  private async refundsCompletedIn(
    merged: QueryMarketplaceTransactionsDto,
    start: Date | null,
    end: Date | null,
  ): Promise<number> {
    const rest: QueryMarketplaceTransactionsDto = { ...merged, paidFrom: undefined, paidTo: undefined };
    const row = await this.fq(rest)
      .innerJoin(
        'refunds',
        'rf',
        `rf."paymentId" = p.id AND rf.status = 'SUCCEEDED'
           AND (CAST(:rfFrom AS timestamptz) IS NULL OR COALESCE(rf.completed_at, rf.created_at) >= :rfFrom)
           AND (CAST(:rfTo AS timestamptz) IS NULL OR COALESCE(rf.completed_at, rf.created_at) < :rfTo)`,
        { rfFrom: start, rfTo: end },
      )
      .select('COALESCE(SUM(rf.amount), 0)', 'refunds')
      .getRawOne<{ refunds: string }>();
    return n(row?.refunds);
  }

  private async paymentsDrilldown(
    metric: string,
    def: MetricDef,
    q: QueryMarketplaceTransactionsDto,
  ) {
    const { merged, extend } = this.applyBase(def, q);
    const measureExpr = MEASURE_SQL[def.measure ?? 'gross'];

    const totals = await this.fq(merged, extend)
      .select([
        'COALESCE(SUM(p.amount),0) AS gross',
        'COALESCE(SUM(p.gateway_fee),0) AS gateway_fee',
        'COALESCE(SUM(p.platform_fee),0) AS platform_fee',
        'COALESCE(SUM(COALESCE(p.net_amount,p.amount)),0) AS net',
        'COALESCE(SUM(p.refunded_amount),0) AS refunded',
        'COUNT(DISTINCT p.id) AS cnt',
        'COALESCE(AVG(p.amount),0) AS avg',
        'COALESCE(MIN(p.amount),0) AS min',
        'COALESCE(MAX(p.amount),0) AS max',
        `COALESCE(${measureExpr},0) AS measure`,
      ])
      .getRawOne<Record<string, unknown>>();

    // A period-revenue tile (`flow`) is captured − refunds COMPLETED in the period, the
    // clinics' Collected Revenue. The listed transactions are the captures; the refunds
    // are taken over the SAME filters (any capture date), dated by completion.
    let primary = n(totals?.measure);
    let refundsCompletedInPeriod: number | undefined;
    if (def.flow) {
      const start = merged.paidFrom ? parsePlatformInstant(merged.paidFrom) : null;
      // `paidTo` is inclusive; the refund window is half-open.
      const end = merged.paidTo
        ? new Date(parsePlatformInstant(merged.paidTo).getTime() + 1)
        : null;
      refundsCompletedInPeriod = await this.refundsCompletedIn(merged, start, end);
      primary = fromCents(toCents(n(totals?.gross)) - toCents(refundsCompletedInPeriod));
    }

    const [daily, monthly, byStatus, byClinic, byBranch, byGateway, byMethod, byService, transactions] =
      await Promise.all([
        this.trend(merged, extend, measureExpr, 'day'),
        this.trend(merged, extend, measureExpr, 'month'),
        this.fq(merged, extend)
          .select(['p.status AS label', `COALESCE(${measureExpr},0) AS value`, 'COUNT(DISTINCT p.id) AS count'])
          .groupBy('p.status').getRawMany().then((rs) => rs.map(this.mapPoint)),
        this.breakdown(merged, extend, measureExpr, { by: 't.id, t.name', key: 't.id', label: 't.name' }),
        this.breakdown(merged, extend, measureExpr, { by: 'b.id, b.name', key: 'b.id', label: 'b.name' }),
        this.breakdown(merged, extend, measureExpr, { by: 'p.gateway', key: 'p.gateway', label: 'p.gateway' }),
        this.breakdown(merged, extend, measureExpr, { by: 'p.payment_method', key: 'p.payment_method', label: 'p.payment_method' }),
        this.serviceBreakdown(merged, extend),
        this.listTransactions(merged, extend),
      ]);

    return {
      metric,
      label: def.label,
      kind: 'payments' as const,
      summary: {
        primary: round2(primary),
        primaryLabel: def.label,
        count: n(totals?.cnt),
      },
      totals: {
        gross: round2(n(totals?.gross)),
        gatewayFee: round2(n(totals?.gateway_fee)),
        platformFee: round2(n(totals?.platform_fee)),
        net: round2(n(totals?.net)),
        refunded: round2(n(totals?.refunded)),
        count: n(totals?.cnt),
        ...(refundsCompletedInPeriod !== undefined
          ? { refundsCompletedInPeriod: round2(refundsCompletedInPeriod) }
          : {}),
      },
      statistics: {
        average: round2(n(totals?.avg)),
        min: round2(n(totals?.min)),
        max: round2(n(totals?.max)),
      },
      charts: { daily, monthly, byStatus },
      breakdowns: { byClinic, byBranch, byGateway, byMethod, byService },
      transactions,
      // Echoed so the drawer's export re-applies EXACTLY these filters (the export DTO
      // accepts every key here, `refundedOnly` included).
      appliedFilters: { ...merged, refundedOnly: def.base?.refunded ? 'true' : 'false' },
    };
  }

  private async settlementsDrilldown(
    metric: string,
    def: MetricDef,
    q: QueryMarketplaceTransactionsDto,
  ) {
    const statuses = def.settlementStatuses ?? [];
    const params: unknown[] = [statuses];
    const where: string[] = [`st.status = ANY($1)`];
    if (q.tenantId) { params.push(q.tenantId); where.push(`st."tenantId" = $${params.length}`); }
    if (q.settlementFrom) { params.push(parsePlatformInstant(q.settlementFrom)); where.push(`st.paid_at >= $${params.length}`); }
    if (q.settlementTo) { params.push(parsePlatformInstant(q.settlementTo)); where.push(`st.paid_at <= $${params.length}`); }
    const whereSql = where.join(' AND ');

    const [summary] = await this.dataSource.query(
      `SELECT COALESCE(SUM(st.net_amount),0) AS net, COALESCE(SUM(st.gross_amount),0) AS gross,
              COALESCE(SUM(st.fee_amount),0) AS fee, COUNT(*)::int AS count
         FROM settlements st WHERE ${whereSql}`, params);
    const byStatus = await this.dataSource.query(
      `SELECT st.status AS label, COALESCE(SUM(st.net_amount),0) AS value, COUNT(*)::int AS count
         FROM settlements st WHERE ${whereSql} GROUP BY st.status`, params);
    const monthly = await this.dataSource.query(
      `SELECT to_char(date_trunc('month', COALESCE(st.paid_at, st.created_at)),'YYYY-MM') AS label,
              COALESCE(SUM(st.net_amount),0) AS value, COUNT(*)::int AS count
         FROM settlements st WHERE ${whereSql} GROUP BY 1 ORDER BY 1 LIMIT 24`, params);

    const limit = Math.min(q.limit ?? 20, 100);
    const offset = ((q.page ?? 1) - 1) * limit;
    const rows = await this.dataSource.query(
      `SELECT st.id, t.name AS clinic_name, st.status, st.gross_amount, st.fee_amount, st.net_amount,
              st.currency, st.paid_at, st.created_at, st.period_start, st.period_end
         FROM settlements st LEFT JOIN tenants t ON t.id = st."tenantId"
        WHERE ${whereSql} ORDER BY st.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params);

    return {
      metric, label: def.label, kind: 'settlements' as const,
      summary: { primary: round2(n(summary.net)), primaryLabel: def.label, count: n(summary.count) },
      totals: { net: round2(n(summary.net)), gross: round2(n(summary.gross)), fee: round2(n(summary.fee)), count: n(summary.count) },
      charts: { monthly: monthly.map(this.mapPoint), byStatus: byStatus.map(this.mapPoint) },
      rows: { data: rows.map((r: Record<string, unknown>) => ({
        id: r.id, clinicName: r.clinic_name ?? null, status: r.status,
        grossAmount: round2(n(r.gross_amount)), feeAmount: round2(n(r.fee_amount)), netAmount: round2(n(r.net_amount)),
        currency: r.currency, paidAt: r.paid_at ? new Date(r.paid_at as string).toISOString() : null,
        createdAt: new Date(r.created_at as string).toISOString(),
        periodStart: r.period_start, periodEnd: r.period_end,
      })), total: n(summary.count), page: q.page ?? 1, limit },
      appliedFilters: { tenantId: q.tenantId, settlementStatuses: statuses },
    };
  }

  private async subscriptionsDrilldown(
    metric: string,
    def: MetricDef,
    q: QueryMarketplaceTransactionsDto,
  ) {
    const scope = def.subscriptionScope ?? 'active';
    const cond =
      scope === 'active'
        ? `s.status = 'ACTIVE' AND s.ends_at > now()`
        : `(s.ends_at < now() OR s.status IN ('CANCELLED','SUSPENDED'))`;
    const tail = `s.deleted_at IS NULL AND ${cond}${q.tenantId ? ` AND s."tenantId" = $1` : ''}`;
    const params = q.tenantId ? [q.tenantId] : [];

    const [summary] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count,
              COALESCE(SUM(${planMonthlyPriceSql('sp')}),0) AS mrr
         FROM subscriptions s JOIN subscription_plans sp ON sp.id = s."planId" WHERE ${tail}`, params);
    const byStatus = await this.dataSource.query(
      `SELECT s.status AS label, COUNT(*)::int AS value, COUNT(*)::int AS count
         FROM subscriptions s WHERE s.deleted_at IS NULL${q.tenantId ? ` AND s."tenantId" = $1` : ''} GROUP BY s.status`, params);

    const limit = Math.min(q.limit ?? 20, 100);
    const offset = ((q.page ?? 1) - 1) * limit;
    const rows = await this.dataSource.query(
      `SELECT s.id, t.name AS clinic_name, sp.name AS plan_name, sp.price, sp.billing_cycle,
              s.status, s.starts_at, s.ends_at
         FROM subscriptions s
         LEFT JOIN tenants t ON t.id = s."tenantId"
         JOIN subscription_plans sp ON sp.id = s."planId"
        WHERE ${tail} ORDER BY s.ends_at DESC LIMIT ${limit} OFFSET ${offset}`, params);

    const isMrr = metric === 'monthlyRecurringRevenue';
    return {
      metric, label: def.label, kind: 'subscriptions' as const,
      summary: {
        primary: isMrr ? round2(n(summary.mrr)) : n(summary.count),
        primaryLabel: def.label, count: n(summary.count),
        extra: { mrr: round2(n(summary.mrr)) },
      },
      charts: { byStatus: byStatus.map(this.mapPoint) },
      rows: { data: rows.map((r: Record<string, unknown>) => ({
        id: r.id, clinicName: r.clinic_name ?? null, planName: r.plan_name,
        price: round2(n(r.price)), billingCycle: r.billing_cycle, status: r.status,
        startsAt: new Date(r.starts_at as string).toISOString(),
        endsAt: new Date(r.ends_at as string).toISOString(),
      })), total: n(summary.count), page: q.page ?? 1, limit },
      appliedFilters: { tenantId: q.tenantId, scope },
    };
  }

  private async clinicsDrilldown(
    metric: string,
    def: MetricDef,
    q: QueryMarketplaceTransactionsDto,
  ) {
    // Revenue-by-clinic over CAPTURED payments, net of fees and refunds — the KPI
    // tile's own measure and status set (audit 2026-12-03: this used PAID only, net of
    // fees but NOT of refunds, and averaged only the top 50 clinics of the breakdown).
    const merged: QueryMarketplaceTransactionsDto = {
      ...q,
      status: q.status ?? 'CAPTURED',
      purpose: q.purpose ?? 'CLINIC_MONEY',
    };
    const [byClinic, agg] = await Promise.all([
      this.breakdown(merged, undefined, MEASURE_SQL.netAfterRefunds, {
        by: 't.id, t.name', key: 't.id', label: 't.name',
      }),
      this.fq(merged)
        .select([
          `COALESCE(${MEASURE_SQL.netAfterRefunds}, 0) AS total`,
          'COUNT(DISTINCT t.id) AS clinics',
        ])
        .getRawOne<{ total: string; clinics: string }>(),
    ]);
    const [tot] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM tenants WHERE deleted_at IS NULL`);
    const totalClinics = n(tot.total);
    const payingClinics = n(agg?.clinics);

    return {
      metric, label: def.label, kind: 'clinics' as const,
      summary: {
        primary: metric === 'averageClinicRevenue'
          ? (payingClinics ? round2(n(agg?.total) / payingClinics) : 0)
          : totalClinics,
        primaryLabel: def.label,
        count: totalClinics,
      },
      charts: { byClinic: byClinic.slice(0, 12).map((r) => ({ label: r.label ?? '—', value: r.value, count: r.count })) },
      breakdowns: { byClinic },
      appliedFilters: { status: merged.status },
    };
  }

  // ─────────────────────── Per-clinic financial summary ─────────────────── //

  async clinicSummary(tenantId: string) {
    const tenant = await this.dataSource.query(
      `SELECT id, name FROM tenants WHERE id = $1`,
      [tenantId],
    );
    if (!tenant[0]) {
      throw new AppError(ErrorCode.TENANT_NOT_FOUND);
    }

    // Audit 2026-12-03: one definition with the clinic's own Financial tab
    // (`collected-revenue.sql`). It used to sum PAID + PARTIALLY_REFUNDED payments at
    // their FULL amount (a fully refunded payment vanished, a partly refunded one
    // counted in full) beside a refunds figure taken from every payment, so
    // "Total Revenue" was neither gross nor net and total − refunds double-counted.
    //   totalRevenue = gross collections (every captured payment);
    //   refunds      = refunds completed;
    //   netRevenue   = totalRevenue − refunds − gateway fees − platform fees;
    //   periods/charts = collected revenue (captures − refunds completed), Riyadh days.
    const [totals, [t], currencies] = await Promise.all([
      queryCollectedRevenueTotals(this.dataSource, { tenantId, currency: null }),
      this.dataSource.query(
        `SELECT
           COALESCE(SUM(gateway_fee), 0) AS gateway_fees,
           COALESCE(SUM(platform_fee), 0) AS platform_fees,
           COUNT(*) AS successful_payments,
           COALESCE(AVG(amount), 0) AS avg_booking,
           COALESCE(MAX(amount), 0) AS highest_booking,
           COALESCE(MIN(amount), 0) AS lowest_booking,
           (SELECT COUNT(*) FROM payments f
             WHERE f."tenantId" = $1 AND f.purpose = ANY($2) AND f.status = 'FAILED'
               AND f.deleted_at IS NULL) AS failed_payments
         FROM payments
        WHERE "tenantId" = $1 AND purpose = ANY($2) AND deleted_at IS NULL
          AND status IN (${CAPTURED_PAYMENT_STATUSES_SQL})`,
        [tenantId, [...CLINIC_REVENUE_PURPOSES]],
      ),
      // PAY-005: report the currency set so the UI never stamps one symbol on a mixed total.
      this.dataSource.query(
        `SELECT DISTINCT currency FROM payments
          WHERE "tenantId" = $1 AND purpose = ANY($2) AND currency IS NOT NULL
            AND deleted_at IS NULL AND status IN (${CAPTURED_PAYMENT_STATUSES_SQL}) ORDER BY currency`,
        [tenantId, [...CLINIC_REVENUE_PURPOSES]],
      ) as Promise<Array<{ currency: string }>>,
    ]);

    const now = new Date();
    const thisMonthStart = platformMonthStartUtc(now);
    const lastMonthStart = platformMonthStartUtc(new Date(thisMonthStart.getTime() - 86_400_000));
    const nextMonthStart = platformMonthStartUtc(new Date(thisMonthStart.getTime() + 32 * 86_400_000));
    const justBefore = (d: Date) => new Date(d.getTime() - 1);
    const base = { tenantId, currency: null };
    const [thisMonth, lastMonth, daily, monthly] = await Promise.all([
      queryCollectedRevenueNet(this.dataSource, {
        ...base,
        window: { start: thisMonthStart, end: justBefore(nextMonthStart) },
      }),
      queryCollectedRevenueNet(this.dataSource, {
        ...base,
        window: { start: lastMonthStart, end: justBefore(thisMonthStart) },
      }),
      this.collectedBuckets(tenantId, new Date(now.getTime() - 30 * 86_400_000), now, 'YYYY-MM-DD'),
      this.collectedBuckets(
        tenantId,
        platformMonthStartUtc(new Date(thisMonthStart.getTime() - 335 * 86_400_000)),
        now,
        'YYYY-MM',
      ),
    ]);
    const growth = lastMonth > 0 ? round2(((thisMonth - lastMonth) / lastMonth) * 100) : null;
    const gatewayFees = round2(n(t.gateway_fees));
    const platformFees = round2(n(t.platform_fees));

    return {
      tenant: { id: tenant[0].id, name: tenant[0].name },
      totals: {
        totalRevenue: totals.grossCollections,
        netRevenue: fromCents(
          toCents(totals.grossCollections) -
            toCents(totals.refunds.total) -
            toCents(gatewayFees) -
            toCents(platformFees),
        ),
        gatewayFees,
        platformFees,
        refunds: totals.refunds.total,
        successfulPayments: n(t.successful_payments),
        failedPayments: n(t.failed_payments),
        currencies: currencies.map((x) => x.currency),
        averageBooking: round2(n(t.avg_booking)),
        highestBooking: round2(n(t.highest_booking)),
        lowestBooking: round2(n(t.lowest_booking)),
        revenueGrowthPercent: growth,
      },
      daily: daily.map((d) => ({ day: d.bucket, revenue: d.revenue, count: d.count })),
      monthly: monthly.map((m) => ({ month: m.bucket, revenue: m.revenue, count: m.count })),
    };
  }

  /**
   * One clinic's collected revenue per Riyadh day / month in [start, end]: captures −
   * refunds completed (the clinic's own money events); `count` = captures.
   */
  private async collectedBuckets(
    tenantId: string,
    start: Date,
    end: Date,
    format: 'YYYY-MM-DD' | 'YYYY-MM',
  ): Promise<Array<{ bucket: string; revenue: number; count: number }>> {
    const rows: Array<{ bucket: string; sum: string; count: string }> = await this.dataSource.query(
      `SELECT to_char(e.event_at AT TIME ZONE '${PLATFORM_TIME_ZONE}', '${format}') AS bucket,
              COALESCE(SUM(e.signed), 0) AS sum,
              COUNT(*) FILTER (WHERE e.kind = 'COLLECTION') AS count
         FROM ${clinicMoneyEventsSql()}
        WHERE ${EVENT_BRANCH_FILTER_SQL}
        GROUP BY 1 ORDER BY 1`,
      [tenantId, null, start, end, null],
    );
    return rows.map((r) => ({
      bucket: r.bucket,
      revenue: fromCents(toCents(r.sum)),
      count: n(r.count),
    }));
  }

  // ─────────────────────────────── Export ──────────────────────────────── //

  /**
   * Builds a CSV (Excel-native) of the filtered result set, capped for safety. Financial columns
   * only: a clinic's booking details (booking, branch, patient, service) do not leave the platform
   * ledger in a spreadsheet.
   */
  async exportCsv(q: QueryMarketplaceTransactionsDto): Promise<{ filename: string; content: string }> {
    const rows = await this.listTransactions({ ...q, page: 1, limit: 5000 });
    const headers = [
      'Transaction', 'Clinic',
      'Gateway', 'Method', 'Gross', 'Gateway Fee', 'Platform Fee', 'Net',
      'Currency', 'Payment Status', 'Split Status', 'Payout Status',
      'Refund Status', 'Settlement Date', 'Paid At', 'Created At',
      'Purpose', 'Settlement Mode', 'Fee Status', 'Provider Payout',
      'Provider Charge', 'Open Exceptions',
    ];
    const esc = (v: unknown): string => {
      // SEC-05: clinic names are user-controlled — neutralise formulas.
      // Only string values are escaped, so numeric amounts stay numeric.
      const s = v == null ? '' : String(escapeSpreadsheetCell(v));
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = rows.data.map((r) =>
      [
        r.id, r.clinicName,
        r.gateway, r.paymentMethod, r.grossAmount, r.gatewayFee, r.platformFee, r.netAmount,
        r.currency, r.paymentStatus, r.splitStatus, r.payoutStatus, r.refundStatus,
        r.settlementDate, r.paidAt, r.createdAt,
        r.purpose, r.settlementMode, r.feeStatus, r.providerPayoutId,
        r.gatewayPaymentId, r.openExceptions,
      ].map(esc).join(','),
    );
    const content = [headers.join(','), ...lines].join('\n');
    return {
      filename: `marketplace-transactions-${new Date().toISOString().slice(0, 10)}.csv`,
      content,
    };
  }
}
