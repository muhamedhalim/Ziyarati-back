import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { CONSULTATION_SALE_SOURCE_STARTED } from '../../entities/Calendar&Appointments/ConsultationSale';
import { round2 } from '../../common/utils/money.util';
import { COLLECTED_PAYMENT_STATUSES_SQL } from '../payments/payment-status-sql';
import { PAYMENT_PURPOSE } from '../payments/payments.constants';

/** How a sales trend is bucketed. Buckets are CLINIC-LOCAL calendar days / ISO weeks (Mon) / months. */
export type SalesGranularity = 'day' | 'week' | 'month';

export interface SalesBucketRow {
  /** `YYYY-MM-DD` — the bucket's first (clinic-local) day. */
  bucket: string;
  sales: number;
  consultations: number;
}

export interface SalesTotals {
  sales: number;
  consultations: number;
}

/** `[start, end]` instants, both inclusive, as produced by `dayRangeInZone`. */
export interface SalesWindow {
  start: Date;
  end: Date;
}

/** One row of a "revenue by …" table. `id`/`name` are null for the bucket with no doctor / no service. */
export interface SalesBreakdownRow extends SalesTotals {
  id: string | null;
  name: string | null;
}

/** Completed visits whose fee has not been confirmed collected. */
export interface UnpaidTotals {
  amount: number;
  visits: number;
}

/**
 * THE single source of truth for "Sales": **the consultation fees a clinic has
 * actually collected**. Everything that shows a Sales figure — the Advanced
 * analytics trend, the dashboard's Sales Trend and KPI cards, the branch and
 * channel tables, the doctor and service breakdowns, the Excel export — reads
 * through this class, so no two screens can disagree.
 *
 * WHAT COUNTS. A `payments` row that is
 *   - linked to a visit (`appointmentId`) with purpose BOOKING — the consultation
 *     fee, whether the clinic confirmed it at the counter ("Mark as paid",
 *     gateway `counter`) or the patient paid online;
 *   - in a COLLECTED status (PAID / PARTIALLY_REFUNDED) — see
 *     `payment-status-sql.ts`, the one definition of "holds money".
 * Its value is what the clinic still holds: `amount - refunded_amount`. It is
 * dated by `paid_at`, the instant the money was taken — never the booking date
 * and never the day the consultation happened.
 *
 * WHAT DOES NOT. A completed consultation with no confirmed payment is not a
 * sale (it is reported separately as UNPAID); neither is a booking that is
 * merely scheduled, a fully refunded one, a failed or pending online attempt,
 * or a manual payment that is not tied to a visit.
 *
 * One visit has at most one such payment (a database unique index for the
 * counter route, and the online flow refuses a second charge), so a visit is
 * never counted twice — and the queue and the appointments page, which both
 * confirm the SAME appointment, cannot add it twice either.
 *
 * `consultation_sales` (the older "value of consultations STARTED" ledger) is
 * no longer read by anything; `recordConsultationStart` still appends to it so
 * history stays complete, but it is not a reporting source any more.
 */
@Injectable()
export class ConsultationSalesService {
  constructor(private readonly dataSource: DataSource) {}

  // ─────────────────── LEGACY WRITE (started-consultation log) ───────────── //

  /**
   * Appends the started-consultation row for `appointmentId`, exactly once, in
   * the caller's transaction (see the class note: kept as history, no longer a
   * reporting source). `ON CONFLICT DO NOTHING` against
   * `UQ_consultation_sales_appointment` makes a repeat a no-op.
   *
   * @returns `true` when a new row was written, `false` when one already existed.
   */
  async recordConsultationStart(
    manager: EntityManager,
    tenantId: string,
    appointmentId: string,
    actorUserId: string | null,
  ): Promise<boolean> {
    const rows: { id: string }[] = await manager.query(
      `INSERT INTO "consultation_sales"
         ("tenantId", "branchId", "appointmentId", "staff_id", "service_id",
          "amount", "currency", "source_channel", "recognized_at",
          "recognized_by_user_id", "source", "backfilled")
       SELECT a."tenantId", a."branchId", a."id", a."staffId",
              (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(aps."serviceId"::text)::uuid END
                 FROM "appointment_services" aps
                WHERE aps."appointmentId" = a."id"),
              COALESCE(a."total_amount", 0), a."currency", a."source", now(),
              $3, $4, false
         FROM "appointments" a
        WHERE a."id" = $1 AND a."tenantId" = $2
       ON CONFLICT ("tenantId", "appointmentId") DO NOTHING
       RETURNING "id"`,
      [appointmentId, tenantId, actorUserId, CONSULTATION_SALE_SOURCE_STARTED],
    );
    return rows.length > 0;
  }

