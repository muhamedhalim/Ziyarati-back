import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { ReviewStatus } from '../../entities/CRM/CustomerReview';
import type { ReviewReportReason } from '../../entities/CRM/ReviewReport';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
  type PlatformAdminAuditAction,
} from '../platform/platform-admin-audit.service';
import type { PlatformReviewsQueryDto } from './dto/review-moderation.dto';

/** contracts/reviews.md — this many clinic reports put a review in the moderators' "reported" filter. */
export const REVIEW_REPORT_QUEUE_THRESHOLD = 3;

type Decision = 'hide' | 'restore' | 'publish';

/** Which status each decision moves a review from, and to. Anything else is a 409. */
const DECISIONS: Record<
  Decision,
  {
    from: readonly ReviewStatus[];
    to: ReviewStatus;
    audit: PlatformAdminAuditAction;
  }
> = {
  hide: {
    from: ['PUBLISHED', 'PENDING_CHECK'],
    to: 'HIDDEN',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.REVIEW_HIDE,
  },
  restore: {
    from: ['HIDDEN'],
    to: 'PUBLISHED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.REVIEW_RESTORE,
  },
  publish: {
    from: ['PENDING_CHECK'],
    to: 'PUBLISHED',
    audit: PLATFORM_ADMIN_AUDIT_ACTION.REVIEW_PUBLISH,
  },
};

export interface ModerationItem {
  id: string;
  clinic: { id: string; name: string; slug: string | null };
  doctor: { name: string | null } | null;
  authorName: string | null;
  verifiedPatient: boolean;
  clinicRating: number;
  doctorRating: number | null;
  comment: string | null;
  reply: string | null;
  status: ReviewStatus;
  checkFlags: string[];
  reportCount: number;
  reportReasons: ReviewReportReason[];
  moderationReason: string | null;
  createdAt: string;
  publishedAt: string | null;
}

/**
 * Spec 022 (T063) — the platform's moderation of verified reviews and the clinics' reports
 * (contracts/reviews.md §Moderation, §Clinic). Moderators hide, restore and publish, each with an
 * `audit_logs` row written in the same transaction; a clinic only reports a review on its own
 * clinic, once per staff member, and can never hide, edit or delete one.
 */
