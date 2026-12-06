import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { REPORT_GROUPINGS } from './dto/attribution.dto';

type GroupBy = (typeof REPORT_GROUPINGS)[number];

export interface ReportRow {
  /** The grouping value; '' is traffic that carried no such tag. */
  key: string;
  label: string | null;
  visits: number;
  bookings: number;
  completed: number;
  /** Bookings per visit, or null when there were no visits to divide by. */
  conversionRate: number | null;
}

const DAY = 86_400_000;
const MAX_RANGE_DAYS = 366;

/** `x` is the visits or bookings alias; `l` is its tracking link. */
const KEY: Record<GroupBy, (x: string) => string> = {
  campaign: (x) => `COALESCE(${x}.utm_campaign, '')`,
  source: (x) => `COALESCE(${x}.utm_source, '')`,
  link: (x) => `COALESCE(${x}.link_id::text, '')`,
  doctor: () => `COALESCE(l.staff_profile_id::text, '')`,
  service: () => `COALESCE(l.service_id::text, '')`,
};

const rate = (bookings: number, visits: number) =>
  visits > 0 ? Math.round((bookings / visits) * 10_000) / 10_000 : null;

/**
 * Spec 022 (T075) — campaign reports. Counts only: no row names a patient. Visits come from
 * `attribution_visits`, bookings from `booking_attributions`, and "completed" is read from the
 * appointment when the report is built.
 */
@Injectable()
export class AttributionReportService {
  constructor(private readonly dataSource: DataSource) {}

  /** The clinic's own report, grouped by campaign, link, doctor, service or source. */
  async clinicReport(
    tenantId: string,
    q: { from?: string; to?: string; groupBy?: GroupBy },
    now: Date = new Date(),
  ) {
    const { from, to } = this.range(q.from, q.to, now);
    const groupBy = q.groupBy ?? 'campaign';
    const visitRows: Array<{ key: string; n: number }> =
      await this.dataSource.query(
        `SELECT ${KEY[groupBy]('v')} AS key, count(*)::int AS n
           FROM attribution_visits v
           LEFT JOIN tracking_links l ON l.id = v.link_id
          WHERE v.tenant_id = $1 AND v.visited_at >= $2 AND v.visited_at < $3
          GROUP BY 1`,
        [tenantId, from, to],
      );
    const bookingRows: Array<{ key: string; n: number; done: number }> =
      await this.dataSource.query(
        `SELECT ${KEY[groupBy]('b')} AS key, count(*)::int AS n,
                count(*) FILTER (WHERE a.status = 'COMPLETED')::int AS done
           FROM booking_attributions b
           JOIN appointments a ON a.id = b.appointment_id
           LEFT JOIN tracking_links l ON l.id = b.link_id
          WHERE b.tenant_id = $1 AND b.created_at >= $2 AND b.created_at < $3
          GROUP BY 1`,
        [tenantId, from, to],
      );

    const byKey = new Map<string, ReportRow>();
    const row = (key: string): ReportRow => {
      let r = byKey.get(key);
      if (!r) {
        r = {
          key,
          label: null,
          visits: 0,
          bookings: 0,
          completed: 0,
          conversionRate: null,
        };
        byKey.set(key, r);
      }
      return r;
    };
    for (const v of visitRows) row(v.key).visits = Number(v.n);
    for (const b of bookingRows) {
      const r = row(b.key);
      r.bookings = Number(b.n);
      r.completed = Number(b.done);
    }
    const rows = [...byKey.values()];
    await this.label(tenantId, groupBy, rows);
    for (const r of rows) r.conversionRate = rate(r.bookings, r.visits);
    rows.sort(
      (a, b) =>
        b.bookings - a.bookings ||
        b.visits - a.visits ||
        a.key.localeCompare(b.key),
    );
    const totals = rows.reduce(
      (t, r) => ({
        visits: t.visits + r.visits,
        bookings: t.bookings + r.bookings,
        completed: t.completed + r.completed,
      }),
      { visits: 0, bookings: 0, completed: 0 },
    );
    return {
      rows,
      totals: {
        ...totals,
        conversionRate: rate(totals.bookings, totals.visits),
      },
    };
  }

