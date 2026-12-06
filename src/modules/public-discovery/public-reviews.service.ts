import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { eligibleProviderSql } from '../staff/provider-eligibility.sql';
import { eligibleClinic } from './public-discovery.service';

export const PUBLIC_REVIEWS_PAGE_MAX = 20;
const DEFAULT_PAGE = 10;

export interface PublicReview {
  displayName: string;
  clinicRating: number;
  doctorRating: number | null;
  comment: string | null;
  reply: string | null;
  createdAt: string;
  verified: true;
}

export interface RatingSummary {
  average: number | null;
  count: number;
}

/**
 * Only what a public review shows: never the customer's id, phone, email or the appointment. The
 * author's name is reduced to a first name and an initial in {@link displayName}.
 */
const ITEM_COLUMNS = `r."id", r."rating", r."doctor_rating", r."comment", r."reply", r."created_at",
  to_char(r."created_at", 'YYYY-MM-DD"T"HH24:MI:SS.US') AS "cursor_at", c."full_name"`;

const PUBLISHED = `r."status" = 'PUBLISHED' AND r."deleted_at" IS NULL`;

/** The listing order, newest first, with or without the keyset cursor ($2, $3); limit last. */
function pageSql(scope: string, withCursor: boolean): string {
  return `SELECT ${ITEM_COLUMNS}
            FROM "customer_reviews" r
            LEFT JOIN "customers" c ON c."id" = r."customerId"
           WHERE ${scope} AND ${PUBLISHED}
             ${withCursor ? `AND (r."created_at", r."id") < ($2::timestamp, $3::uuid)` : ''}
           ORDER BY r."created_at" DESC, r."id" DESC
           LIMIT ${withCursor ? '$4' : '$2'}`;
}

const CLINIC_SCOPE = `r."tenantId" = $1`;
const DOCTOR_SCOPE = `r."staffId" = $1`;

interface ItemRow {
  id: string;
  rating: number;
  doctor_rating: number | null;
  comment: string | null;
  reply: string | null;
  created_at: Date;
  cursor_at: string;
  full_name: string | null;
}

/**
 * Spec 022 (T062) — verified reviews on the public clinic and doctor pages
 * (contracts/reviews.md §Public). Only `PUBLISHED` reviews of a clinic (or doctor) the public pages
 * currently offer, behind `PUBLIC_REVIEWS_ENABLED` (off: the routes are a 404 and summaries are
 * null). A clinic's summary averages the clinic ratings; a doctor's averages the doctor ratings.
 */
