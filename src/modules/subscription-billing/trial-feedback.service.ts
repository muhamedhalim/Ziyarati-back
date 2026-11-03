import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';

import { SubmitTrialFeedbackDto } from './dto/trial-feedback.dto';
import { daysRemaining } from './trial-engagement.schedule';

export interface TrialFeedbackView {
  /** The live trial the answer would attach to; null when the clinic has none. */
  trial: { endsAt: Date; daysRemaining: number } | null;
  /** The clinic's stored answer, if any — still shown after the trial has ended. */
  feedback: { rating: number; comment: string | null; updatedAt: Date } | null;
  /** True only while there is a live trial to answer for. */
  canSubmit: boolean;
}

interface LiveTrialRow {
  id: string;
  ends_at: Date;
}

/**
 * Owner-side feedback on the free trial (`GET`/`PUT /subscriptions/trial-feedback`).
 *
 * Every lookup is keyed on the tenant id the controller takes from the
 * authenticated session; nothing in the request body or query can select a
 * tenant or subscription. The subscription is resolved here — the clinic's own
 * TRIAL row — so there is no id to tamper with (no IDOR surface). One answer
 * per trial is enforced by `UQ_trial_feedback_subscription`, so a second
 * submission is an upsert, never a duplicate.
 */
@Injectable()
export class TrialFeedbackService {
  constructor(private readonly dataSource: DataSource) {}

  async get(
    tenantId: string,
    now: Date = new Date(),
  ): Promise<TrialFeedbackView> {
    const [trial, feedback] = await Promise.all([
      this.findLiveTrial(tenantId),
      this.findFeedback(tenantId),
    ]);
    return {
      trial: trial
        ? {
            endsAt: trial.ends_at,
            daysRemaining: daysRemaining(trial.ends_at, now),
          }
        : null,
      feedback,
      canSubmit: trial !== null,
    };
  }

  async submit(
    tenantId: string,
    userId: string,
    dto: SubmitTrialFeedbackDto,
    now: Date = new Date(),
  ): Promise<TrialFeedbackView> {
    const trial = await this.findLiveTrial(tenantId);
    if (!trial) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'There is no active free trial to give feedback on.',
      });
    }

    // The message the owner answered from is optional context. It is trusted
    // only when it belongs to THIS tenant's THIS trial — a foreign or unknown
    // id is dropped silently rather than failing the owner's answer.
    let sourceMessageId: string | null = null;
    if (dto.messageId) {
      const owned: { id: string }[] = await this.dataSource.query(
        `SELECT id FROM trial_engagement_messages
          WHERE id = $1 AND tenant_id = $2 AND subscription_id = $3`,
        [dto.messageId, tenantId, trial.id],
      );
      sourceMessageId = owned[0]?.id ?? null;
    }

    await this.dataSource.query(
      `INSERT INTO trial_feedback
         (tenant_id, subscription_id, submitted_by_user_id, rating, comment, source_message_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (subscription_id) DO UPDATE SET
         rating = EXCLUDED.rating,
         comment = EXCLUDED.comment,
         submitted_by_user_id = EXCLUDED.submitted_by_user_id,
         source_message_id = COALESCE(EXCLUDED.source_message_id, trial_feedback.source_message_id),
         updated_at = now()`,
      [
        tenantId,
        trial.id,
        userId,
        dto.rating,
        dto.comment ?? null,
        sourceMessageId,
      ],
    );
    return this.get(tenantId, now);
  }

  /** The clinic's TRIAL subscription, or null. Soft-deleted rows never count. */
  private async findLiveTrial(tenantId: string): Promise<LiveTrialRow | null> {
    const rows: LiveTrialRow[] = await this.dataSource.query(
      `SELECT id, ends_at FROM subscriptions
        WHERE "tenantId" = $1 AND status = 'TRIAL' AND deleted_at IS NULL
        ORDER BY created_at DESC
        LIMIT 1`,
      [tenantId],
    );
    return rows[0] ?? null;
  }

  private async findFeedback(
    tenantId: string,
  ): Promise<TrialFeedbackView['feedback']> {
    const rows: {
      rating: number;
      comment: string | null;
      updated_at: Date;
    }[] = await this.dataSource.query(
      `SELECT rating, comment, updated_at FROM trial_feedback
        WHERE tenant_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [tenantId],
    );
    const row = rows[0];
    return row
      ? { rating: row.rating, comment: row.comment, updatedAt: row.updated_at }
      : null;
  }
}