  // ─────────────────────────────────── READ ──────────────────────────────── //

  /**
   * The ONE currency every Sales figure is summed in (amounts in different
   * currencies are never added): the configured currency unless the clinic has
   * collected sales but none in it, in which case the currency with the most.
   */
  async resolveCurrency(
    tenantId: string,
    configuredCurrency: string,
  ): Promise<string> {
    const rows: { currency: string; n: string }[] = await this.dataSource.query(
      `SELECT p."currency", COUNT(*)::text AS n
         ${SALES_FROM}
        WHERE ${SALES_BASE}
        GROUP BY p."currency"`,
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
    const local = `(p."paid_at" AT TIME ZONE $5)`;
    const bucket =
      granularity === 'day'
        ? `to_char(${local}, 'YYYY-MM-DD')`
        : `to_char(date_trunc('${granularity}', ${local}), 'YYYY-MM-DD')`;
    const rows: { bucket: string; sales: string; consultations: string }[] =
      await this.dataSource.query(
        `SELECT ${bucket} AS bucket,
                COALESCE(SUM(${SALES_NET}), 0) AS sales,
                COUNT(*) AS consultations
           ${SALES_FROM}
          WHERE ${SALES_BASE}
            AND p."currency" = $2
            AND p."paid_at" BETWEEN $3 AND $4
            AND ($6::uuid IS NULL OR a."branchId" = $6::uuid)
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

  /** Total sales and number of paid consultations in the window. */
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

  /** Sales grouped by the booking channel the appointment came from. */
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

  /** Sales grouped by the doctor (provider) of the visit; `id: null` = no provider. Highest first. */
  async byStaff(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesBreakdownRow[]> {
    return this.breakdown(
      `SELECT a."staffId" AS id,
              MAX(COALESCE(NULLIF(sp."title", ''), u."full_name")) AS name,
              COALESCE(SUM(${SALES_NET}), 0) AS sales, COUNT(*) AS consultations
         ${SALES_FROM}
         LEFT JOIN "staff_profiles" sp ON sp."id" = a."staffId"
         LEFT JOIN "users" u ON u."id" = sp."user_id"
        WHERE ${SALES_BASE} AND p."currency" = $2
          AND p."paid_at" BETWEEN $3 AND $4
          AND ($5::uuid IS NULL OR a."branchId" = $5::uuid)
        GROUP BY a."staffId"
        ORDER BY 3 DESC, 1 NULLS LAST`,
      [tenantId, currency, win.start, win.end, branchId ?? null],
    );
  }

  /**
   * Sales grouped by service. A visit with several services is split across
   * them in proportion to each line's price snapshot, so the rows add up to the
   * total (within a cent of rounding); a visit with no service lines is `id: null`.
   * `consultations` counts the visits that include the service.
   */
  async byService(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesBreakdownRow[]> {
    return this.breakdown(
      `WITH visit AS (
         SELECT p."id" AS payment_id, a."id" AS appointment_id, ${SALES_NET} AS net
           ${SALES_FROM}
          WHERE ${SALES_BASE} AND p."currency" = $2
            AND p."paid_at" BETWEEN $3 AND $4
            AND ($5::uuid IS NULL OR a."branchId" = $5::uuid)
       ), lines AS (
         SELECT v.payment_id, v.net, aps."serviceId" AS service_id, aps."price" AS price,
                SUM(aps."price") OVER (PARTITION BY v.payment_id) AS price_sum,
                COUNT(*)         OVER (PARTITION BY v.payment_id) AS line_count
           FROM visit v
           LEFT JOIN "appointment_services" aps ON aps."appointmentId" = v.appointment_id
       )
       SELECT l.service_id AS id, MAX(sv."name") AS name,
              COALESCE(SUM(CASE
                WHEN l.service_id IS NULL THEN l.net
                WHEN l.price_sum > 0 THEN l.net * l.price / l.price_sum
                ELSE l.net / l.line_count
              END), 0) AS sales,
              COUNT(DISTINCT l.payment_id) AS consultations
         FROM lines l
         LEFT JOIN "services" sv ON sv."id" = l.service_id
        GROUP BY l.service_id
        ORDER BY 3 DESC, 1 NULLS LAST`,
      [tenantId, currency, win.start, win.end, branchId ?? null],
    );
  }

  /**
   * Completed visits whose fee is still UNPAID (an insured visit and a visit
   * that holds any collected payment are not unpaid), by the instant the visit
   * was completed. Never part of any Sales figure — it is the amount waiting
   * to become one.
   */
  async unpaid(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<UnpaidTotals> {
    return queryUnpaid(this.dataSource, tenantId, branchId, currency, win);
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
// The ledger SQL, as plain functions over anything that can `query()`. They
// exist so `AnalyticsAggregationService` (whose constructor is built by hand in
// several specs) reads the SAME SQL through its own manager instead of a second
// copy of it. Every query shares the three fragments below, so "what is a
// sale" is defined exactly once.
// ─────────────────────────────────────────────────────────────────────────── //

/** A collected consultation payment joined to its visit. */
const SALES_FROM = `FROM "payments" p JOIN "appointments" a ON a."id" = p."appointmentId"`;

/** Tenant ($1) + "this payment is a sale": a live, collected, visit-linked consultation payment. */
const SALES_BASE = `p."tenantId" = $1
          AND p."deleted_at" IS NULL
          AND p."purpose" = '${PAYMENT_PURPOSE.BOOKING}'
          AND p."paid_at" IS NOT NULL
          AND p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL})`;

/** What the clinic still holds of the payment. */
const SALES_NET = `GREATEST(p."amount" - p."refunded_amount", 0)`;

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager, a QueryRunner. */
export interface SalesDb {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export async function querySalesTotals(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<SalesTotals> {
  const [row]: { sales: string; consultations: string }[] = await db.query(
    `SELECT COALESCE(SUM(${SALES_NET}), 0) AS sales, COUNT(*) AS consultations
       ${SALES_FROM}
      WHERE ${SALES_BASE} AND p."currency" = $2
        AND p."paid_at" BETWEEN $3 AND $4
        AND ($5::uuid IS NULL OR a."branchId" = $5::uuid)`,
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
    `SELECT COUNT(*) AS count, COALESCE(SUM(${SALES_NET}), 0) AS amount
       ${SALES_FROM}
      WHERE ${SALES_BASE} AND p."currency" <> $2
        AND p."paid_at" BETWEEN $3 AND $4
        AND ($5::uuid IS NULL OR a."branchId" = $5::uuid)`,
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
      `SELECT a."branchId" AS id, COALESCE(SUM(${SALES_NET}), 0) AS sales, COUNT(*) AS consultations
         ${SALES_FROM}
        WHERE ${SALES_BASE} AND p."currency" = $2
          AND p."paid_at" BETWEEN $3 AND $4
          AND ($5::uuid[] IS NULL OR a."branchId" = ANY($5::uuid[]))
        GROUP BY a."branchId"`,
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
      `SELECT a."source" AS id, COALESCE(SUM(${SALES_NET}), 0) AS sales, COUNT(*) AS consultations
         ${SALES_FROM}
        WHERE ${SALES_BASE} AND p."currency" = $2
          AND p."paid_at" BETWEEN $3 AND $4
          AND ($5::uuid IS NULL OR a."branchId" = $5::uuid)
        GROUP BY a."source"`,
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
    `SELECT COALESCE(SUM(a."total_amount"), 0) AS amount, COUNT(*) AS visits
       FROM "appointments" a
      WHERE a."tenantId" = $1
        AND a."status" = 'COMPLETED'
        AND a."payment_status" = 'UNPAID'
        AND a."currency" = $2
        AND COALESCE(a."total_amount", 0) > 0
        AND COALESCE(a."completed_at", a."end_at") BETWEEN $3 AND $4
        AND ($5::uuid IS NULL OR a."branchId" = $5::uuid)
        AND NOT EXISTS (
          SELECT 1 FROM "payments" p
           WHERE p."appointmentId" = a."id" AND p."deleted_at" IS NULL
             AND p."status" IN (${COLLECTED_PAYMENT_STATUSES_SQL}))`,
    [tenantId, currency, win.start, win.end, branchId ?? null],
  );
  return { amount: round2(Number(row.amount)), visits: Number(row.visits) };
}
