/**
 * KPI metric registry — the single source of truth that maps each dashboard KPI
 * to the base filter + measure used for its drill-down. One registry drives one
 * parameterized drill-down endpoint, so there is exactly ONE aggregation code
 * path (no duplicated SQL / no 20 near-identical endpoints).
 */
import {
  CAPTURED_PAYMENT_STATUSES,
  COLLECTED_PAYMENT_STATUSES,
} from '../payments/payment-status-sql';

export type MetricKind = 'payments' | 'settlements' | 'subscriptions' | 'clinics';

export type MetricMeasure =
  | 'gross'
  | 'net'
  | 'netAfterRefunds'
  | 'netOfGateway'
  | 'platformFee'
  | 'gatewayFee'
  | 'refunded'
  | 'count'
  | 'avg';

export interface MetricDef {
  label: string;
  kind: MetricKind;
  /** For `payments` kind: the value expression used in summary/charts/breakdowns. */
  measure?: MetricMeasure;
  base?: {
    /**
     * A payment status, or a status GROUP (see `paymentStatusesOf`):
     * `CAPTURED` = PAID + PARTIALLY_REFUNDED + REFUNDED (money that was received),
     * `COLLECTED` = PAID + PARTIALLY_REFUNDED (money still held).
     */
    status?: string;
    settlementStatus?: string;
    /** Restrict to rows with a positive refunded amount. */
    refunded?: boolean;
    /** Constrain `paid_at` to today / current month. */
    period?: 'today' | 'month';
  };
  /**
   * The headline figure is COLLECTED REVENUE in the period: payments captured in
   * the period − refunds COMPLETED in the period (the clinics' rule,
   * `collected-revenue.sql`). The drill-down's transactions are the captures.
   */
  flow?: boolean;
  /** For `settlements` kind. */
  settlementStatuses?: string[];
  /** For `subscriptions` kind. */
  subscriptionScope?: 'active' | 'expired';
}

/**
 * SQL value expression per measure (payments alias `p`). The KPI tiles
 * (`MarketplaceFinanceService.kpis`) use THESE expressions over the SAME status
 * sets, so a tile and its drill-down can never disagree (audit 2026-12-03).
 */
export const MEASURE_SQL: Record<MetricMeasure, string> = {
  gross: 'SUM(p.amount)',
  net: 'SUM(COALESCE(p.net_amount, p.amount))',
  /** What the clinic keeps: net of fees AND of every refund of the payment. */
  netAfterRefunds: 'SUM(COALESCE(p.net_amount, p.amount) - p.refunded_amount)',
  /** Gross minus the gateway fee and minus every refund of the payment. */
  netOfGateway: 'SUM(p.amount - p.refunded_amount - p.gateway_fee)',
  platformFee: 'SUM(p.platform_fee)',
  gatewayFee: 'SUM(p.gateway_fee)',
  refunded: 'SUM(p.refunded_amount)',
  count: 'COUNT(DISTINCT p.id)',
  avg: 'AVG(p.amount)',
};

export const FINANCE_METRICS: Record<string, MetricDef> = {
  // Revenue — period figures follow the clinics' Collected Revenue rule.
  todayRevenue: { label: "Today's Revenue", kind: 'payments', measure: 'gross', flow: true, base: { status: 'CAPTURED', period: 'today' } },
  monthlyRevenue: { label: 'Monthly Revenue', kind: 'payments', measure: 'gross', flow: true, base: { status: 'CAPTURED', period: 'month' } },
  platformRevenue: { label: 'Platform Revenue', kind: 'payments', measure: 'platformFee', base: { status: 'CAPTURED' } },
  clinicRevenue: { label: 'Clinic Revenue', kind: 'payments', measure: 'netAfterRefunds', base: { status: 'CAPTURED' } },
  netRevenue: { label: 'Net Revenue', kind: 'payments', measure: 'netOfGateway', base: { status: 'CAPTURED' } },
  // Fees — charged on every capture, even one refunded later.
  gatewayFees: { label: 'Gateway Fees', kind: 'payments', measure: 'gatewayFee', base: { status: 'CAPTURED' } },
  platformFees: { label: 'Platform Fees', kind: 'payments', measure: 'platformFee', base: { status: 'CAPTURED' } },
  // Transactions
  todayTransactions: { label: "Today's Transactions", kind: 'payments', measure: 'count', base: { status: 'CAPTURED', period: 'today' } },
  failedPayments: { label: 'Failed Payments', kind: 'payments', measure: 'count', base: { status: 'FAILED' } },
  refunds: { label: 'Refunds', kind: 'payments', measure: 'refunded', base: { refunded: true } },
  // Split & settlement — money still held and not yet in a batch.
  moneyWaitingSplit: { label: 'Waiting Split', kind: 'payments', measure: 'net', base: { status: 'COLLECTED', settlementStatus: 'UNSETTLED' } },
  moneyWaitingPayout: { label: 'Waiting Payout', kind: 'settlements', settlementStatuses: ['PENDING', 'PROCESSING'] },
  completedPayouts: { label: 'Completed Payouts', kind: 'settlements', settlementStatuses: ['PAID'] },
  pendingSettlements: { label: 'Pending Settlements', kind: 'settlements', settlementStatuses: ['PENDING', 'PROCESSING'] },
  // Subscription
  activeSubscriptions: { label: 'Active Subscriptions', kind: 'subscriptions', subscriptionScope: 'active' },
  expiredSubscriptions: { label: 'Expired Subscriptions', kind: 'subscriptions', subscriptionScope: 'expired' },
  monthlyRecurringRevenue: { label: 'Monthly Recurring Revenue', kind: 'subscriptions', subscriptionScope: 'active' },
  // Clinics
  totalClinics: { label: 'Total Clinics', kind: 'clinics' },
  averageClinicRevenue: { label: 'Avg Clinic Revenue', kind: 'clinics' },
  // Booking
  averageBookingValue: { label: 'Avg Booking Value', kind: 'payments', measure: 'avg', base: { status: 'CAPTURED' } },
};

/** Status groups a `status` filter may name, besides a single payment status. */
export const PAYMENT_STATUS_GROUPS: Record<string, readonly string[]> = {
  CAPTURED: CAPTURED_PAYMENT_STATUSES,
  COLLECTED: COLLECTED_PAYMENT_STATUSES,
};

/** Resolves a `status` filter (a status, or a group) to the statuses it means. */
export const paymentStatusesOf = (filter: string): readonly string[] =>
  PAYMENT_STATUS_GROUPS[filter] ?? [filter];

export const FINANCE_METRIC_KEYS = Object.keys(FINANCE_METRICS);
