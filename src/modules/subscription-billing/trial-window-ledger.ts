import type { EntityManager } from 'typeorm';

import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import {
  TRIAL_MESSAGE_STAGE,
  TRIAL_MESSAGE_STATUS,
  TrialCancelReason,
  TrialMessageStage,
} from '../../entities/SaaS-Core/TrialEngagementMessage';
import { JOB, QUEUE } from '../../queue/queue.constants';
import { trialMessageOutboxKey } from './trial-engagement-keys';

export interface ClaimWindowMessageInput {
  tenantId: string;
  stage: TrialMessageStage;
  sequence: number;
  dueAt: Date;
  /** `tenants.trial_ends_at` at claim time — a later change makes the message stale. */
  trialEndsAt: Date;
  /** `null` = deliver it; a reason = record it CANCELLED and deliver nothing. */
  cancelReason: TrialCancelReason | null;
}

/**
 * After the super admin MOVES a clinic's trial end, makes the messages that
 * were never delivered claimable again against the new window.
 *
 * Why this is needed: a ledger row snapshots `trial_ends_at`, and delivery
 * cancels a row whose snapshot no longer matches (WINDOW_CHANGED) — while the
 * unique identity `(tenant, stage, sequence)` stops the sweep from claiming that
 * slot a second time. Without this, an extended trial would lose its remaining
 * reminders and, worse, its "trial ended" notice for the NEW end.
 *
 * Removes, for the clinic's own trial (no subscription) only:
 *  - PENDING rows — claimed, not yet picked up (their outbox job finds no row
 *    and does nothing: `deliver` logs "no longer exists");
 *  - the ENDED row when it is CANCELLED — an unsent notice for an old end.
 * Never removes a row that was sent or is being sent (the clinic keeps what it
 * already received and is not told the same thing twice), nor a MISSED
 * reminder from the past (it is the trace of a worker that was down).
 *
 * Returns how many rows were released.
 */
export async function releaseUnsentWindowMessages(
  manager: EntityManager,
  tenantId: string,
): Promise<number> {
  const rows: unknown[] = await manager.query(
    `DELETE FROM trial_engagement_messages
      WHERE tenant_id = $1
        AND subscription_id IS NULL
        AND (
              status = $2
           OR (stage = $3 AND status = $4)
        )
    RETURNING id`,
    [
      tenantId,
      TRIAL_MESSAGE_STATUS.PENDING,
      TRIAL_MESSAGE_STAGE.ENDED,
      TRIAL_MESSAGE_STATUS.CANCELLED,
    ],
  );
  return (Array.isArray(rows[0]) ? (rows[0] as unknown[]) : rows).length;
}

/**
 * Claims ONE clinic-trial message into the ledger — and, when it is to be
 * delivered, writes its outbox row in the SAME transaction. The single writer
 * for both the sweep and the approval hook, so the two cannot disagree on the
 * SQL or on the idempotency rule.
 *
 * Exactly once: `UQ_trial_engagement_messages_clinic_trial` (a partial unique
 * index on `(tenant_id, stage, sequence)` for rows with no subscription) makes
 * `ON CONFLICT DO NOTHING` return nothing for a second claimant, whichever of
 * the sweep, a second sweep replica or the approval hook got there first.
 *
 * Returns the new row's id, or `null` when it already existed.
 */
export async function claimWindowMessage(
  manager: EntityManager,
  input: ClaimWindowMessageInput,
): Promise<string | null> {
  const cancelled = input.cancelReason !== null;
  const rows: { id: string }[] = await manager.query(
    `INSERT INTO trial_engagement_messages
       (tenant_id, stage, sequence, due_at, trial_ends_at, status, cancel_reason, processed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, ${cancelled ? 'now()' : 'NULL'})
     ON CONFLICT (tenant_id, stage, sequence) WHERE subscription_id IS NULL DO NOTHING
     RETURNING id`,
    [
      input.tenantId,
      input.stage,
      input.sequence,
      input.dueAt,
      input.trialEndsAt,
      cancelled ? TRIAL_MESSAGE_STATUS.CANCELLED : TRIAL_MESSAGE_STATUS.PENDING,
      input.cancelReason,
    ],
  );
  const id = rows[0]?.id;
  if (!id) return null;

  if (!cancelled) {
    await manager.save(
      manager.create(OutboxJob, {
        queue: QUEUE.PLATFORM,
        job_name: JOB.PLATFORM_TRIAL_MESSAGE,
        dedupe_key: trialMessageOutboxKey(id),
        payload: { messageId: id },
      }),
    );
  }
  return id;
}
