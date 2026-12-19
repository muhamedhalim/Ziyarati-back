import { toCents, fromCents } from '../../common/utils/money.util';
import {
  COLLECTION_CARD_TYPE_SQL,
  COLLECTION_METHOD_SQL,
  toCollections,
  type CollectionRow,
  type Collections,
} from './collection-methods';
import { CAPTURED_PAYMENT_STATUSES_SQL } from './payment-status-sql';
import { CLINIC_REVENUE_PURPOSES } from './payments.constants';

/**
 * THE one definition of the clinic's money events (spec 018, research R2, task
 * T024; docs/FINANCIAL-RULES.md "Gross Collections", "Refunds", "Collected
 * Revenue").
 *
 * A clinic MONEY EVENT is either
 *   + a COLLECTION: a captured clinic payment (PAID / PARTIALLY_REFUNDED /
 *     REFUNDED — `CAPTURED_PAYMENT_STATUSES`; purposes BOOKING / MANUAL; not
 *     soft-deleted) dated `COALESCE(paid_at, created_at)`, or
 *   − a REFUND: a SUCCEEDED refund of such a payment dated by its completion
 *     (`completed_at`; a not-yet-backfilled legacy row falls back to
 *     `created_at`, the same disclosed fallback as the backfill script).
 *
 *   Gross Collections   = Σ collections            (before refunds)
 *   Refunds             = Σ refunds, split SALES / COLLECTION_REVERSAL / PREPAYMENT
 *   Collected Revenue   = Gross Collections − Refunds   (may be negative)
 *
 * A refund reduces the period it COMPLETES in; the period of the original
 * payment never changes (Q1), so a closed month is never rewritten.
 *
 * The branch of an event is `COALESCE(payment.branchId, appointment.branchId)`;
 * a payment with neither is "unattributed" (visible to clinic-wide callers only).
 *
 * Every clinic consumer — the analytics KPIs, daily/monthly reports, staff
 * performance, the revenue targets and the Financial tab — reads THIS module, so
 * two screens can never disagree about collected revenue. The per-payment
 * `NET_COLLECTED_SQL` stays only for `syncInvoiceBalance`, which needs a
 * per-payment net. Platform money (add-ons, billing upgrades, subscriptions) is
 * out of scope by purpose, as before (OD-1).
 *
 * Parameter convention of every statement built here:
 *   $1 tenant · $2 currency · $3 window start (NULL = unbounded) ·
 *   $4 window end, inclusive (NULL = unbounded) · $5 branch ids (NULL = every
 *   branch incl. unattributed; an array = only those branches — an EMPTY array
 *   matches nothing, so a scope with no branches fails closed by construction).
 */

export const REFUND_CLASS = {
  /** Reduces the value of a recognised sale: reduces collected revenue AND operating profit. */
  SALES: 'SALES',
  /** Money returned while the invoice was not fully paid (still owed): collected revenue only. */
  COLLECTION_REVERSAL: 'COLLECTION_REVERSAL',
  /** A refund with no recognised sale behind it: collected revenue only. */
  PREPAYMENT: 'PREPAYMENT',
} as const;
export type RefundClass = (typeof REFUND_CLASS)[keyof typeof REFUND_CLASS];

/**
 * The refund classification as a pure predicate (OD-12). The SQL twin below
 * ({@link REFUND_CLASS_SQL}) MUST agree with it — the real-data spec cross-checks
 * both on the same rows.
 *
 *  1. `invoice_effect = RETURN` → COLLECTION_REVERSAL (either kind of link);
 *  2. otherwise a refund linked to a recognised visit sale, or to an issued
 *     non-visit invoice (their sales are in Net Sales, so their refunds must
 *     reduce operating profit — C18) → SALES;
 *  3. everything else → PREPAYMENT.
 *
 * A legacy NULL `invoice_effect` is treated as CREDIT (plan §11).
 */
export function classifyRefund(input: {
  invoiceEffect: 'CREDIT' | 'RETURN' | null | undefined;
  hasRecognisedVisitSale: boolean;
  hasIssuedNonVisitInvoice: boolean;
}): RefundClass {
  if (input.invoiceEffect === 'RETURN') return REFUND_CLASS.COLLECTION_REVERSAL;
  if (input.hasRecognisedVisitSale || input.hasIssuedNonVisitInvoice) {
    return REFUND_CLASS.SALES;
  }
  return REFUND_CLASS.PREPAYMENT;
}

