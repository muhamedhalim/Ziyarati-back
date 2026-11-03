import { Injectable, Logger } from '@nestjs/common';
import { isEmail } from 'class-validator';
import { DataSource } from 'typeorm';

import { MetricsService } from '../../metrics/metrics.service';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import {
  TRIAL_MESSAGE_STAGE,
  TRIAL_MESSAGE_STATUS,
  TrialMessageStage,
} from '../../entities/SaaS-Core/TrialEngagementMessage';
import { JOB, QUEUE } from '../../queue/queue.constants';
import { EmailService } from '../email/email.service';
import { EmailSuppressionService } from '../email/email-suppression.service';
import {
  NOTIFICATION_CATEGORY,
  resolveNotificationLocale,
} from '../notifications/internal/notification-keys';
import { InternalNotificationService } from '../notifications/internal/internal-notification.service';
import { SystemSettingService } from '../platform/system-setting.service';
import { safeZone } from '../scheduling/timezone.util';
import { BillingModeService } from './billing-mode.service';
import {
  TrialEngagementConfig,
  resolveTrialEngagementConfig,
} from './trial-engagement.config';
import {
  trialMessageEmailKey,
  trialMessageOutboxKey,
} from './trial-engagement-keys';
import {
  TrialWindow,
  computeDueMessage,
  daysRemaining,
  elapsedPercent,
  slotKey,
  trialDurationDays,
} from './trial-engagement.schedule';

/**
 * A tenant a trial message may go to: not deleted, and neither rejected nor
 * suspended, nor an approved clinic that has since been deactivated.
 *
 * Deliberately NOT "`is_active = true`": a clinic still awaiting verification is
 * inactive, yet billing is reachable to it on purpose (`SubscriptionController`
 * skips `ActiveTenantGuard`), so it can start a trial — and the owner who just
 * did so is exactly who the welcome is for.
 *
 * ONE definition, used by the sweep's candidate query and by `deliver()`'s
 * staleness check, so a message is claimed and delivered under the same rule.
 */
export const tenantEligibleSql = (alias: string): string =>
  `${alias}.deleted_at IS NULL
   AND ${alias}.approval_status::text NOT IN ('REJECTED','SUSPENDED')
   AND NOT (${alias}.approval_status::text = 'APPROVED' AND ${alias}.is_active = false)`;

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/** Channel states in which that channel needs no further work. */
const IN_APP_DONE = ['CREATED', 'DUPLICATE', 'MUTED', 'NO_RECIPIENT'];
const EMAIL_DONE = [
  'QUEUED',
  'SKIPPED_NO_ADDRESS',
  'SKIPPED_INVALID',
  'SKIPPED_SUPPRESSED',
  'SKIPPED_OPTED_OUT',
];

const CATALOG_KEY: Record<
  TrialMessageStage,
  'TRIAL_STARTED' | 'TRIAL_FOLLOW_UP' | 'TRIAL_ENDING'
> = {
  WELCOME: 'TRIAL_STARTED',
  FOLLOW_UP: 'TRIAL_FOLLOW_UP',
  FINAL: 'TRIAL_ENDING',
};

const METRIC_STAGE: Record<
  TrialMessageStage,
  'welcome' | 'follow_up' | 'final'
> = {
  WELCOME: 'welcome',
  FOLLOW_UP: 'follow_up',
  FINAL: 'final',
};

export interface TrialSweepResult {
  claimed: number;
  batches: number;
  /** Set when the sweep did nothing on purpose. */
  skipped?: 'disabled' | 'free_mode';
  /**
   * Set (to true) when the sweep stopped at `maxBatches` with live trials still
   * unread. Those trials were not evaluated this tick, and — unlike the
   * free-access sweep, which marks a row as it claims it — a trial's already-
   * claimed message keeps it in the candidate set, so the same first rows are
   * read again next tick. The default cap is therefore far above any realistic
   * number of concurrent trials (one per clinic, ever), and hitting it is logged
   * as a warning rather than left silent.
   */
  truncated?: true;
}

export interface TrialMessageJob {
  messageId: string;
}

interface CandidateRow {
  id: string;
  tenant_id: string;
  starts_at: Date;
  ends_at: Date;
}

interface DeliverableRow {
  id: string;
  tenant_id: string;
  subscription_id: string;
  stage: TrialMessageStage;
  sequence: number;
  status: string;
  in_app_status: string;
  email_status: string;
  trial_ends_at: Date;
  sub_status: string;
  sub_deleted_at: Date | null;
  starts_at: Date;
  ends_at: Date;
  tenant_name: string;
  contact_email: string | null;
  default_timezone: string | null;
  default_language: string | null;
  tenant_eligible: boolean;
}