@Injectable()
export class ReviewModerationService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: PlatformAdminAuditService,
  ) {}

  async list(query: PlatformReviewsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [
      query.status ?? null,
      query.tenantId ?? null,
      query.reported ? REVIEW_REPORT_QUEUE_THRESHOLD : null,
    ];
    const where = `r."deleted_at" IS NULL
      AND ($1::varchar IS NULL OR r."status" = $1)
      AND ($2::uuid IS NULL OR r."tenantId" = $2)
      AND ($3::int IS NULL OR r."report_count" >= $3)`;
    const [rows, [{ total }]] = await Promise.all([
      this.dataSource.query(
        `SELECT r."id", r."rating", r."doctor_rating", r."comment", r."reply", r."status",
                r."check_flags", r."report_count", r."moderation_reason", r."created_at",
                r."published_at", r."patient_id",
                t."id" AS "tenant_id", t."name" AS "tenant_name", t."slug" AS "tenant_slug",
                u."full_name" AS "doctor_name", c."full_name" AS "author_name",
                COALESCE((SELECT array_agg(DISTINCT rr."reason") FROM "review_reports" rr
                           WHERE rr."review_id" = r."id"), '{}') AS "report_reasons"
           FROM "customer_reviews" r
           JOIN "tenants" t ON t."id" = r."tenantId"
           LEFT JOIN "customers" c ON c."id" = r."customerId"
           LEFT JOIN "staff_profiles" sp ON sp."id" = r."staffId"
           LEFT JOIN "users" u ON u."id" = sp."user_id"
          WHERE ${where}
          ORDER BY r."report_count" DESC, r."created_at" DESC, r."id" DESC
          LIMIT $4 OFFSET $5`,
        [...params, limit, (page - 1) * limit],
      ) as Promise<Array<Record<string, unknown>>>,
      this.dataSource.query(
        `SELECT COUNT(*)::int AS "total" FROM "customer_reviews" r WHERE ${where}`,
        params,
      ) as Promise<Array<{ total: number }>>,
    ]);
    return {
      data: rows.map(toItem),
      total,
      page,
      limit,
    };
  }

  decide(
    id: string,
    actorUserId: string,
    decision: Decision,
    reason?: string,
  ): Promise<{ id: string; status: ReviewStatus }> {
    const rule = DECISIONS[decision];
    return this.dataSource.transaction(async (em: EntityManager) => {
      const [current]: Array<{ status: ReviewStatus; tenantId: string }> =
        await em.query(
          `SELECT "status", "tenantId" FROM "customer_reviews"
            WHERE "id" = $1 AND "deleted_at" IS NULL FOR UPDATE`,
          [id],
        );
      if (!current) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Review not found',
        });
      }
      if (!rule.from.includes(current.status)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: `A ${current.status} review cannot be ${decision === 'hide' ? 'hidden' : decision === 'restore' ? 'restored' : 'published'}.`,
          publicContext: {
            reason: 'INVALID_TRANSITION',
            status: current.status,
          },
        });
      }
      await em.query(
        `UPDATE "customer_reviews"
            SET "status" = $2::varchar, "moderated_by" = $3, "moderation_reason" = $4, "updated_at" = now(),
                "published_at" = CASE WHEN $2::varchar = 'PUBLISHED' THEN COALESCE("published_at", now())
                                      ELSE "published_at" END
          WHERE "id" = $1`,
        [id, rule.to, actorUserId, reason ?? null],
      );
      await this.audit.record(
        {
          action: rule.audit,
          userId: actorUserId,
          entityType: 'CustomerReview',
          entityId: id,
          tenantId: current.tenantId,
          before: { status: current.status },
          after: { status: rule.to, reason: reason ?? null },
        },
        em,
      );
      return { id, status: rule.to };
    });
  }

  /**
   * A clinic reports a review on its own clinic (another clinic's review is a 404). Once per staff
   * member: a second report by the same person changes nothing. Returns the review's report count.
   */
  async report(
    tenantId: string,
    reviewId: string,
    userId: string,
    reason: ReviewReportReason,
    note?: string,
  ): Promise<{ reportCount: number }> {
    return this.dataSource.transaction(async (em) => {
      const [review] = await em.query(
        `SELECT 1 FROM "customer_reviews"
          WHERE "id" = $1 AND "tenantId" = $2 AND "deleted_at" IS NULL FOR UPDATE`,
        [reviewId, tenantId],
      );
      if (!review) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Review not found',
        });
      }
      await em.query(
        `INSERT INTO "review_reports" ("review_id", "tenantId", "reported_by", "reason", "note")
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT ("review_id", "reported_by") DO NOTHING`,
        [reviewId, tenantId, userId, reason, note ?? null],
      );
      // An UPDATE … RETURNING answers `[rows, affected]` through the pg driver.
      const [rows] = (await em.query(
        `UPDATE "customer_reviews"
            SET "report_count" = (SELECT COUNT(*) FROM "review_reports" WHERE "review_id" = $1)
          WHERE "id" = $1
          RETURNING "report_count" AS "count"`,
        [reviewId],
      )) as [Array<{ count: number }>, number];
      return { reportCount: Number(rows[0]?.count ?? 0) };
    });
  }
}

function toItem(r: Record<string, unknown>): ModerationItem {
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    id: r.id as string,
    clinic: {
      id: r.tenant_id as string,
      name: r.tenant_name as string,
      slug: (r.tenant_slug as string | null) ?? null,
    },
    doctor: r.doctor_name ? { name: r.doctor_name as string } : null,
    authorName: (r.author_name as string | null) ?? null,
    verifiedPatient: r.patient_id != null,
    clinicRating: Number(r.rating),
    doctorRating: r.doctor_rating == null ? null : Number(r.doctor_rating),
    comment: (r.comment as string | null) ?? null,
    reply: (r.reply as string | null) ?? null,
    status: r.status as ReviewStatus,
    checkFlags: (r.check_flags as string[] | null) ?? [],
    reportCount: Number(r.report_count ?? 0),
    reportReasons: (r.report_reasons as ReviewReportReason[] | null) ?? [],
    moderationReason: (r.moderation_reason as string | null) ?? null,
    createdAt: iso(r.created_at)!,
    publishedAt: iso(r.published_at),
  };
}
