import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { fromCents, round2, toCents } from '../../common/utils/money.util';
import { allocateVisitLines } from './sale-line-allocation';
import {
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
  NET_COLLECTED_SQL,
} from '../payments/payment-status-sql';
import {
  COUNTER_PAYMENT_GATEWAY,
  PAYMENT_PURPOSE,
  isUuid,
} from '../payments/payments.constants';
import { queryCollectedRevenueNet } from '../payments/collected-revenue.sql';
import {
  querySalesBreakdown,
  querySalesFigures,
  type SalesDimension,
  type SalesFigureRow,
  type SalesFigures,
  type SalesGranularity as FinanceGranularity,
  type SalesScope,
} from './sales-figures.sql';
import { CONSULTATION_SALE_SOURCE_COMPLETED } from '../../entities/Calendar&Appointments/ConsultationSale';

/** How a sales trend is bucketed. Buckets are CLINIC-LOCAL calendar days / ISO weeks (Mon) / months. */
export type SalesGranularity = 'day' | 'week' | 'month';

export interface SalesBucketRow {
  /** `YYYY-MM-DD` — the bucket's first (clinic-local) day. */
  bucket: string;
  sales: number;
  /** Number of sales (completed visits) in the bucket. */
  consultations: number;
}

export interface SalesTotals {
  /** Value sold: sum of the sales' approved prices. */
  sales: number;
  /** Number of sales (completed visits with a positive value). */
  consultations: number;
}

/** `[start, end]` instants, both inclusive, as produced by `dayRangeInZone`. */
export interface SalesWindow {
  start: Date;
  end: Date;
}

/** One row of a "sales by …" table. `id`/`name` are null for the bucket with no doctor / no service. */
export interface SalesBreakdownRow extends SalesTotals {
  id: string | null;
  name: string | null;
}

/** Outstanding value of the window's sales (sale − collected for it). Insured visits are not "unpaid". */
export interface UnpaidTotals {
  amount: number;
  visits: number;
}

/** How the window's sales stand against the money collected FOR them. */
export interface SalesCollection {
  /** Collected (net of refunds) against these sales, capped at each sale's value. */
  collected: number;
  /** Sales whose value has been fully collected. */
  fullyPaid: number;
}

/** A sales table keyed by a payment axis (method or status). */
export interface SalesByKeyRow extends SalesTotals {
  key: string;
}

/**
 * THE single source of truth for "Sales" (decision D1/D4, 2026-11-08).
 *
 * SALES — the value of services sold: one `consultation_sales` row per visit
 * completed with a positive price, written once by
 * `AppointmentsService.changeStatus(→ COMPLETED)` at the price approved at
 * booking (`appointments.total_amount`, an offer price when one was active).
 * Dated by `recognized_at` (completion). Independent of payment: a sold visit
 * that is unpaid, partly paid, paid in cash or paid via Tap is the SAME sale.
 *
 * COLLECTED (REVENUE) — captured clinic payments minus refunds, from `payments`
 * and `refunds` under the ONE authority `payments/collected-revenue.sql`
 * (spec 018): a payment counts on `COALESCE(paid_at, created_at)`, a refund on
 * the instant it COMPLETED, branch = the payment's, else its visit's.
 *
 * The payment METHOD and STATUS are attributes of a sale (`byPaymentMethod`,
 * `byPaymentStatus`), never a separate source of sales — so cash and Tap can
 * never disagree about what was sold.
 *
 * NET SALES is not implemented: `original_amount` on the ledger and the
 * refund ledger are kept so it can be added later without touching this.
 */