/**
 * Claims and delivers the free-trial messages (welcome, follow-ups, final) for
 * clinic owners — in-app and email, each channel tracked on its own. Worker-only
 * (provided in `WorkerModule`, like `FreeAccessNoticeService`, which this is
 * modelled on) so the API never needs `InternalNotificationService`'s dependency
 * graph and `SubscriptionBillingModule` never imports `NotificationsModule`.
 *
 * TWO JOBS, ONE LEDGER.
 *   - `sweep()` (repeatable job): for every live TRIAL, asks the pure schedule
 *     module `computeDueMessage` which message is due and, if the ledger does not
 *     have it yet, inserts the ledger row and its outbox row in ONE transaction.
 *     It contains no cadence logic of its own.
 *   - `deliver()` (per-message job): re-reads everything fresh, re-checks that
 *     the message still describes reality, then sends each channel that is not
 *     already done.
 *
 * EXACTLY ONCE, with no in-process lock: the ledger's UNIQUE
 * `(subscription_id, stage, sequence)` makes a message claimable once however
 * many sweeps run; the outbox `dedupe_key` is the BullMQ jobId; and each channel
 * has its own database constraint (`email_logs.idempotency_key`,
 * `in_app_notifications (recipient_user_id, dedupe_key)`), so a redelivered job
 * cannot produce a second email or notification. Channel states recorded on the
 * ledger row let a retry skip a channel that already succeeded, so an email
 * failure never re-notifies in-app and vice versa.
 *
 * COST. The sweep reads the live trials in keyset batches over the partial index
 * `idx_subscriptions_trial_live` and one ledger lookup per batch; it writes only
 * for a message that is actually due and not yet claimed. It scales with the
 * number of trials in flight (one per clinic, ever), not with all clinics.
 *
 * "SENT" is provider acceptance. There is no delivered/read signal for email
 * (SES bounces only feed suppression), so nothing here claims the message
 * reached an inbox.
 */
@Injectable()
export class TrialEngagementService {
  private readonly logger = new Logger(TrialEngagementService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications: InternalNotificationService,
    private readonly email: EmailService,
    private readonly suppression: EmailSuppressionService,
    private readonly settings: SystemSettingService,
    private readonly billingMode: BillingModeService,
    private readonly metrics: MetricsService,
  ) {}

  // ───────────────────────────────── sweep ─────────────────────────────────── //

  async sweep(
    opts: { batch?: number; maxBatches?: number; now?: Date } = {},
  ): Promise<TrialSweepResult> {
    const cfg = await resolveTrialEngagementConfig(
      this.settings,
      this.billingMode,
    );
    if (!cfg.active) {
      return {
        claimed: 0,
        batches: 0,
        skipped: cfg.enabled ? 'free_mode' : 'disabled',
      };
    }

    const now = opts.now ?? new Date();
    const batchSize = opts.batch ?? 200;
    const maxBatches = opts.maxBatches ?? 1000; // 200,000 live trials
    let claimed = 0;
    let batches = 0;
    let cursor = NIL_UUID;
    let lastBatchFull = false;

    while (batches < maxBatches) {
      const rows: CandidateRow[] = await this.dataSource.query(
        `SELECT s.id, s."tenantId" AS tenant_id, s.starts_at, s.ends_at
         FROM subscriptions s
         JOIN tenants t ON t.id = s."tenantId" AND ${tenantEligibleSql('t')}
         WHERE s.status = 'TRIAL' AND s.deleted_at IS NULL
           AND s.ends_at > $1 AND s.id > $2::uuid
         ORDER BY s.id
         LIMIT $3`,
        [now, cursor, batchSize],
      );
      batches++;
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1].id;

      claimed += await this.claimDue(rows, now, cfg);
      lastBatchFull = rows.length === batchSize;
      if (!lastBatchFull) break;
    }