@Injectable()
export class PublicReviewsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  enabled(): boolean {
    return this.config.get<string>('PUBLIC_REVIEWS_ENABLED') === 'true';
  }

  async clinicReviews(
    slug: string,
    query: { cursor?: string; limit?: number },
  ) {
    if (!this.enabled()) throw notFound('Clinic not found');
    const [clinic]: Array<{ id: string }> = await this.dataSource.query(
      `SELECT t."id" FROM "tenants" t
         LEFT JOIN "tenant_settings" ts ON ts.tenant_id = t.id
        WHERE t."slug" = $1 AND ${eligibleClinic()}`,
      [slug.trim()],
    );
    if (!clinic) throw notFound('Clinic not found');
    return this.page(CLINIC_SCOPE, clinic.id, query, () =>
      this.clinicSummary(clinic.id),
    );
  }

  async doctorReviews(
    slug: string,
    query: { cursor?: string; limit?: number },
  ) {
    if (!this.enabled()) throw notFound('Doctor not found');
    const [doctor]: Array<{ id: string }> = await this.dataSource.query(
      `SELECT sp."id" FROM "staff_profiles" sp
         JOIN "tenants" t ON t.id = sp."tenantId"
         LEFT JOIN "tenant_settings" ts ON ts.tenant_id = t.id
        WHERE sp."public_slug" = $1 AND sp."deleted_at" IS NULL
          AND sp."is_available_for_booking" = true
          AND ${eligibleProviderSql('sp')}
          AND ${eligibleClinic()}`,
      [slug.trim()],
    );
    if (!doctor) throw notFound('Doctor not found');
    return this.page(DOCTOR_SCOPE, doctor.id, query, () =>
      this.doctorSummary(doctor.id),
    );
  }

  /** `null` while public reviews are off, so the page shows nothing rather than "no reviews". */
  async clinicSummary(tenantId: string): Promise<RatingSummary | null> {
    if (!this.enabled()) return null;
    const [row] = await this.dataSource.query(
      `SELECT ROUND(AVG(r."rating")::numeric, 1) AS "average", COUNT(*)::int AS "count"
         FROM "customer_reviews" r WHERE ${CLINIC_SCOPE} AND ${PUBLISHED}`,
      [tenantId],
    );
    return toSummary(row);
  }

  /**
   * The clinic detail's `ratingSummary` (marketplace-listing.md §Public clinic detail v2): the
   * clinic's own average and one entry per publicly listed doctor with at least one doctor rating.
   */
  async clinicDetailSummary(tenantId: string): Promise<{
    clinic: RatingSummary;
    doctors: Array<RatingSummary & { slug: string }>;
  } | null> {
    if (!this.enabled()) return null;
    const [clinic, doctors] = await Promise.all([
      this.clinicSummary(tenantId),
      this.dataSource.query(
        `SELECT sp."public_slug" AS "slug", ROUND(AVG(r."doctor_rating")::numeric, 1) AS "average",
                COUNT(r."doctor_rating")::int AS "count"
           FROM "customer_reviews" r
           JOIN "staff_profiles" sp ON sp."id" = r."staffId"
          WHERE ${CLINIC_SCOPE} AND ${PUBLISHED} AND r."doctor_rating" IS NOT NULL
            AND sp."public_slug" IS NOT NULL AND sp."deleted_at" IS NULL
            AND sp."is_available_for_booking" = true AND ${eligibleProviderSql('sp')}
          GROUP BY sp."public_slug"
          ORDER BY sp."public_slug"`,
        [tenantId],
      ) as Promise<
        Array<{ slug: string; average: string | null; count: number }>
      >,
    ]);
    return {
      clinic: clinic ?? { average: null, count: 0 },
      doctors: doctors.map((d) => ({ slug: d.slug, ...toSummary(d) })),
    };
  }

  async doctorSummary(staffId: string): Promise<RatingSummary | null> {
    if (!this.enabled()) return null;
    const [row] = await this.dataSource.query(
      `SELECT ROUND(AVG(r."doctor_rating")::numeric, 1) AS "average",
              COUNT(r."doctor_rating")::int AS "count"
         FROM "customer_reviews" r WHERE ${DOCTOR_SCOPE} AND ${PUBLISHED}`,
      [staffId],
    );
    return toSummary(row);
  }

  private async page(
    scope: string,
    id: string,
    query: { cursor?: string; limit?: number },
    summary: () => Promise<RatingSummary | null>,
  ) {
    const limit = Math.min(
      Math.max(Number(query.limit) || DEFAULT_PAGE, 1),
      PUBLIC_REVIEWS_PAGE_MAX,
    );
    const cursor = decodeCursor(query.cursor);
    const sql = pageSql(scope, cursor !== null);
    const rows: ItemRow[] = await this.dataSource.query(
      sql,
      cursor ? [id, cursor.at, cursor.id, limit + 1] : [id, limit + 1],
    );
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items: items.map(
        (r): PublicReview => ({
          displayName: displayName(r.full_name),
          clinicRating: Number(r.rating),
          doctorRating:
            r.doctor_rating == null ? null : Number(r.doctor_rating),
          comment: r.comment,
          reply: r.reply,
          createdAt: new Date(r.created_at).toISOString(),
          verified: true,
        }),
      ),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor(last.cursor_at, last.id)
          : null,
      summary: (await summary()) ?? { average: null, count: 0 },
    };
  }
}

/**
 * "Mohammed Ali Hassan" → "Mohammed H."; one name stays as it is; no name → "Verified patient".
 * The last name is reduced to its first letter so a reviewer is never fully named in public.
 */
export function displayName(fullName: string | null | undefined): string {
  const parts = (fullName ?? '').trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return 'Verified patient';
  if (parts.length === 1) return parts[0];
  const last = [...parts[parts.length - 1]][0];
  return `${parts[0]} ${last}.`;
}

function toSummary(
  row: { average: string | null; count: number } | undefined,
): RatingSummary {
  const count = Number(row?.count ?? 0);
  return {
    average: count && row?.average != null ? Number(row.average) : null,
    count,
  };
}

function notFound(message: string): AppError {
  return new AppError(ErrorCode.NOT_FOUND, { message });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;

function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(
  value: string | undefined,
): { at: string; id: string } | null {
  if (!value) return null;
  const [at, id] = Buffer.from(String(value), 'base64url')
    .toString('utf8')
    .split('|');
  if (!at || !id || !STAMP_RE.test(at) || !UUID_RE.test(id)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'Invalid cursor',
    });
  }
  return { at, id };
}
