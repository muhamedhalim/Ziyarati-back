import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { CONSULTATION_SALE_SOURCE_STARTED } from '../../entities/Calendar&Appointments/ConsultationSale';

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

const round2 = (n: number): number => Math.round(Number(n) * 100) / 100;

/** `[start, end]` instants, both inclusive, as produced by `dayRangeInZone`. */
export interface SalesWindow {
  start: Date;
  end: Date;
}

/**
 * THE single source of truth for "Sales" — the value of consultations that
 * have STARTED. Everything that shows a Sales figure (the Advanced analytics
 * trend, the dashboard's Sales Trend card, the branch and channel tables, the
 * Excel export) reads through this class, so no two screens can disagree.
 *
 * Two halves:
 *
 *  1. WRITE — {@link recordConsultationStart}: called from inside the
 *     appointment status transaction when the appointment becomes
 *     `IN_PROGRESS`. Idempotent at the database level.
 *  2. READ — the aggregate methods: tenant-scoped, one reporting currency,
 *     bucketed by the instant the consultation started (never the payment
 *     date, never the booking date).
 *
 * `payments` is deliberately not referenced anywhere in this file: sales and
 * payment collection are different facts.
 */
@Injectable()
export class ConsultationSalesService {
  constructor(private readonly dataSource: DataSource) {}

  // ─────────────────────────────────── WRITE ─────────────────────────────── //

  /**
   * Records the sale for `appointmentId`, exactly once.
   *
   * Everything stored comes from the DATABASE row, in the caller's
   * transaction: the amount is `appointments.total_amount` (the server-side
   * price snapshot — a client never supplies it), the tenant/branch/staff/
   * channel are the appointment's own, and the timestamp is the transaction's
   * `now()`, i.e. the same instant the status log gets.
   *
   * `ON CONFLICT DO NOTHING` against `UQ_consultation_sales_appointment`
   * makes a repeat — a retry, a double click, an owner and a receptionist at
   * once — a no-op at the database. The caller already holds the appointment
   * row lock, so the second writer normally never gets this far; the index is
   * the backstop that does not depend on that.
   *
   * Throws on any database error so the surrounding transaction (and with it
   * the status change) rolls back: a started consultation without its sale
   * is never persisted.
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
   * currencies are never added). Same shape as the payments rule: the
   * configured currency unless the ledger holds sales but none in it, in
   * which case the currency with the most sales.
   */
  async resolveCurrency(
    tenantId: string,
    configuredCurrency: string,
  ): Promise<string> {
    const rows: { currency: string; n: string }[] = await this.dataSource.query(
      `SELECT "currency", COUNT(*)::text AS n
         FROM "consultation_sales" WHERE "tenantId" = $1 GROUP BY "currency"`,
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
    const local = `("recognized_at" AT TIME ZONE $5)`;
    const bucket =
      granularity === 'day'
        ? `to_char(${local}, 'YYYY-MM-DD')`
        : `to_char(date_trunc('${granularity}', ${local}), 'YYYY-MM-DD')`;
    const rows: { bucket: string; sales: string; consultations: string }[] =
      await this.dataSource.query(
        `SELECT ${bucket} AS bucket,
                COALESCE(SUM("amount"), 0) AS sales,
                COUNT(*) AS consultations
           FROM "consultation_sales"
          WHERE "tenantId" = $1
            AND "currency" = $2
            AND "recognized_at" BETWEEN $3 AND $4
            AND ($6::uuid IS NULL OR "branchId" = $6::uuid)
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

  /** Total sales and number of started consultations in the window. */
  async totals(
    tenantId: string,
    branchId: string | undefined,
    currency: string,
    win: SalesWindow,
  ): Promise<SalesTotals> {
    const [row]: { sales: string; consultations: string }[] =
      await this.dataSource.query(
        `SELECT COALESCE(SUM("amount"), 0) AS sales, COUNT(*) AS consultations
           FROM "consultation_sales"
          WHERE "tenantId" = $1 AND "currency" = $2
            AND "recognized_at" BETWEEN $3 AND $4
            AND ($5::uuid IS NULL OR "branchId" = $5::uuid)`,
        [tenantId, currency, win.start, win.end, branchId ?? null],
      );
    return {
      sales: round2(Number(row.sales)),
      consultations: Number(row.consultations),
    };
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
}

// ─────────────────────────────────────────────────────────────────────────── //
// The ledger SQL for the breakdowns, as plain functions over anything that can
// `query()`. They exist so `AnalyticsAggregationService` (whose constructor is
// built by hand in several specs) reads the SAME SQL through its own manager
// instead of a second copy of it. Nothing here touches `payments`.
// ─────────────────────────────────────────────────────────────────────────── //

/** Anything with a Postgres `query(sql, params)` — a DataSource, an EntityManager, a QueryRunner. */
export interface SalesDb {
  query(sql: string, params?: unknown[]): Promise<any>;
}

export async function querySalesOtherCurrency(
  db: SalesDb,
  tenantId: string,
  branchId: string | undefined,
  currency: string,
  win: SalesWindow,
): Promise<{ count: number; amount: number }> {
  const [row]: { count: string; amount: string }[] = await db.query(
    `SELECT COUNT(*) AS count, COALESCE(SUM("amount"), 0) AS amount
       FROM "consultation_sales"
      WHERE "tenantId" = $1 AND "currency" <> $2
        AND "recognized_at" BETWEEN $3 AND $4
        AND ($5::uuid IS NULL OR "branchId" = $5::uuid)`,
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
      `SELECT "branchId" AS id, COALESCE(SUM("amount"), 0) AS sales, COUNT(*) AS consultations
         FROM "consultation_sales"
        WHERE "tenantId" = $1 AND "currency" = $2
          AND "recognized_at" BETWEEN $3 AND $4
          AND ($5::uuid[] IS NULL OR "branchId" = ANY($5::uuid[]))
        GROUP BY "branchId"`,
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
      `SELECT "source_channel" AS id, COALESCE(SUM("amount"), 0) AS sales, COUNT(*) AS consultations
         FROM "consultation_sales"
        WHERE "tenantId" = $1 AND "currency" = $2
          AND "recognized_at" BETWEEN $3 AND $4
          AND ($5::uuid IS NULL OR "branchId" = $5::uuid)
        GROUP BY "source_channel"`,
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