/**
 * SQL twin of {@link classifyRefund}. Needs `r` (refunds), `p` (its payment),
 * `inv` (the payment's invoice, LEFT JOINed).
 */
export const REFUND_CLASS_SQL = `CASE
    WHEN r."invoice_effect" = 'RETURN' THEN '${REFUND_CLASS.COLLECTION_REVERSAL}'
    WHEN EXISTS (SELECT 1 FROM "consultation_sales" cs
                  WHERE cs."tenantId" = r."tenantId" AND cs."appointmentId" = p."appointmentId")
      OR (inv."id" IS NOT NULL AND inv."appointmentId" IS NULL
          AND inv."source" = 'MANUAL' AND inv."status" <> 'DRAFT')
    THEN '${REFUND_CLASS.SALES}'
    ELSE '${REFUND_CLASS.PREPAYMENT}' END`;

const CLINIC_PURPOSES_SQL = CLINIC_REVENUE_PURPOSES.map((x) => `'${x}'`).join(
  ', ',
);

export interface MoneyEventsOptions {
  /**
   * `'='` (default): events in the reporting currency ($2). `'<>'`: the events
   * EXCLUDED from the figures because they are in another currency, which the
   * report discloses instead of converting (FR-A021).
   */
  currency?: '=' | '<>';
  /**
   * Super-admin reporting only: every tenant's events. `$1` must then be NULL
   * (it stays typed in the SQL so the parameter list keeps its shape). Clinic
   * callers never set this — their statement is unchanged.
   */
  allTenants?: boolean;
  /**
   * Which payment purposes are money events. Default: the clinic's own money
   * (BOOKING / MANUAL). The platform's income report passes ADDON /
   * BILLING_UPGRADE — the SAME dating and refund rule, a different purpose set.
   */
  purposes?: readonly string[];
  /** `true`: the window end ($4) is EXCLUSIVE (half-open windows of the platform dashboard). */
  endExclusive?: boolean;
}

/**
 * The money events as a subquery (`FROM (…) e`). Columns:
 *   `payment_id`, `event_at`, `kind` ('COLLECTION' | 'REFUND'), `signed`
 *   (+amount / −amount), `gross` (amount for a collection, else 0), `refund`
 *   (amount for a refund, else 0), `refund_class` (NULL for a collection),
 *   `currency`, `branch_id`, `staff_id` (the visit's practitioner).
 *
 * The window predicate is written per leg as `paid_at BETWEEN … OR (paid_at IS
 * NULL AND created_at BETWEEN …)` so the partial indexes
 * `IDX_payments_clinic_money_events` / `IDX_refunds_completed_at` stay usable
 * for normal rows; rows without the stamp are legacy and fall back to
 * `created_at` rather than silently vanishing.
 */
