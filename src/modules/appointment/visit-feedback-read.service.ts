import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import {
  VISIT_FEEDBACK_ANSWERS,
  VisitFeedback,
  type VisitFeedbackAnswer,
} from '../../entities/CRM/VisitFeedback';
import { ListVisitFeedbackQueryDto } from './dto/list-visit-feedback.query.dto';

export interface VisitFeedbackRow {
  id: string;
  answer: VisitFeedbackAnswer;
  answer_text: string;
  created_at: Date;
  updated_at: Date;
  appointment: { id: string; start_at: Date | null };
  customer: { id: string; full_name: string | null } | null;
}

export interface VisitFeedbackPage {
  data: VisitFeedbackRow[];
  total: number;
  page: number;
  limit: number;
  /** How many answers of each kind the clinic has, whatever the filter. */
  counts: Record<VisitFeedbackAnswer, number>;
}

/**
 * WhatsApp journey audit, gap 8 — the clinic's view of the quick-reply answers
 * patients tapped on post-visit review requests (`VisitFeedbackService` writes
 * them). Read-only and tenant-scoped: every join repeats the tenant, so a row
 * can never surface another clinic's appointment or patient. Returns only the
 * patient's id and name, nothing else from their record.
 */
@Injectable()
export class VisitFeedbackReadService {
  constructor(
    @InjectRepository(VisitFeedback)
    private readonly feedback: Repository<VisitFeedback>,
  ) {}

  async list(
    tenantId: string,
    query: ListVisitFeedbackQueryDto,
  ): Promise<VisitFeedbackPage> {
    // Interpolated into the SQL below, so clamped to integers here whatever
    // the caller passed (the DTO already validates HTTP input).
    const page = Math.max(1, Math.trunc(Number(query.page) || 1));
    const limit = Math.min(
      100,
      Math.max(1, Math.trunc(Number(query.limit) || 20)),
    );
    const params: unknown[] = [tenantId];
    let filter = '';
    if (query.answer) {
      params.push(query.answer);
      filter = ` AND f."answer" = $${params.length}`;
    }

    const rows: Array<Record<string, unknown>> = await this.feedback.query(
      `SELECT f."id", f."answer", f."answer_text", f."created_at", f."updated_at",
              f."appointment_id", a."start_at",
              c."id" AS "customer_id", c."full_name"
         FROM "visit_feedback" f
         LEFT JOIN "appointments" a
                ON a."id" = f."appointment_id" AND a."tenantId" = f."tenant_id"
         LEFT JOIN "customers" c
                ON c."id" = f."customer_id" AND c."tenantId" = f."tenant_id"
        WHERE f."tenant_id" = $1${filter}
        ORDER BY f."updated_at" DESC, f."id"
        LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
      params,
    );

    const countRows: Array<{ answer: VisitFeedbackAnswer; n: string }> =
      await this.feedback.query(
        `SELECT "answer", COUNT(*)::text AS "n"
           FROM "visit_feedback"
          WHERE "tenant_id" = $1
          GROUP BY "answer"`,
        [tenantId],
      );
    const counts = Object.fromEntries(
      VISIT_FEEDBACK_ANSWERS.map((a) => [a, 0]),
    ) as Record<VisitFeedbackAnswer, number>;
    for (const r of countRows) counts[r.answer] = Number(r.n);

    const total = query.answer
      ? counts[query.answer]
      : Object.values(counts).reduce((s, n) => s + n, 0);

    return {
      data: rows.map((r) => ({
        id: r.id as string,
        answer: r.answer as VisitFeedbackAnswer,
        answer_text: r.answer_text as string,
        created_at: r.created_at as Date,
        updated_at: r.updated_at as Date,
        appointment: {
          id: r.appointment_id as string,
          start_at: (r.start_at as Date | null) ?? null,
        },
        customer: r.customer_id
          ? {
              id: r.customer_id as string,
              full_name: (r.full_name as string | null) ?? null,
            }
          : null,
      })),
      total,
      page,
      limit,
      counts,
    };
  }
}
