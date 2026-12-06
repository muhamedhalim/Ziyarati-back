import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import {
  checkReviewComment,
  type ReviewCheckFlag,
} from '../../common/text/review-content-check';
import type { ReviewStatus } from '../../entities/CRM/CustomerReview';
import { AppointmentStatus } from '../../entities/enums';
import type { PatientPrincipal } from '../patient-auth/patient-auth.constants';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { publicClinicLogoUrl } from '../tenant/tenant-logo.util';
import type { SubmitReviewDto } from './dto/reviews.dto';

/** contracts/reviews.md rule 2 — a visit can be reviewed for 90 days after it was completed. */
export const REVIEW_WINDOW_DAYS = 90;
/** Rule 5 — at most this many reviews per patient in any 24 hours. */
export const REVIEW_DAILY_CAP = 5;
const PAGE_MAX = 50;
const DEFAULT_PAGE = 20;

export type ReviewNotAllowedReason = 'NOT_COMPLETED' | 'WINDOW_EXPIRED';

/**
 * Whether the visit itself can still be reviewed (status and window). Shared by the write route
 * and the `allowed.review` flag the appointment list shows.
 */
export function reviewWindowState(
  appointment: {
    status: string;
    completed_at?: Date | string | null;
    end_at: Date | string;
  },
  now = Date.now(),
): ReviewNotAllowedReason | null {
  if (appointment.status !== AppointmentStatus.COMPLETED)
    return 'NOT_COMPLETED';
  const done = new Date(appointment.completed_at ?? appointment.end_at);
  if (now - done.getTime() > REVIEW_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    return 'WINDOW_EXPIRED';
  return null;
}

/**
 * The appointment the review is for, reached only through a live SELF or DEPENDENT link of the
 * caller (a household number's unclaimed record is not the caller's visit), with the dependant
 * history rule (FR-F005) of every other portal read.
 */
const OWNED_APPOINTMENT_SQL = `
  SELECT a."id", a."tenantId", a."status"::text AS "status", a."completed_at", a."end_at",
         a."customerId", a."staffId", a."branchId"
    FROM "patient_customer_links" l
    JOIN "appointments" a
      ON a."customerId" = l."customerId" AND a."tenantId" = l."tenantId" AND a."deleted_at" IS NULL
   WHERE l."patient_id" = $1 AND l."revoked_at" IS NULL
     AND l."relationship" IN ('SELF', 'DEPENDENT')
     AND (l."relationship" <> 'DEPENDENT' OR l."link_source" <> 'PORTAL_BOOKING' OR a."created_at" >= l."created_at")
     AND a."id" = $2
   LIMIT 1`;

const MY_REVIEWS_SQL = `
  SELECT r."id", r."rating", r."doctor_rating", r."comment", r."reply", r."status", r."created_at",
         to_char(r."created_at", 'YYYY-MM-DD"T"HH24:MI:SS.US') AS "cursor_at",
         a."id" AS "appointment_id", a."start_at",
         t."id" AS "tenant_id", t."name" AS "clinic_name", t."slug" AS "clinic_slug", t."logo_url" AS "clinic_logo",
         u."full_name" AS "doctor_name", sp."public_slug" AS "doctor_slug"
    FROM "customer_reviews" r
    JOIN "appointments" a ON a."id" = r."appointment_id"
    JOIN "tenants" t ON t."id" = r."tenantId"
    LEFT JOIN "staff_profiles" sp ON sp."id" = r."staffId"
    LEFT JOIN "users" u ON u."id" = sp."user_id"
   WHERE r."patient_id" = $1 AND r."deleted_at" IS NULL`;

interface OwnedAppointment {
  id: string;
  tenantId: string;
  status: string;
  completed_at: Date | null;
  end_at: Date;
  customerId: string;
  staffId: string | null;
  branchId: string | null;
}

interface MyReviewRow {
  id: string;
  rating: number;
  doctor_rating: number | null;
  comment: string | null;
  reply: string | null;
  status: ReviewStatus;
  created_at: Date;
  /** `created_at` exactly as stored (a zone-less timestamp), for the keyset cursor. */
  cursor_at: string;
  appointment_id: string;
  start_at: Date;
  tenant_id: string;
  clinic_name: string;
  clinic_slug: string;
  clinic_logo: string | null;
  doctor_name: string | null;
  doctor_slug: string | null;
}

export interface MyReview {
  id: string;
  appointmentId: string;
  visitAt: string;
  clinic: { name: string; slug: string; logoUrl: string | null };
  doctor: { name: string | null; slug: string | null };
  clinicRating: number;
  doctorRating: number | null;
  comment: string | null;
  reply: string | null;
  status: ReviewStatus;
  createdAt: string;
}

/**
 * Spec 022 (T061) — the signed-in patient writes, lists and withdraws their verified reviews
 * (contracts/reviews.md). Every rule is checked here: the visit is the caller's (or their
 * dependant's) and was completed in the last 90 days, the clinic's plan includes reviews, one
 * review per appointment (database unique), five per patient per day, and the comment passes the
 * automated content checks or waits for a moderator.
 */
@Injectable()
export class PatientReviewsService {
  private readonly logger = new Logger(PatientReviewsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly access: AccessControlService,
    private readonly config: ConfigService,
  ) {}

  async submit(
    me: PatientPrincipal,
    appointmentId: string,
    dto: SubmitReviewDto,
  ): Promise<{ id: string; status: ReviewStatus }> {
    this.assertEnabled();
    if (!UUID_RE.test(appointmentId)) throw notFound();
    const [appt]: OwnedAppointment[] = await this.dataSource.query(
      OWNED_APPOINTMENT_SQL,
      [me.id, appointmentId],
    );
    if (!appt) throw notFound();

    const blocked = reviewWindowState(appt);
    if (blocked) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This visit cannot be reviewed.',
        publicContext: { reason: 'REVIEW_NOT_ALLOWED', detail: blocked },
      });
    }
    if (!(await this.reviewsEnabledFor(appt.tenantId))) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This clinic does not take reviews.',
        publicContext: { reason: 'REVIEWS_DISABLED' },
      });
    }

    const comment = dto.comment ?? null;
    // A doctor rating needs a doctor on the visit.
    const doctorRating = appt.staffId ? (dto.doctorRating ?? null) : null;

    return this.dataSource.transaction(async (em) => {
      await em.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `patient-reviews:${me.id}`,
      ]);
      const [{ count }]: Array<{ count: number }> = await em.query(
        `SELECT COUNT(*)::int AS "count" FROM "customer_reviews"
          WHERE "patient_id" = $1 AND "created_at" > now() - interval '24 hours'`,
        [me.id],
      );
      if (count >= REVIEW_DAILY_CAP) {
        throw new AppError(ErrorCode.RATE_LIMITED, {
          message:
            'You have written several reviews today. Please try again tomorrow.',
          status: HttpStatus.TOO_MANY_REQUESTS,
          publicContext: { reason: 'REVIEW_DAILY_LIMIT' },
        });
      }
      const previous: Array<{ comment: string }> = comment
        ? await em.query(
            `SELECT "comment" FROM "customer_reviews"
              WHERE "patient_id" = $1 AND "comment" IS NOT NULL
              ORDER BY "created_at" DESC LIMIT 50`,
            [me.id],
          )
        : [];
      const flags: ReviewCheckFlag[] = checkReviewComment(
        comment,
        previous.map((p) => p.comment),
      );
      const status: ReviewStatus = flags.length ? 'PENDING_CHECK' : 'PUBLISHED';

      const inserted: Array<{ id: string; status: ReviewStatus }> =
        await em.query(
          `INSERT INTO "customer_reviews"
             ("tenantId", "customerId", "appointment_id", "rating", "doctor_rating", "comment",
              "staffId", "branchId", "patient_id", "status", "published_at", "check_flags")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::varchar,
                   CASE WHEN $10::varchar = 'PUBLISHED' THEN now() END, $11::jsonb)
           ON CONFLICT ("appointment_id") DO NOTHING
           RETURNING "id", "status"`,
          [
            appt.tenantId,
            appt.customerId,
            appt.id,
            dto.clinicRating,
            doctorRating,
            comment,
            appt.staffId,
            appt.branchId,
            me.id,
            status,
            flags.length ? JSON.stringify(flags) : null,
          ],
        );
      const row = inserted[0];
      if (!row) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'This visit has already been reviewed.',
          publicContext: { reason: 'REVIEW_EXISTS' },
        });
      }
      this.logger.log({
        event: 'patient.review.submitted',
        status: row.status,
        flagged: flags.length > 0,
      });
      return { id: row.id, status: row.status };
    });
  }

  /** Withdraws one of the caller's reviews; idempotent. The row stays, for audit. */
  async withdraw(me: PatientPrincipal, reviewId: string): Promise<void> {
    this.assertEnabled();
    if (!UUID_RE.test(reviewId)) throw notFoundReview();
    const [, changed] = (await this.dataSource.query(
      `UPDATE "customer_reviews"
          SET "status" = 'REMOVED_BY_PATIENT', "updated_at" = now()
        WHERE "id" = $1 AND "patient_id" = $2 AND "deleted_at" IS NULL
          AND "status" <> 'REMOVED_BY_PATIENT'`,
      [reviewId, me.id],
    )) as [unknown, number];
    if (changed) return;
    const [mine] = await this.dataSource.query(
      `SELECT 1 FROM "customer_reviews" WHERE "id" = $1 AND "patient_id" = $2 AND "deleted_at" IS NULL`,
      [reviewId, me.id],
    );
    if (!mine) throw notFoundReview();
  }

  async listMine(
    me: PatientPrincipal,
    query: { cursor?: string; limit?: number },
  ): Promise<{ items: MyReview[]; nextCursor: string | null }> {
    this.assertEnabled();
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE, 1), PAGE_MAX);
    const cursor = decodeCursor(query.cursor);
    const rows: MyReviewRow[] = cursor
      ? await this.dataSource.query(
          `${MY_REVIEWS_SQL} AND (r."created_at", r."id") < ($2::timestamp, $3::uuid)
            ORDER BY r."created_at" DESC, r."id" DESC LIMIT $4`,
          [me.id, cursor.at, cursor.id, limit + 1],
        )
      : await this.dataSource.query(
          `${MY_REVIEWS_SQL} ORDER BY r."created_at" DESC, r."id" DESC LIMIT $2`,
          [me.id, limit + 1],
        );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        appointmentId: r.appointment_id,
        visitAt: new Date(r.start_at).toISOString(),
        clinic: {
          name: r.clinic_name,
          slug: r.clinic_slug,
          logoUrl: publicClinicLogoUrl(r.tenant_id, r.clinic_logo),
        },
        doctor: { name: r.doctor_name, slug: r.doctor_slug },
        clinicRating: Number(r.rating),
        doctorRating: r.doctor_rating == null ? null : Number(r.doctor_rating),
        comment: r.comment,
        reply: r.reply,
        status: r.status,
        createdAt: new Date(r.created_at).toISOString(),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor(last.cursor_at, last.id)
          : null,
    };
  }

  /** Rule 4 — the clinic's plan includes reviews (`FeatureKey.REVIEWS`). */
  async reviewsEnabledFor(tenantId: string): Promise<boolean> {
    const decision = await this.access.resolve(tenantId, FeatureKey.REVIEWS);
    return decision.allowed;
  }

  private assertEnabled(): void {
    if (this.config.get<string>('PATIENT_PORTAL_ENABLED') !== 'true')
      throw notFound();
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notFound(): AppError {
  return new AppError(ErrorCode.NOT_FOUND, {
    message: 'Appointment not found',
  });
}

function notFoundReview(): AppError {
  return new AppError(ErrorCode.NOT_FOUND, { message: 'Review not found' });
}

/**
 * `created_at` is a zone-less `timestamp`; the cursor carries its stored text, so the comparison
 * never depends on the server's time zone.
 */
function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
}

function decodeCursor(
  value: string | undefined,
): { at: string; id: string } | null {
  if (!value) return null;
  const [at, id] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  if (!at || !id || Number.isNaN(Date.parse(at)) || !UUID_RE.test(id)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'Invalid cursor',
    });
  }
  return { at, id };
}