export function clinicMoneyEventsSql(options: MoneyEventsOptions = {}): string {
  // `$2` NULL = every currency (callers that have not resolved a reporting currency).
  const currencySql =
    options.currency === '<>'
      ? 'p."currency" <> $2::text'
      : '($2::text IS NULL OR p."currency" = $2::text)';
  const purposesSql = options.purposes
    ? options.purposes.map((x) => `'${x.replace(/'/g, "''")}'`).join(', ')
    : CLINIC_PURPOSES_SQL;
  const paymentTenantSql = options.allTenants
    ? '$1::uuid IS NULL'
    : 'p."tenantId" = $1';
  const refundTenantSql = options.allTenants
    ? '$1::uuid IS NULL'
    : 'r."tenantId" = $1';
  const lt = options.endExclusive ? '<' : '<=';
  return `(
    SELECT p."id" AS payment_id,
           COALESCE(p."paid_at", p."created_at") AS event_at,
           'COLLECTION'::text AS kind,
           p."amount" AS signed,
           p."amount" AS gross,
           0::numeric AS refund,
           NULL::text AS refund_class,
           p."currency" AS currency,
           COALESCE(p."branchId", a."branchId") AS branch_id,
           a."staffId" AS staff_id
      FROM "payments" p
      LEFT JOIN "appointments" a ON a."id" = p."appointmentId"
     WHERE ${paymentTenantSql}
       AND p."deleted_at" IS NULL
       AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
       AND p."purpose" IN (${purposesSql})
       AND ${currencySql}
       AND (($3::timestamptz IS NULL AND $4::timestamptz IS NULL)
         OR (p."paid_at" >= COALESCE($3::timestamptz, '-infinity') AND p."paid_at" ${lt} COALESCE($4::timestamptz, 'infinity'))
         OR (p."paid_at" IS NULL
             AND p."created_at" >= COALESCE($3::timestamptz, '-infinity')
             AND p."created_at" ${lt} COALESCE($4::timestamptz, 'infinity')))
    UNION ALL
    SELECT p."id",
           COALESCE(r."completed_at", r."created_at"),
           'REFUND'::text,
           -r."amount",
           0::numeric,
           r."amount",
           ${REFUND_CLASS_SQL},
           p."currency",
           COALESCE(p."branchId", a."branchId"),
           a."staffId"
      FROM "refunds" r
      JOIN "payments" p ON p."id" = r."paymentId" AND p."tenantId" = r."tenantId"
      LEFT JOIN "appointments" a ON a."id" = p."appointmentId"
      LEFT JOIN "invoices" inv ON inv."id" = p."invoiceId" AND inv."tenantId" = p."tenantId"
     WHERE ${refundTenantSql}
       AND r."status" = 'SUCCEEDED'
       AND p."deleted_at" IS NULL
       AND p."purpose" IN (${purposesSql})
       AND ${currencySql}
       AND (($3::timestamptz IS NULL AND $4::timestamptz IS NULL)
         OR (r."completed_at" >= COALESCE($3::timestamptz, '-infinity') AND r."completed_at" ${lt} COALESCE($4::timestamptz, 'infinity'))
         OR (r."completed_at" IS NULL
             AND r."created_at" >= COALESCE($3::timestamptz, '-infinity')
             AND r."created_at" ${lt} COALESCE($4::timestamptz, 'infinity')))
  ) e`;
}

