import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { round2 } from '../../common/utils/money.util';
import {
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES_SQL,
  NET_COLLECTED_SQL,
} from '../payments/payment-status-sql';
import {
  CLINIC_REVENUE_PURPOSES,
  COUNTER_PAYMENT_GATEWAY,
  PAYMENT_PURPOSE,
  isUuid,
} from '../payments/payments.constants';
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
 * COLLECTED (REVENUE) — money actually held, from `payments` under the ONE
 * collected rule shared with `AnalyticsAggregationService`
 * (`COLLECTED_REVENUE_*` below): PAID / PARTIALLY_REFUNDED, clinic purposes
 * (BOOKING + MANUAL), `amount − refunded_amount`, dated by
 * `COALESCE(paid_at, created_at)`, branch = payment's, else its visit's.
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
              MAX(COALESCE(NULLIF(sp."title", ''), u."full_name")) AS name,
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
   */
  async byPaymentMethod(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesByKeyRow[]> {
    return this.byKey(
      `CASE WHEN col.method IS NOT NULL THEN col.method
            WHEN a."payment_status" = 'INSURANCE' THEN 'insurance'
            ELSE 'unpaid' END`,
      tenantId,
      branchId,
      currency,
      win,
    );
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

/**
 * Per sale (`cs`): the money collected FOR its visit — net of refunds, every
 * captured consultation payment (cash counter or online) — whether any was
 * refunded, and the method of the first one. Read-only attribute of the sale.
 */
const SALE_COLLECTION_JOIN = `LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(CASE WHEN p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
                             THEN ${NET_COLLECTED_SQL} ELSE 0 END), 0) AS net,
           BOOL_OR(p."refunded_amount" > 0) AS refunded,
           (ARRAY_AGG(CASE WHEN p."gateway" = '${COUNTER_PAYMENT_GATEWAY}'
                           THEN '${COUNTER_PAYMENT_GATEWAY}:' || COALESCE(p."payment_method", 'cash')
                           ELSE LOWER(COALESCE(p."gateway", 'online')) END
                      ORDER BY p."paid_at" ASC NULLS LAST))[1] AS method
      FROM "payments" p
     WHERE p."tenantId" = cs."tenantId"
       AND p."appointmentId" = cs."appointmentId"
       AND p."deleted_at" IS NULL
       AND p."purpose" = '${PAYMENT_PURPOSE.BOOKING}'
       AND p."status" IN (${CAPTURED_PAYMENT_STATUSES_SQL})
  ) col ON true`;

/** Collection status of a sale (needs `a` = its appointment and `col` above). */
const SALE_PAYMENT_STATUS_SQL = `CASE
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
     RETURNING "id"`,
    [
      appointmentId,
      tenantId,
      // A system/worker actor is not a user row; the column is a plain uuid.
      isUuid(userId) ? userId : null,
      CONSULTATION_SALE_SOURCE_COMPLETED,
    ],
  );
  const rows = Array.isArray(out) && Array.isArray(out[0]) ? out[0] : out;
  return Array.isArray(rows) && rows.length > 0;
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

// ── Collected money (Revenue) — the ONE rule, shared with AnalyticsAggregationService ── //

/** When a collected payment counts: `paid_at`, legacy rows without one by `created_at`. */
export const COLLECTED_AT_SQL = 'COALESCE(p."paid_at", p."created_at")';

/** A payment's branch: its own, else the branch of the visit it pays for (`a`). */
export const COLLECTED_BRANCH_SQL = 'COALESCE(p."branchId", a."branchId")';

/** Live, collected, clinic-owned payments of tenant $1 (alias `p`, visit `a` LEFT JOINed). */
export const COLLECTED_REVENUE_FROM_WHERE = `FROM "payments" p
       LEFT JOIN "appointments" a ON a."id" = p."appointmentId"
      WHERE p."tenantId" = $1
        AND p."deleted_at" IS NULL
        AND p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})
        AND p."purpose" IN (${CLINIC_REVENUE_PURPOSES.map((x) => `'${x}'`).join(', ')})`;

export async function queryCollectedRevenue(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<number> {
  const [row]: { sum: string }[] = await db.query(
    `SELECT COALESCE(SUM(${NET_COLLECTED_SQL}), 0) AS sum
       ${COLLECTED_REVENUE_FROM_WHERE}
        AND p."currency" = $2
        AND ${COLLECTED_AT_SQL} BETWEEN $3 AND $4
        AND ($5::uuid IS NULL OR ${COLLECTED_BRANCH_SQL} = $5::uuid)`,
    [tenantId, currency, win.start, win.end, branchId ?? null],
  );
  return round2(Number(row.sum));
}