  /** Platform view: aggregates across clinics, never a patient or an appointment. */
  async platformReport(
    q: { from?: string; to?: string },
    now: Date = new Date(),
  ) {
    const { from, to } = this.range(q.from, q.to, now);
    const clinics = await this.dataSource.query(
      `SELECT t.id AS "tenantId", t.name,
              count(*)::int AS bookings,
              count(*) FILTER (WHERE a.status = 'COMPLETED')::int AS completed,
              (SELECT count(*)::int FROM attribution_visits v
                WHERE v.tenant_id = t.id AND v.visited_at >= $1 AND v.visited_at < $2) AS visits
         FROM booking_attributions b
         JOIN appointments a ON a.id = b.appointment_id
         JOIN tenants t ON t.id = b.tenant_id
        WHERE b.created_at >= $1 AND b.created_at < $2
        GROUP BY t.id, t.name
        ORDER BY bookings DESC, completed DESC, t.name
        LIMIT 20`,
      [from, to],
    );
    const doctors = await this.dataSource.query(
      `SELECT sp.id AS "staffId", u.full_name AS name, t.name AS clinic,
              count(*)::int AS bookings,
              count(*) FILTER (WHERE a.status = 'COMPLETED')::int AS completed
         FROM booking_attributions b
         JOIN appointments a ON a.id = b.appointment_id
         JOIN staff_profiles sp ON sp.id = a."staffId"
         LEFT JOIN users u ON u.id = sp.user_id
         JOIN tenants t ON t.id = b.tenant_id
        WHERE b.created_at >= $1 AND b.created_at < $2
        GROUP BY sp.id, u.full_name, t.name
        ORDER BY bookings DESC, completed DESC, u.full_name
        LIMIT 20`,
      [from, to],
    );
    const mix = await this.dataSource.query(
      `SELECT COALESCE(x.source, '') AS source, COALESCE(x.medium, '') AS medium,
              sum(x.visits)::int AS visits, sum(x.bookings)::int AS bookings
         FROM (
           SELECT v.utm_source AS source, v.utm_medium AS medium, count(*) AS visits, 0 AS bookings
             FROM attribution_visits v
            WHERE v.visited_at >= $1 AND v.visited_at < $2
            GROUP BY 1, 2
           UNION ALL
           SELECT b.utm_source, b.utm_medium, 0, count(*)
             FROM booking_attributions b
            WHERE b.created_at >= $1 AND b.created_at < $2
            GROUP BY 1, 2
         ) x
        GROUP BY 1, 2
        ORDER BY bookings DESC, visits DESC
        LIMIT 50`,
      [from, to],
    );
    return {
      clinics: clinics.map(this.num),
      doctors: doctors.map(this.num),
      mix: mix.map(this.num),
    };
  }

  private num = (r: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...r };
    for (const k of ['visits', 'bookings', 'completed']) {
      if (k in out) out[k] = Number(out[k]);
    }
    return out;
  };

  private async label(tenantId: string, groupBy: GroupBy, rows: ReportRow[]) {
    const ids = rows
      .map((r) => r.key)
      .filter(
        (k) => k !== '' && groupBy !== 'campaign' && groupBy !== 'source',
      );
    if (ids.length === 0) {
      for (const r of rows) r.label = r.key || null;
      return;
    }
    const sql: Partial<Record<GroupBy, string>> = {
      link: `SELECT id::text AS id, code || ' · ' || utm_campaign AS label FROM tracking_links WHERE id = ANY($1::uuid[]) AND tenant_id = $2`,
      doctor: `SELECT sp.id::text AS id, u.full_name AS label FROM staff_profiles sp LEFT JOIN users u ON u.id = sp.user_id WHERE sp.id = ANY($1::uuid[]) AND sp."tenantId" = $2`,
      service: `SELECT id::text AS id, name AS label FROM services WHERE id = ANY($1::uuid[]) AND "tenantId" = $2`,
    };
    const found: Array<{ id: string; label: string | null }> =
      await this.dataSource.query(sql[groupBy]!, [ids, tenantId]);
    const names = new Map(found.map((f) => [f.id, f.label]));
    for (const r of rows)
      r.label = r.key === '' ? null : (names.get(r.key) ?? null);
  }

  private range(from: string | undefined, to: string | undefined, now: Date) {
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const today = day(now.toISOString().slice(0, 10));
    const start = from ? day(from) : new Date(today.getTime() - 30 * DAY);
    const end = new Date((to ? day(to) : today).getTime() + DAY); // `to` is inclusive
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      end <= start ||
      end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Choose a range of up to ${MAX_RANGE_DAYS} days, ending after it starts.`,
      });
    }
    return { from: start, to: end };
  }
}