/** Branch scope ($5) applied to the events alias `e`. */
export const EVENT_BRANCH_FILTER_SQL = `($5::uuid[] IS NULL OR e.branch_id = ANY($5::uuid[]))`;

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager, a repository. */
export interface MoneyDb {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export interface CollectedRevenueArgs {
  tenantId: string;
  /** The reporting currency; NULL = every currency (legacy callers that have not resolved one). */
  currency: string | null;
  /** Inclusive window; omit (or NULL both ends) for all time. */
  window?: { start: Date; end: Date } | null;
  /** NULL/undefined = every branch incl. unattributed; an array = only those (empty = nothing). */
  branchIds?: readonly string[] | null;
}

function params(a: CollectedRevenueArgs): unknown[] {
  return [
    a.tenantId,
    a.currency,
    a.window?.start ?? null,
    a.window?.end ?? null,
    a.branchIds == null ? null : [...a.branchIds],
  ];
}

export interface CollectedRevenueTotals {
  /** Σ captured clinic payments in the window, before refunds. */
  grossCollections: number;
  refunds: {
    total: number;
    sales: number;
    collectionReversal: number;
    prepayment: number;
  };
  /** grossCollections − refunds.total (may be negative). */
  collectedRevenue: number;
}

const rowCents = (v: unknown): number => toCents(v == null ? 0 : (v as string));

/**
 * Gross collections, refunds (three-way split) and collected revenue in ONE
 * statement — so the pieces always add up.
 */
export async function queryCollectedRevenueTotals(
  db: MoneyDb,
  args: CollectedRevenueArgs,
): Promise<CollectedRevenueTotals> {
  const [row]: Array<Record<string, string | null>> = await db.query(
    `SELECT COALESCE(SUM(e.gross), 0) AS gross,
            COALESCE(SUM(e.refund), 0) AS refunds,
            COALESCE(SUM(e.refund) FILTER (WHERE e.refund_class = '${REFUND_CLASS.SALES}'), 0) AS r_sales,
            COALESCE(SUM(e.refund) FILTER (WHERE e.refund_class = '${REFUND_CLASS.COLLECTION_REVERSAL}'), 0) AS r_reversal,
            COALESCE(SUM(e.refund) FILTER (WHERE e.refund_class = '${REFUND_CLASS.PREPAYMENT}'), 0) AS r_prepayment
       FROM ${clinicMoneyEventsSql()}
      WHERE ${EVENT_BRANCH_FILTER_SQL}`,
    params(args),
  );
  const gross = rowCents(row.gross);
  const refunds = rowCents(row.refunds);
  return {
    grossCollections: fromCents(gross),
    refunds: {
      total: fromCents(refunds),
      sales: fromCents(rowCents(row.r_sales)),
      collectionReversal: fromCents(rowCents(row.r_reversal)),
      prepayment: fromCents(rowCents(row.r_prepayment)),
    },
    collectedRevenue: fromCents(gross - refunds),
  };
}

/**
 * Gross collections per payment method. The same events and filter as
 * {@link queryCollectedRevenueTotals}, so the lines add up to its `grossCollections`.
 */
export async function queryCollectionsByMethod(
  db: MoneyDb,
  args: CollectedRevenueArgs,
): Promise<Collections> {
  const rows: CollectionRow[] = await db.query(
    `SELECT ${COLLECTION_METHOD_SQL} AS method,
            ${COLLECTION_CARD_TYPE_SQL} AS card_type,
            SUM(e.gross) AS amount,
            COUNT(*)::int AS n
       FROM ${clinicMoneyEventsSql()}
       JOIN "payments" p ON p."id" = e.payment_id AND p."tenantId" = $1
      WHERE e.kind = 'COLLECTION' AND ${EVENT_BRANCH_FILTER_SQL}
      GROUP BY 1, 2`,
    params(args),
  );
  return toCollections(rows);
}

/** Collected revenue (collections − refunds) in the window — the one number most consumers need. */
export async function queryCollectedRevenueNet(
  db: MoneyDb,
  args: CollectedRevenueArgs,
): Promise<number> {
  const [row]: Array<{ sum: string | null }> = await db.query(
    `SELECT COALESCE(SUM(e.signed), 0) AS sum
       FROM ${clinicMoneyEventsSql()}
      WHERE ${EVENT_BRANCH_FILTER_SQL}`,
    params(args),
  );
  return fromCents(rowCents(row.sum));
}

/**
 * Collected revenue per bucket. `bucketSql` is a TRUSTED SQL expression over
 * `e.event_at` (e.g. `to_char(e.event_at AT TIME ZONE 'Asia/Riyadh', 'YYYY-MM')`),
 * never user input.
 */
export async function queryCollectedRevenueBuckets(
  db: MoneyDb,
  args: CollectedRevenueArgs,
  bucketSql: string,
): Promise<Array<{ bucket: string; sum: number }>> {
  const rows: Array<{ bucket: string; sum: string }> = await db.query(
    `SELECT ${bucketSql} AS bucket, COALESCE(SUM(e.signed), 0) AS sum
       FROM ${clinicMoneyEventsSql()}
      WHERE ${EVENT_BRANCH_FILTER_SQL}
      GROUP BY 1
      ORDER BY 1`,
    params(args),
  );
  return rows.map((r) => ({
    bucket: r.bucket,
    sum: fromCents(rowCents(r.sum)),
  }));
}

/** Collected revenue per practitioner of the paid visit (events with no visit practitioner are not attributable). */
export async function queryCollectedRevenueByStaff(
  db: MoneyDb,
  args: CollectedRevenueArgs,
): Promise<Array<{ staffId: string; revenue: number }>> {
  const rows: Array<{ staff_id: string; sum: string }> = await db.query(
    `SELECT e.staff_id AS staff_id, COALESCE(SUM(e.signed), 0) AS sum
       FROM ${clinicMoneyEventsSql()}
      WHERE e.staff_id IS NOT NULL AND ${EVENT_BRANCH_FILTER_SQL}
      GROUP BY e.staff_id`,
    params(args),
  );
  return rows.map((r) => ({
    staffId: r.staff_id,
    revenue: fromCents(rowCents(r.sum)),
  }));
}

/**
 * The money EXCLUDED from the figures because it is in a currency other than
 * `args.currency` (FR-A021): the number of such collections and their net
 * (collections − refunds). Disclosed, never converted.
 */
export async function queryOtherCurrencyCollected(
  db: MoneyDb,
  args: CollectedRevenueArgs,
): Promise<{ count: number; amount: number }> {
  const [row]: Array<{ count: string; sum: string }> = await db.query(
    `SELECT COUNT(*) FILTER (WHERE e.kind = 'COLLECTION') AS count,
            COALESCE(SUM(e.signed), 0) AS sum
       FROM ${clinicMoneyEventsSql({ currency: '<>' })}
      WHERE ${EVENT_BRANCH_FILTER_SQL}`,
    params(args),
  );
  return { count: Number(row.count), amount: fromCents(rowCents(row.sum)) };
}

// ─────────────────────── Super-admin (all tenants) ─────────────────────── //

/**
 * The SAME money events across every tenant, for the super-admin reports
 * (`/platform/dashboard`, `/platform/finance`). Parameter convention:
 *   $1 NULL (no tenant) · $2 currency or NULL (every currency) ·
 *   $3 window start · $4 window end, EXCLUSIVE (half-open windows).
 * `purposes` defaults to the clinics' money; the platform's own income passes
 * `PLATFORM_REVENUE_PURPOSES`. A refund counts in the window it COMPLETES in,
 * exactly as on every clinic screen, so a closed period never changes.
 */
export function platformMoneyEventsSql(purposes?: readonly string[]): string {
  return clinicMoneyEventsSql({
    allTenants: true,
    purposes,
    endExclusive: true,
  });
}

export interface PlatformCollectedRow {
  currency: string;
  /** Σ captured payments in the window (before refunds). */
  grossCollections: number;
  /** Σ refunds COMPLETED in the window. */
  refunds: number;
  /** grossCollections − refunds (may be negative). */
  collectedRevenue: number;
  /** Number of captured payments in the window. */
  collections: number;
}

/** Gross, refunds and collected revenue per currency, every tenant, one statement. Never converted. */
export async function queryPlatformCollectedByCurrency(
  db: MoneyDb,
  args: {
    window: { start: Date; end: Date } | null;
    purposes?: readonly string[];
  },
): Promise<PlatformCollectedRow[]> {
  const rows: Array<{
    currency: string;
    gross: string;
    refunds: string;
    collections: string;
  }> = await db.query(
    `SELECT e.currency AS currency,
            COALESCE(SUM(e.gross), 0) AS gross,
            COALESCE(SUM(e.refund), 0) AS refunds,
            COUNT(*) FILTER (WHERE e.kind = 'COLLECTION') AS collections
       FROM ${platformMoneyEventsSql(args.purposes)}
      WHERE e.currency IS NOT NULL
      GROUP BY e.currency
      ORDER BY e.currency`,
    [null, null, args.window?.start ?? null, args.window?.end ?? null],
  );
  return rows.map((r) => {
    const gross = rowCents(r.gross);
    const refunds = rowCents(r.refunds);
    return {
      currency: r.currency,
      grossCollections: fromCents(gross),
      refunds: fromCents(refunds),
      collectedRevenue: fromCents(gross - refunds),
      collections: Number(r.collections),
    };
  });
}

export interface CollectedRevenueGroupRow {
  /** NULL = events with no such attribute (no branch, no visit practitioner). */
  key: string | null;
  grossCollections: number;
  refunds: number;
  collectedRevenue: number;
}

/**
 * Gross collections, refunds and collected revenue per group, in ONE statement.
 * `keySql` is a TRUSTED SQL expression over the events alias `e` (`e.branch_id`,
 * `e.staff_id`, or a `to_char(e.event_at AT TIME ZONE …)` bucket) — never user
 * input. A NULL key is the "unattributed" group. Σ groups = the totals.
 */
export async function queryCollectedRevenueGrouped(
  db: MoneyDb,
  args: CollectedRevenueArgs,
  keySql: string,
): Promise<CollectedRevenueGroupRow[]> {
  const rows: Array<{
    key: string | null;
    gross: string;
    refunds: string;
  }> = await db.query(
    `SELECT (${keySql})::text AS key,
            COALESCE(SUM(e.gross), 0) AS gross,
            COALESCE(SUM(e.refund), 0) AS refunds
       FROM ${clinicMoneyEventsSql()}
      WHERE ${EVENT_BRANCH_FILTER_SQL}
      GROUP BY 1
      ORDER BY 1 NULLS LAST`,
    params(args),
  );
  return rows.map((r) => {
    const gross = rowCents(r.gross);
    const refunds = rowCents(r.refunds);
    return {
      key: r.key,
      grossCollections: fromCents(gross),
      refunds: fromCents(refunds),
      collectedRevenue: fromCents(gross - refunds),
    };
  });
}