    if (lastBatchFull && batches >= maxBatches) {
      this.logger.warn(
        `trial engagement sweep stopped at maxBatches=${maxBatches} with live trials left unread — raise the cap`,
      );
      return { claimed, batches, truncated: true };
    }
    return { claimed, batches };
  }

  /** Works out each row's due message, drops the ones already in the ledger, and claims the rest in one transaction. */
  private async claimDue(
    rows: CandidateRow[],
    now: Date,
    cfg: TrialEngagementConfig,
  ): Promise<number> {
    const due = rows.flatMap((row) => {
      const slot = computeDueMessage(
        { startsAt: new Date(row.starts_at), endsAt: new Date(row.ends_at) },
        now,
        { followUpIntervalDays: cfg.followUpIntervalDays },
      );
      return slot ? [{ row, slot }] : [];
    });
    if (due.length === 0) return 0;

    // One lookup for the whole batch (no N+1). Purely an optimisation: the
    // INSERT below is what guarantees uniqueness.
    const existing: {
      subscription_id: string;
      stage: string;
      sequence: number;
    }[] = await this.dataSource.query(
      `SELECT subscription_id, stage, sequence
         FROM trial_engagement_messages
         WHERE subscription_id = ANY($1::uuid[])`,
      [due.map((d) => d.row.id)],
    );
    const have = new Set(
      existing.map(
        (e) =>
          `${e.subscription_id}|${slotKey(e as { stage: TrialMessageStage; sequence: number })}`,
      ),
    );
    const fresh = due.filter(
      (d) => !have.has(`${d.row.id}|${slotKey(d.slot)}`),
    );
    if (fresh.length === 0) return 0;

    return this.dataSource.transaction(async (manager) => {
      let inserted = 0;
      for (const { row, slot } of fresh) {
        const result: { id: string }[] = await manager.query(
          `INSERT INTO trial_engagement_messages
             (tenant_id, subscription_id, stage, sequence, due_at, trial_ends_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (subscription_id, stage, sequence) DO NOTHING
           RETURNING id`,
          [
            row.tenant_id,
            row.id,
            slot.stage,
            slot.sequence,
            slot.dueAt,
            row.ends_at,
          ],
        );
        if (result.length === 0) continue; // another sweep claimed it first

        const messageId = result[0].id;
        await manager.save(
          manager.create(OutboxJob, {
            queue: QUEUE.PLATFORM,
            job_name: JOB.PLATFORM_TRIAL_MESSAGE,
            dedupe_key: trialMessageOutboxKey(messageId),
            payload: { messageId },
          }),
        );
        inserted++;
        this.metrics.recordTrialMessage(
          METRIC_STAGE[slot.stage],
          'sweep',
          'claimed',
        );
      }
      return inserted;
    });
  }

  // ──────────────────────────────── deliver ────────────────────────────────── //

  /**
   * Delivers one ledger message. Throws when a channel failed, so BullMQ's
   * attempts/backoff retry the job; channels that already succeeded are skipped
   * on the retry. Returns normally for a message that is gone, finished or stale.
   */
  async deliver(
    job: TrialMessageJob,
    opts: { now?: Date } = {},
  ): Promise<void> {
    const now = opts.now ?? new Date();
    const row = await this.load(job.messageId);
    if (!row) {
      this.logger.warn(
        `trial message ${job.messageId} no longer exists — nothing to deliver`,
      );
      return;
    }
    const stage = row.stage;
    const metricStage = METRIC_STAGE[stage];

    if (
      row.status === TRIAL_MESSAGE_STATUS.SENT ||
      row.status === TRIAL_MESSAGE_STATUS.CANCELLED
    ) {
      return; // a redelivered job for a message already finished
    }

    const cfg = await resolveTrialEngagementConfig(
      this.settings,
      this.billingMode,
    );
    if (this.isStale(row, now, cfg)) {
      await this.finish(row.id, TRIAL_MESSAGE_STATUS.CANCELLED);
      this.metrics.recordTrialMessage(metricStage, 'in_app', 'stale');
      this.metrics.recordTrialMessage(metricStage, 'email', 'stale');
      this.logger.log(`trial message ${row.id} stage=${stage} outcome=stale`);
      return;
    }

    await this.dataSource.query(
      `UPDATE trial_engagement_messages
       SET status = $2, attempts = attempts + 1
       WHERE id = $1 AND status NOT IN ('SENT','CANCELLED')`,
      [row.id, TRIAL_MESSAGE_STATUS.PROCESSING],
    );

    const trial: TrialWindow = {
      startsAt: new Date(row.starts_at),
      endsAt: new Date(row.ends_at),
    };
    const owner = await this.findOwner(row);
    const locale = resolveNotificationLocale(
      owner?.preferred_locale ?? row.default_language,
    );
    const facts = {
      clinicName: row.tenant_name,
      daysRemaining: daysRemaining(trial.endsAt, now),
      durationDays: trialDurationDays(trial),
      progressPercent: elapsedPercent(trial, now),
      endsOn: calendarDateInZone(trial.endsAt, safeZone(row.default_timezone)),
    };

    const failures: string[] = [];

    if (!IN_APP_DONE.includes(row.in_app_status)) {
      try {
        await this.deliverInApp(row, facts);
      } catch (err) {
        failures.push(`in-app: ${(err as Error).message}`);
      }
    }
    if (!EMAIL_DONE.includes(row.email_status)) {
      try {
        await this.deliverEmail(row, owner, locale, facts);
      } catch (err) {
        failures.push(`email: ${(err as Error).message}`);
      }
    }

    if (failures.length > 0) {
      const reason = scrub(failures.join(' | '));
      await this.dataSource.query(
        `UPDATE trial_engagement_messages SET last_error = $2 WHERE id = $1`,
        [row.id, reason],
      );
      // Propagates to BullMQ's attempts/backoff; the channels that did succeed
      // are recorded and will be skipped next time.
      throw new Error(
        `trial message ${row.id} (${stage}) delivery failed: ${reason}`,
      );
    }

    await this.finish(row.id, TRIAL_MESSAGE_STATUS.SENT);
  }

  /** The job exhausted its retries — record it, so the admin view shows FAILED rather than a message stuck in PROCESSING. */
  async markFailed(messageId: string, err: Error): Promise<void> {
    await this.dataSource.query(
      `UPDATE trial_engagement_messages
       SET status = $2, last_error = $3, processed_at = now()
       WHERE id = $1 AND status NOT IN ('SENT','CANCELLED')`,
      [
        messageId,
        TRIAL_MESSAGE_STATUS.FAILED,
        scrub(err?.message ?? 'unknown error'),
      ],
    );
  }

  // ─────────────────────────────── in-app channel ─────────────────────────── //

  private async deliverInApp(
    row: DeliverableRow,
    facts: { clinicName: string; daysRemaining: number; endsOn: string },
  ): Promise<void> {
    const metricStage = METRIC_STAGE[row.stage];
    const result = await this.notifications.emit(CATALOG_KEY[row.stage], {
      tenantId: row.tenant_id,
      variables: {
        clinicName: facts.clinicName,
        daysRemaining: String(facts.daysRemaining),
        endsOn: facts.endsOn,
      },
      refs: { messageId: row.id, subscriptionId: row.subscription_id },
    });

    if (result.error) {
      await this.setChannel(row.id, 'in_app_status', 'FAILED');
      this.metrics.recordTrialMessage(metricStage, 'in_app', 'failed');
      throw new Error(result.error);
    }

    let status: string;
    let outcome: 'sent' | 'duplicate' | 'no_recipient' | 'muted';
    if (result.resolved === 0) {
      status = 'NO_RECIPIENT';
      outcome = 'no_recipient';
    } else if (result.created > 0) {
      status = 'CREATED';
      outcome = 'sent';
    } else if (result.suppressed >= result.resolved) {
      status = 'MUTED';
      outcome = 'muted';
    } else {
      status = 'DUPLICATE';
      outcome = 'duplicate';
    }
    await this.setChannel(row.id, 'in_app_status', status);
    this.metrics.recordTrialMessage(metricStage, 'in_app', outcome);
  }

  // ─────────────────────────────── email channel ──────────────────────────── //

  private async deliverEmail(
    row: DeliverableRow,
    owner: { id: string; full_name: string | null } | null,
    locale: string,
    facts: {
      clinicName: string;
      daysRemaining: number;
      durationDays: number;
      progressPercent: number;
      endsOn: string;
    },
  ): Promise<void> {
    const metricStage = METRIC_STAGE[row.stage];
    const skip = async (status: string) => {
      await this.setChannel(row.id, 'email_status', status);
      this.metrics.recordTrialMessage(metricStage, 'email', 'skipped');
    };

    const to = row.contact_email?.trim();
    if (!to) return skip('SKIPPED_NO_ADDRESS');
    if (!isEmail(to)) return skip('SKIPPED_INVALID');
    if (await this.suppression.isSuppressed(row.tenant_id, to)) {
      return skip('SKIPPED_SUPPRESSED');
    }
    // Only the follow-up is optional; the welcome and the final notice are
    // service messages about the clinic's own access.
    if (
      row.stage === TRIAL_MESSAGE_STAGE.FOLLOW_UP &&
      owner &&
      (await this.hasMutedTrial(owner.id))
    ) {
      return skip('SKIPPED_OPTED_OUT');
    }

    const dispatched = await this.email.sendTrialEngagement({
      to,
      name: owner?.full_name ?? undefined,
      stage: row.stage,
      clinicName: facts.clinicName,
      daysRemaining: facts.daysRemaining,
      durationDays: facts.durationDays,
      progressPercent: facts.progressPercent,
      endsOn: facts.endsOn,
      tenantId: row.tenant_id,
      locale,
      idempotencyKey: trialMessageEmailKey(row.id),
    });
    if (!dispatched) {
      await this.setChannel(row.id, 'email_status', 'FAILED');
      this.metrics.recordTrialMessage(metricStage, 'email', 'failed');
      throw new Error('email could not be queued');
    }
    // "QUEUED" = handed to the email queue. Whether the provider accepted it is
    // `email_logs.status`, which the admin view joins by this key.
    await this.setChannel(row.id, 'email_status', 'QUEUED');
    this.metrics.recordTrialMessage(metricStage, 'email', 'sent');
  }

  // ─────────────────────────────── data access ────────────────────────────── //

  private load(messageId: string): Promise<DeliverableRow | null> {
    return this.dataSource
      .query(
        `SELECT m.id, m.tenant_id, m.subscription_id, m.stage, m.sequence, m.status,
                m.in_app_status, m.email_status, m.trial_ends_at,
                s.status::text AS sub_status, s.deleted_at AS sub_deleted_at,
                s.starts_at, s.ends_at,
                t.name AS tenant_name, t.contact_email, t.default_timezone,
                ts.default_language,
                (${tenantEligibleSql('t')}) AS tenant_eligible
         FROM trial_engagement_messages m
         JOIN subscriptions s ON s.id = m.subscription_id
         JOIN tenants t ON t.id = m.tenant_id
         LEFT JOIN tenant_settings ts ON ts.tenant_id = m.tenant_id
         WHERE m.id = $1`,
        [messageId],
      )
      .then((rows: DeliverableRow[]) => rows[0] ?? null);
  }

  /** The clinic owner's own account, found by the clinic's contact address (the same recipient rule as the free-access email). */
  private async findOwner(row: DeliverableRow): Promise<{
    id: string;
    full_name: string | null;
    preferred_locale: string | null;
  } | null> {
    if (!row.contact_email) return null;
    const [user] = await this.dataSource.query(
      `SELECT id, full_name, preferred_locale
       FROM users
       WHERE email = $1 AND "tenantId" = $2 AND deleted_at IS NULL
       LIMIT 1`,
      [row.contact_email, row.tenant_id],
    );
    return user ?? null;
  }

  private async hasMutedTrial(userId: string): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM notification_preferences
       WHERE user_id = $1 AND category = $2 AND muted = true
       LIMIT 1`,
      [userId, NOTIFICATION_CATEGORY.TRIAL],
    );
    return rows.length > 0;
  }

  private async setChannel(
    id: string,
    column: 'in_app_status' | 'email_status',
    value: string,
  ): Promise<void> {
    // Column name comes from the closed union above, never from input.
    await this.dataSource.query(
      `UPDATE trial_engagement_messages SET ${column} = $2 WHERE id = $1`,
      [id, value],
    );
  }

  private async finish(id: string, status: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE trial_engagement_messages
       SET status = $2, processed_at = now(), last_error = NULL
       WHERE id = $1 AND status NOT IN ('SENT','CANCELLED')`,
      [id, status],
    );
  }

  /**
   * Something true when the message was claimed no longer holds, so sending
   * would describe a state that is gone: the trial was upgraded, cancelled or
   * deleted, its end moved or passed, the clinic became ineligible, or the
   * feature was switched off / the platform left paid mode.
   */
  private isStale(
    row: DeliverableRow,
    now: Date,
    cfg: TrialEngagementConfig,
  ): boolean {
    if (!cfg.active) return true;
    if (row.sub_status !== 'TRIAL' || row.sub_deleted_at !== null) return true;
    if (new Date(row.ends_at).getTime() <= now.getTime()) return true;
    if (
      new Date(row.ends_at).getTime() !== new Date(row.trial_ends_at).getTime()
    )
      return true;
    if (!row.tenant_eligible) return true;
    return false;
  }
}

/** `YYYY-MM-DD` of an instant as seen on the wall calendar of `timeZone`. */
function calendarDateInZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** A failure reason safe to store: addresses removed, length capped to the column. */
function scrub(reason: string): string {
  return reason.replace(/[^\s@|]+@[^\s@|]+/g, '[email]').slice(0, 500);
}