@Injectable()
export class ConsultationSalesService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * The ONE currency every Sales figure is summed in (amounts in different
   * currencies are never added): the configured currency unless the clinic has
   * sales but none in it, in which case the currency with the most.
   */
  async resolveCurrency(
    tenantId: string,
    configuredCurrency: string,
  ): Promise<string> {
    const rows: { currency: string; n: string }[] = await this.dataSource.query(
      `SELECT cs."currency", COUNT(*)::text AS n
         ${SALES_FROM}
        WHERE ${SALES_BASE}
        GROUP BY cs."currency"`,
      [tenantId],
    );
    if (
      rows.length === 0 ||
      rows.some((r) => r.currency === configuredCurrency)
    ) {
      return configuredCurrency;
    }
    return [...rows].sort(
      (a, b) =>
        Number(b.n) - Number(a.n) || a.currency.localeCompare(b.currency),
    )[0].currency;
  }

  /** Sales per clinic-local day / week / month that has any, ordered by bucket. */
  async trend(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
    tz: string,
    granularity: SalesGranularity,
  ): Promise<SalesBucketRow[]> {
    const local = `(cs."recognized_at" AT TIME ZONE $5)`;
    const bucket =
      granularity === 'day'
        ? `to_char(${local}, 'YYYY-MM-DD')`
        : `to_char(date_trunc('${granularity}', ${local}), 'YYYY-MM-DD')`;
    const rows: { bucket: string; sales: string; consultations: string }[] =
      await this.dataSource.query(
        `SELECT ${bucket} AS bucket,
                COALESCE(SUM(cs."amount"), 0) AS sales,
                COUNT(*) AS consultations
           ${SALES_FROM}
          WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
            AND ($6::uuid IS NULL OR cs."branchId" = $6::uuid)
          GROUP BY 1
          ORDER BY 1`,
        [tenantId, currency, win.start, win.end, tz, branchId ?? null],
      );
    return rows.map((r) => ({
      bucket: r.bucket,
      sales: round2(Number(r.sales)),
      consultations: Number(r.consultations),
    }));
  }

  /** Total value sold and number of sales in the window. */
  async totals(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesTotals> {
    return querySalesTotals(this.dataSource, tenantId, branchId, currency, win);
  }

  /**
   * Gross Sales, Discounts, Net Sales and the non-visit part for a scope — ONE
   * statement (spec 018, R6; `sales-figures.sql`). Distinct from {@link totals}
   * (the Sales Trend, visits only, unchanged): this one also counts issued
   * manual invoices and their voids, and carries the pre-promotion value.
   */
  salesTotals(scope: SalesScope): Promise<SalesFigures> {
    return querySalesFigures(this.dataSource, scope);
  }

  /**
   * The same figures by branch / doctor / service / channel / period, ONE
   * statement. A NULL key is the "unattributed" bucket; Σ rows = {@link salesTotals}.
   */
  salesBreakdown(
    scope: SalesScope,
    dimension: SalesDimension,
    options: { granularity?: FinanceGranularity; timezone?: string } = {},
  ): Promise<SalesFigureRow[]> {
    return querySalesBreakdown(this.dataSource, scope, dimension, options);
  }

  /** Sales left out of the totals because they are in another currency (FR-A021). */
  otherCurrency(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<{ count: number; amount: number }> {
    return querySalesOtherCurrency(
      this.dataSource,
      tenantId,
      branchId,
      currency,
      win,
    );
  }

  /** Sales grouped by branch (only branches that have any). */
  byBranch(
    tenantId: string,
    branchIds: string[] | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<Map<string, SalesTotals>> {
    return querySalesByBranch(
      this.dataSource,
      tenantId,
      branchIds,
      currency,
      win,
    );
  }

  /** Sales grouped by the booking channel the visit came from. */
  byChannel(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<Map<string, SalesTotals>> {
    return querySalesByChannel(
      this.dataSource,
      tenantId,
      branchId,
      currency,
      win,
    );
  }

  /** Sales grouped by the doctor of the visit; `id: null` = no provider. Highest first. */
  async byStaff(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesBreakdownRow[]> {
    return this.breakdown(
      `SELECT cs."staff_id" AS id,
              MAX(u."full_name") AS name,
              COALESCE(SUM(cs."amount"), 0) AS sales, COUNT(*) AS consultations
         ${SALES_FROM}
         LEFT JOIN "staff_profiles" sp ON sp."id" = cs."staff_id"
         LEFT JOIN "users" u ON u."id" = sp."user_id"
        WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
          AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)
        GROUP BY cs."staff_id"
        ORDER BY 3 DESC, 1 NULLS LAST`,
      [tenantId, currency, win.start, win.end, branchId ?? null],
    );
  }

  /**
   * Sales grouped by service. A visit with several services is split across
   * them in proportion to each line's price snapshot, so the rows add up to the
   * total (within a cent of rounding); a visit with no service lines is `id: null`.
   * `consultations` counts the sales that include the service.
   */
  async byService(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesBreakdownRow[]> {
    return this.breakdown(
      `WITH sale AS (
         SELECT cs."id" AS sale_id, cs."appointmentId" AS appointment_id, cs."amount" AS amount
           ${SALES_FROM}
          WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
            AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)
       ), lines AS (
         SELECT v.sale_id, v.amount, aps."serviceId" AS service_id, aps."price" AS price,
                SUM(aps."price") OVER (PARTITION BY v.sale_id) AS price_sum,
                COUNT(*)         OVER (PARTITION BY v.sale_id) AS line_count
           FROM sale v
           LEFT JOIN "appointment_services" aps ON aps."appointmentId" = v.appointment_id
       )
       SELECT l.service_id AS id, MAX(sv."name") AS name,
              COALESCE(SUM(CASE
                WHEN l.service_id IS NULL THEN l.amount
                WHEN l.price_sum > 0 THEN l.amount * l.price / l.price_sum
                ELSE l.amount / l.line_count
              END), 0) AS sales,
              COUNT(DISTINCT l.sale_id) AS consultations
         FROM lines l
         LEFT JOIN "services" sv ON sv."id" = l.service_id
        GROUP BY l.service_id
        ORDER BY 3 DESC, 1 NULLS LAST`,
      [tenantId, currency, win.start, win.end, branchId ?? null],
    );
  }

  /**
   * Sales by how they were collected: `counter:cash` / `counter:card` /
   * `counter:bank_transfer`, `tap` (or another online gateway), `insurance`,
   * or `unpaid`. The value is always the SALE value — the method is only an
   * attribute, so cash and Tap sales of the same service add up identically.
   *
   * A sale paid with several methods (a split, or instalments) is divided among
   * them in proportion to the money each took, so the rows still add up to the
   * sales total and nothing is counted twice; `consultations` counts the sales
   * each method took part in.
   */
  async byPaymentMethod(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesByKeyRow[]> {
    const rows: { key: string; sales: string; consultations: string }[] =
      await this.dataSource.query(
        `SELECT COALESCE(m.method,
                  CASE WHEN a."payment_status" = 'INSURANCE' THEN 'insurance' ELSE 'unpaid' END) AS key,
                COALESCE(SUM(COALESCE(m.value, cs."amount")), 0) AS sales,
                COUNT(*) AS consultations
           ${SALES_FROM}
           JOIN "appointments" a ON a."id" = cs."appointmentId"
           ${SALE_METHOD_JOIN}
          WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
            AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)
            AND (m.value IS NULL OR m.value > 0)
          GROUP BY 1
          ORDER BY 2 DESC, 1`,
        [tenantId, currency, win.start, win.end, branchId ?? null],
      );
    return rows.map((r) => ({
      key: r.key,
      sales: round2(Number(r.sales)),
      consultations: Number(r.consultations),
    }));
  }

  /**
   * Sales by collection status, computed from the payments themselves:
   * PAID (fully collected), PARTIALLY_PAID, UNPAID, INSURANCE, REFUNDED
   * (a payment was refunded and the sale is no longer fully held).
   */
  async byPaymentStatus(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesByKeyRow[]> {
    return this.byKey(
      SALE_PAYMENT_STATUS_SQL,
      tenantId,
      branchId,
      currency,
      win,
    );
  }

  /** How much of the window's sales has been collected, and how many are fully paid. */
  async collection(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesCollection> {
    const [row]: { collected: string; fully_paid: string }[] =
      await this.dataSource.query(
        `SELECT COALESCE(SUM(LEAST(col.net, cs."amount")), 0) AS collected,
                COUNT(*) FILTER (WHERE col.net >= cs."amount") AS fully_paid
           ${SALES_FROM}
           ${SALE_COLLECTION_JOIN}
          WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
            AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)`,
        [tenantId, currency, win.start, win.end, branchId ?? null],
      );
    return {
      collected: round2(Number(row.collected)),
      fullyPaid: Number(row.fully_paid),
    };
  }

  /**
   * Remaining balance of the window's sales: `sale − collected for it`, for
   * every sale not fully collected. An insured visit is not unpaid (it is
   * settled outside the clinic counter). Never part of any Sales total.
   */
  async unpaid(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<UnpaidTotals> {
    return queryUnpaid(this.dataSource, tenantId, branchId, currency, win);
  }

  /**
   * Money COLLECTED in the window (Revenue) under the one collected rule —
   * by when the money was taken, not by when the visit was sold. Matches the
   * Overview "Revenue" KPI and the revenue target for the same window.
   */
  async collected(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<number> {
    return queryCollectedRevenue(
      this.dataSource,
      tenantId,
      branchId,
      currency,
      win,
    );
  }

  private async byKey(
    keySql: string,
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesByKeyRow[]> {
    const rows: { key: string; sales: string; consultations: string }[] =
      await this.dataSource.query(
        `SELECT ${keySql} AS key,
                COALESCE(SUM(cs."amount"), 0) AS sales, COUNT(*) AS consultations
           ${SALES_FROM}
           JOIN "appointments" a ON a."id" = cs."appointmentId"
           ${SALE_COLLECTION_JOIN}
           ${SALE_INVOICE_JOIN}
          WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
            AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)
          GROUP BY 1
          ORDER BY 2 DESC, 1`,
        [tenantId, currency, win.start, win.end, branchId ?? null],
      );
    return rows.map((r) => ({
      key: r.key,
      sales: round2(Number(r.sales)),
      consultations: Number(r.consultations),
    }));
  }

  private async breakdown(
    sql: string,
    params: unknown[],
  ): Promise<SalesBreakdownRow[]> {
    const rows: {
      id: string | null;
      name: string | null;
      sales: string;
      consultations: string;
    }[] = await this.dataSource.query(sql, params);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      sales: round2(Number(r.sales)),
      consultations: Number(r.consultations),
    }));
  }
}

// ─────────────────────────────────────────────────────────────────────────── //
// The ledger SQL, as plain functions over anything that can `query()`, so
// `AnalyticsAggregationService` reads the SAME SQL through its own manager
// instead of a second copy. "What is a sale" is defined exactly once, here.
// Parameter convention: $1 tenant, $2 currency, $3/$4 window.
// ─────────────────────────────────────────────────────────────────────────── //

/** The Sales ledger. */
const SALES_FROM = `FROM "consultation_sales" cs`;

/** Tenant ($1) scope of the ledger. */
const SALES_BASE = `cs."tenantId" = $1`;

/** Currency ($2) + recognition window ($3..$4). */
const SALES_IN_WINDOW = `cs."currency" = $2 AND cs."recognized_at" BETWEEN $3 AND $4`;

/** The captured consultation payments (`p`) of the sale `cs`. */
const SALE_PAYMENTS = `FROM "payments" p
     WHERE p."tenantId" = cs."tenantId"
       AND p."appointmentId" = cs."appointmentId"
       AND p."deleted_at" IS NULL
       AND p."purpose" = '${PAYMENT_PURPOSE.BOOKING}'
       AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})`;

/**
 * Per sale (`cs`): the money collected FOR its visit — net of refunds, every
 * captured consultation payment (cash counter or online) — and whether any was
 * refunded. Read-only attribute of the sale.
 */
const SALE_COLLECTION_JOIN = `LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(CASE WHEN p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
                             THEN ${NET_COLLECTED_SQL} ELSE 0 END), 0) AS net,
           BOOL_OR(p."refunded_amount" > 0) AS refunded
      ${SALE_PAYMENTS}
  ) col ON true`;

/**
 * Per sale (`cs`): one row per payment method that took money for it, with that
 * method's share (`value`) of the sale amount. No row when nothing was taken.
 *
 * The share is weighted by what each method TOOK. A refund that gave a sale back
 * does not move the sale to another method (refunds are reported on their own);
 * only money returned while still owed (`RETURN`) stops counting for its method.
 * If all of it went back, the first method keeps the sale.
 */
const SALE_METHOD_JOIN = `LEFT JOIN LATERAL (
    SELECT g.method,
           CASE WHEN SUM(g.basis) OVER () > 0
                THEN cs."amount" * g.basis / SUM(g.basis) OVER ()
                WHEN ROW_NUMBER() OVER (ORDER BY g.first_paid ASC NULLS LAST, g.method) = 1
                THEN cs."amount"
                ELSE 0 END AS value
      FROM (
        SELECT CASE WHEN p."gateway" = '${COUNTER_PAYMENT_GATEWAY}'
                    THEN '${COUNTER_PAYMENT_GATEWAY}:' || COALESCE(p."payment_method", 'cash')
                    ELSE LOWER(COALESCE(p."gateway", 'online')) END AS method,
               SUM(p."amount" - COALESCE((SELECT SUM(r."amount") FROM "refunds" r
                                           WHERE r."paymentId" = p."id"
                                             AND r."status" = 'SUCCEEDED'
                                             AND r."invoice_effect" = 'RETURN'), 0)) AS basis,
               MIN(p."paid_at") AS first_paid
          ${SALE_PAYMENTS}
         GROUP BY 1
      ) g
  ) m ON true`;

/**
 * The visit's LIVE invoice (non-manual, non-void) — at most one (the partial
 * unique index `UQ_invoices_appointment_live`). Its stored collection state is
 * the sale's collection state (spec 018, R4 / T039): the balance rule lives in
 * `syncInvoiceBalance` and is never re-derived here.
 */
const SALE_INVOICE_JOIN = `LEFT JOIN "invoices" inv
    ON inv."tenantId" = cs."tenantId" AND inv."appointmentId" = cs."appointmentId"
   AND inv."source" <> 'MANUAL' AND inv."status" <> 'VOID' AND inv."deleted_at" IS NULL`;

/**
 * Collection status of a sale (needs `a` = its appointment, `inv` and `col`
 * above). A visit WITH an invoice takes the invoice's stored status (a partial
 * refund reads as REFUNDED, as it always has on this axis). Only a visit with
 * no invoice record at all — history that predates invoices — falls back to its
 * payments.
 */
const SALE_PAYMENT_STATUS_SQL = `CASE
    WHEN inv."id" IS NOT NULL THEN
      CASE inv."payment_status" WHEN 'PARTIALLY_REFUNDED' THEN 'REFUNDED' ELSE inv."payment_status" END
    WHEN a."payment_status" = 'INSURANCE' AND col.net = 0 THEN 'INSURANCE'
    WHEN col.net >= cs."amount" THEN 'PAID'
    WHEN COALESCE(col.refunded, false) THEN 'REFUNDED'
    WHEN col.net > 0 THEN 'PARTIALLY_PAID'
    ELSE 'UNPAID' END`;

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager, a QueryRunner. */
export interface SalesDb {
  query(sql: string, params?: unknown[]): Promise<any>;
}

// ─────────────────────────────── WRITE ─────────────────────────────────── //

/**
 * Records the sale of a COMPLETED visit — the ONE writer of the Sales ledger,
 * called by `AppointmentsService.changeStatus(→ COMPLETED)` inside its own
 * transaction (pass that transaction's manager), whatever the payment method:
 * cash ("Mark as paid") and Tap only ever write `payments`.
 *
 *  - amount = the server-side price snapshot `appointments.total_amount` (the
 *    price approved at booking — an offer that later expired, or a later
 *    catalogue price change, never re-prices it; D2);
 *  - original_amount = the undiscounted line total (groundwork for Net Sales);
 *  - a visit with no positive value sold is not a sale (no row);
 *  - EXACTLY ONCE: `UQ_consultation_sales_appointment` + ON CONFLICT DO
 *    NOTHING, so a retry or a concurrent completion never adds a second sale.
 * Returns true when this call wrote the row.
 */
export async function recordSaleForCompletedVisit(
  db: SalesDb,
  tenantId: string,
  appointmentId: string,
  userId: string | null | undefined,
): Promise<boolean> {
  const out = await db.query(
    `INSERT INTO "consultation_sales"
       ("tenantId", "branchId", "appointmentId", "staff_id", "service_id",
        "amount", "original_amount", "currency", "source_channel",
        "recognized_at", "recognized_by_user_id", "source")
     SELECT a."tenantId", a."branchId", a."id", a."staffId",
            (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(aps."serviceId"::text)::uuid END
               FROM "appointment_services" aps WHERE aps."appointmentId" = a."id"),
            a."total_amount",
            (SELECT SUM(COALESCE(aps."original_price", aps."price"))
               FROM "appointment_services" aps WHERE aps."appointmentId" = a."id"),
            a."currency", a."source",
            COALESCE(a."completed_at", now()), $3, $4
       FROM "appointments" a
      WHERE a."id" = $1 AND a."tenantId" = $2
        AND a."status" = 'COMPLETED'
        AND a."branchId" IS NOT NULL
        AND COALESCE(a."total_amount", 0) > 0
     ON CONFLICT ("tenantId", "appointmentId") DO NOTHING
     RETURNING "id", "tenantId", "amount", "original_amount", "currency",
       -- the visit's service lines in creation order, in the SAME statement
       -- (spec 018 R5): the allocation below needs them and a second read would
       -- cost a round-trip on every visit completion.
       (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                  'id', aps."id", 'serviceId', aps."serviceId", 'price', aps."price",
                  'original', COALESCE(aps."original_price", aps."price"))
                ORDER BY aps."created_at", aps."id"), '[]'::jsonb)
          FROM "appointment_services" aps
         WHERE aps."appointmentId" = "consultation_sales"."appointmentId") AS "lines"`,
    [
      appointmentId,
      tenantId,
      // A system/worker actor is not a user row; the column is a plain uuid.
      isUuid(userId) ? userId : null,
      CONSULTATION_SALE_SOURCE_COMPLETED,
    ],
  );
  const rows = Array.isArray(out) && Array.isArray(out[0]) ? out[0] : out;
  if (!Array.isArray(rows) || rows.length === 0) return false;
  // Same transaction as the sale: the stored allocation can never be missing or
  // stale. Only the writer that CREATED the sale writes its lines, so a replayed
  // completion adds nothing (the unique key is the backstop).
  await recordSaleLines(db, rows[0] as InsertedSale);
  return true;
}

interface InsertedSale {
  id: string;
  tenantId: string;
  amount: string;
  original_amount: string | null;
  currency: string;
  lines?: Array<{
    id: string;
    serviceId: string | null;
    price: string;
    original: string;
  }>;
}

/**
 * Stores the allocation of a sale over its service lines (R5): ONE multi-row
 * INSERT per visit (never one per line). `allocateVisitLines` spreads the sale
 * amount proportionally to each line's price so the lines add up to the sale
 * exactly. A visit with no service line gets ONE unattributed line holding the
 * whole amount (`serviceId` NULL → "unattributed" in service breakdowns).
 */
export async function recordSaleLines(
  db: SalesDb,
  sale: InsertedSale,
): Promise<void> {
  if (!Array.isArray(sale.lines)) return; // a caller that cannot supply the lines (test double)
  const amountCents = toCents(sale.amount);
  const lines = sale.lines;

  const rows =
    lines.length > 0
      ? allocateVisitLines(
          amountCents,
          lines.map((l) => ({ priceCents: toCents(l.price) })),
        ).map((cents, i) => ({
          appointmentServiceId: lines[i].id,
          serviceId: lines[i].serviceId,
          original: toCents(lines[i].original),
          cents,
        }))
      : [
          {
            appointmentServiceId: null,
            serviceId: null,
            original: toCents(sale.original_amount ?? sale.amount),
            cents: amountCents,
          },
        ];

  const params: unknown[] = [sale.tenantId, sale.id, sale.currency];
  const values = rows.map((r) => {
    params.push(
      r.appointmentServiceId,
      r.serviceId,
      fromCents(r.original),
      fromCents(r.cents),
    );
    const n = params.length;
    return `($1, $2, $${n - 3}, $${n - 2}, $${n - 1}, $${n}, $3)`;
  });
  await db.query(
    `INSERT INTO "consultation_sale_lines"
       ("tenantId", "saleId", "appointmentServiceId", "serviceId", "original_amount", "amount", "currency")
     VALUES ${values.join(', ')}
     ON CONFLICT ("tenantId", "appointmentServiceId") WHERE "appointmentServiceId" IS NOT NULL DO NOTHING`,
    params,
  );
}

export async function querySalesTotals(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<SalesTotals> {
  const [row]: { sales: string; consultations: string }[] = await db.query(
    `SELECT COALESCE(SUM(cs."amount"), 0) AS sales, COUNT(*) AS consultations
       ${SALES_FROM}
      WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
        AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)`,
    [tenantId, currency, win.start, win.end, branchId ?? null],
  );
  return {
    sales: round2(Number(row.sales)),
    consultations: Number(row.consultations),
  };
}

export async function querySalesOtherCurrency(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<{ count: number; amount: number }> {
  const [row]: { count: string; amount: string }[] = await db.query(
    `SELECT COUNT(*) AS count, COALESCE(SUM(cs."amount"), 0) AS amount
       ${SALES_FROM}
      WHERE ${SALES_BASE} AND cs."currency" <> $2
        AND cs."recognized_at" BETWEEN $3 AND $4
        AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)`,
    [tenantId, currency, win.start, win.end, branchId ?? null],
  );
  return { count: Number(row.count), amount: round2(Number(row.amount)) };
}

export async function querySalesByBranch(
  db: SalesDb,
  tenantId: string,
  branchIds: string[] | undefined,
  currency: string,
  win: SalesWindow,
): Promise<Map<string, SalesTotals>> {
  const rows: { id: string; sales: string; consultations: string }[] =
    await db.query(
      `SELECT cs."branchId" AS id, COALESCE(SUM(cs."amount"), 0) AS sales, COUNT(*) AS consultations
         ${SALES_FROM}
        WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
          AND ($5::uuid[] IS NULL OR cs."branchId" = ANY($5::uuid[]))
        GROUP BY cs."branchId"`,
      [
        tenantId,
        currency,
        win.start,
        win.end,
        branchIds?.length ? branchIds : null,
      ],
    );
  return new Map(
    rows.map((r) => [
      r.id,
      {
        sales: round2(Number(r.sales)),
        consultations: Number(r.consultations),
      },
    ]),
  );
}

export async function querySalesByChannel(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<Map<string, SalesTotals>> {
  const rows: { id: string; sales: string; consultations: string }[] =
    await db.query(
      `SELECT cs."source_channel" AS id, COALESCE(SUM(cs."amount"), 0) AS sales, COUNT(*) AS consultations
         ${SALES_FROM}
        WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
          AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)
        GROUP BY cs."source_channel"`,
      [tenantId, currency, win.start, win.end, branchId ?? null],
    );
  return new Map(
    rows.map((r) => [
      r.id,
      {
        sales: round2(Number(r.sales)),
        consultations: Number(r.consultations),
      },
    ]),
  );
}

export async function queryUnpaid(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<UnpaidTotals> {
  const [row]: { amount: string; visits: string }[] = await db.query(
    `SELECT COALESCE(SUM(cs."amount" - col.net), 0) AS amount, COUNT(*) AS visits
       ${SALES_FROM}
       JOIN "appointments" a ON a."id" = cs."appointmentId"
       ${SALE_COLLECTION_JOIN}
      WHERE ${SALES_BASE} AND ${SALES_IN_WINDOW}
        AND ($5::uuid IS NULL OR cs."branchId" = $5::uuid)
        AND a."payment_status" <> 'INSURANCE'
        AND col.net < cs."amount"`,
    [tenantId, currency, win.start, win.end, branchId ?? null],
  );
  return { amount: round2(Number(row.amount)), visits: Number(row.visits) };
}

// ── Collected money (Revenue) ──────────────────────────────────────────────── //
//
// ONE authority: `payments/collected-revenue.sql` (spec 018, R2). Collected
// revenue = captured clinic payments in the window − refunds COMPLETED in the
// window; this function only adapts its signature for the Sales service.

export async function queryCollectedRevenue(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<number> {
  return queryCollectedRevenueNet(db, {
    tenantId,
    currency,
    window: win,
    branchIds: branchId ? [branchId] : null,
  });
}
