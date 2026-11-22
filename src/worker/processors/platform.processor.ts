import { Logger, Optional } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

import { JOB, QUEUE, workerConcurrency } from '../../queue/queue.constants';
import {
  PlatformWaitlistEvaluateJob,
  PlatformFreeAccessNoticeJob,
  PlatformTrialMessageJob,
} from '../../queue/job-data.interface';
import { runInTenantContext } from '../../queue/tenant-context.runner';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import {
  DistributedLockService,
  withLock,
} from '../../queue/distributed-lock.service';
import { MetricsService } from '../../metrics/metrics.service';
import { PlatformMaintenanceService } from '../../modules/platform/platform-maintenance.service';
import { RetentionService } from '../../modules/data-governance/retention.service';
import { AuthTokenMaintenanceService } from '../../modules/auth/auth-token-maintenance.service';
import { WaitlistService } from '../../modules/waitlist/waitlist.service';
import { WaitlistOfferService } from '../../modules/waitlist/waitlist-offer.service';
import { PatientQueueService } from '../../modules/patient-queue/patient-queue.service';
import { ReportExportService } from '../../modules/report-export/report-export.service';
import { BirthdayGreetingSweepService } from '../../modules/workflow/birthday-greeting.sweep.service';
import { NotificationRulesSweepService } from '../../modules/notifications/rule-library/notification-rules.sweep.service';
import { CampaignScheduledLaunchService } from '../../modules/campaigns/campaign-scheduled-launch.service';
import { FreeAccessNoticeService } from '../../modules/subscription-billing/free-access-notice.service';
import { TrialEngagementService } from '../../modules/subscription-billing/trial-engagement.service';
import { ServicePromotionSweepService } from '../../modules/services/service-promotion-sweep.service';
import { RecurringExpenseGeneratorService } from '../../modules/expenses/recurring-expense-generator.service';

/** See `NotificationsProcessor`'s identical reap lock — same reasoning, own key. */
const WAITLIST_EXPIRY_LOCK_KEY = 'lock:waitlist-expiry';
const WAITLIST_EXPIRY_LOCK_TTL_MS = 45_000;

/** Spec 014 (Clinic Platform Completion) — T174 (US10). Same reasoning, own key. */
const QUEUE_DAY_CLOSE_LOCK_KEY = 'lock:queue-day-close';
const QUEUE_DAY_CLOSE_LOCK_TTL_MS = 45_000;

/** Spec 014 (Clinic Platform Completion) — T183 (US13). Same reasoning, own key. */
const EXPORT_EXPIRY_LOCK_KEY = 'lock:export-expiry';
const EXPORT_EXPIRY_LOCK_TTL_MS = 45_000;

/**
 * Birthday greetings. Same reasoning, own key. Unlike the sweeps above this one
 * walks tenant by tenant and awaits every listener, so the lock is RENEWED
 * before each tenant (see `processBirthdayGreetings`) rather than trusted to
 * outlive the whole run — a duplicate concurrent sweep is what would otherwise
 * be able to race the once-per-occurrence guard.
 */
const RULES_SWEEP_LOCK_KEY = 'lock:notification-rules-sweep';
const RULES_SWEEP_LOCK_TTL_MS = 120_000;
// Ticks every minute: the lock outlives a slow run but expires well before a stuck one matters.
const SCHEDULED_LAUNCH_LOCK_KEY = 'lock:campaigns-scheduled-launch';
const SCHEDULED_LAUNCH_LOCK_TTL_MS = 55_000;
const BIRTHDAY_GREETINGS_LOCK_KEY = 'lock:birthday-greetings';
const BIRTHDAY_GREETINGS_LOCK_TTL_MS = 60_000;

/** Recurring-expense generator (daily). Same M5 reasoning, own key; each rule-period is its own transaction. */
const RECURRING_EXPENSES_LOCK_KEY = 'lock:recurring-expenses';
const RECURRING_EXPENSES_LOCK_TTL_MS = 600_000;

/** Free-access expiry-warning sweep. Same M5 reasoning, own key. */
const FREE_ACCESS_EXPIRY_SWEEP_LOCK_KEY = 'lock:free-access-expiry-sweep';
const FREE_ACCESS_EXPIRY_SWEEP_LOCK_TTL_MS = 45_000;

/**
 * Free-trial message sweep. Same M5 reasoning, own key. The TTL is generous
 * (the sweep runs every 10 minutes and a crashed holder only delays one tick);
 * two overlapping sweeps would still be safe — the ledger's unique identity is
 * the real guard — the lock just avoids doing the same reads twice.
 */
const TRIAL_ENGAGEMENT_SWEEP_LOCK_KEY = 'lock:trial-engagement-sweep';
const TRIAL_ENGAGEMENT_SWEEP_LOCK_TTL_MS = 120_000;

/**
 * Consumes the `platform` queue — the retention sweeps:
 *  - `platform.logCleanup`        purges aged api_logs / webhook_logs;
 *  - `platform.authTokenCleanup`  purges expired refresh_tokens / password_resets
 *                                 (AUTH-005 — see AuthTokenMaintenanceService).
 *  - `platform.waitlistEvaluate`  matches one freed slot against waiting
 *                                 entries and issues offers (S9, T157/T158).
 *  - `platform.waitlistExpiry`    expires offers past `responds_by` and
 *                                 entries past their window (S9, T156/T158).
 *                                 Lock-guarded + heartbeat, mirroring
 *                                 `NotificationsProcessor`'s `reap` branch —
 *                                 see that processor's docblock and T160's
 *                                 own docblock in `WaitlistOfferService` for
 *                                 why: `DistributedLockService.acquire`
 *                                 returns `null` (never throws) on a Redis
 *                                 error, indistinguishable from ordinary
 *                                 contention, so a silently-stopped sweep and
 *                                 a healthy-but-idle one must stay tellable
 *                                 apart from the logs/metrics alone.
 *  - `platform.queueDayClose`     closes out unresolved queue entries at
 *                                 end of day (S10, T174). SAME lock-guarded
 *                                 + heartbeat shape as `waitlistExpiry`
 *                                 immediately above — see that branch's own
 *                                 docblock for the M5 Redis-failure
 *                                 reasoning, which applies identically here.
 *  - `platform.exportExpiry`      deletes the storage object THEN marks a
 *                                 due `export_jobs` row `EXPIRED` (S13,
 *                                 T183, FR-X010). SAME lock-guarded +
 *                                 heartbeat shape as the two sweeps above.
 *  - `platform.birthdayGreetings` hourly; emits `customer.birthday` for the
 *                                 patients whose birthday it is right now in
 *                                 their clinic's local time, which the
 *                                 workflow engine turns into greetings.
 *                                 Lock-guarded + heartbeat, like the sweeps
 *                                 above, with the lock renewed per tenant.
 *  - `platform.freeAccessNotice`  delivers one free-access lifecycle notice
 *                                 (in-app + email) — the start notice
 *                                 enqueued by `FreeAccessOverrideService.
 *                                 grant`, or an expiry warning enqueued by
 *                                 `FreeAccessNoticeService.sweepExpiring`.
 *                                 Not lock-guarded like the sweeps above: it
 *                                 is a per-event job, not a periodic one, and
 *                                 its own idempotency comes from the unique
 *                                 constraints `FreeAccessNoticeService.
 *                                 deliver` relies on.
 *  - `platform.freeAccessExpirySweep` hourly; claims free-access overrides
 *                                 entering their final 48h and enqueues one
 *                                 `platform.freeAccessNotice` (EXPIRING) per
 *                                 claim. Lock-guarded + heartbeat, SAME M5
 *                                 shape as the sweeps above.
 *  - `platform.trialEngagementSweep` every 10 minutes; claims the free-trial
 *                                 message that is due for each live trial into
 *                                 the `trial_engagement_messages` ledger and
 *                                 enqueues one `platform.trialMessage` per claim.
 *                                 Lock-guarded + heartbeat. A no-op while
 *                                 `billing.trial_messages_enabled` is off.
 *  - `platform.trialMessage`      delivers one ledger message (in-app + email).
 *                                 Per-event, not lock-guarded: its idempotency is
 *                                 the ledger identity plus each channel's own
 *                                 unique constraint. Throws on a channel failure
 *                                 so BullMQ retries; the `failed` handler marks
 *                                 the row FAILED once attempts are exhausted.
 *
 * Branches on the job NAME. It previously ignored it entirely and always ran
 * the log purge, which was harmless while one job existed and would have
 * silently mis-run the wrong sweep the moment a second one was added.
 */
@Processor(QUEUE.PLATFORM, { concurrency: workerConcurrency() })
export class PlatformProcessor extends WorkerHost {
  private readonly logger = new Logger('PlatformProcessor');

  constructor(
    private readonly maintenance: PlatformMaintenanceService,
    private readonly authTokens: AuthTokenMaintenanceService,
    private readonly ctx: TenantContextService,
    private readonly authz: WorkerAuthorizationService,
    private readonly lock: DistributedLockService,
    private readonly metrics: MetricsService,
    private readonly waitlistEntries: WaitlistService,
    private readonly waitlistOffers: WaitlistOfferService,
    private readonly patientQueue: PatientQueueService,
    private readonly reportExport: ReportExportService,
    private readonly birthdayGreetings: BirthdayGreetingSweepService,
    private readonly freeAccessNotice: FreeAccessNoticeService,
    private readonly trialEngagement: TrialEngagementService,
    // Optional + last: a processor built without them (older direct constructions)
    // simply has nothing to run for these two jobs.
    @Optional() private readonly rulesSweep?: NotificationRulesSweepService,
    @Optional()
    private readonly scheduledLaunch?: CampaignScheduledLaunchService,
    @Optional()
    private readonly promotionSweep?: ServicePromotionSweepService,
    @Optional() private readonly retention?: RetentionService,
    @Optional()
    private readonly recurringExpenses?: RecurringExpenseGeneratorService,
  ) {
    super();
  }

  async process(job: Job) {
    switch (job.name) {
      case JOB.PLATFORM_AUTH_TOKEN_CLEANUP:
        return this.authTokens.purgeExpiredTokens();
      case JOB.PLATFORM_RETENTION_SWEEP:
        return this.retention?.scheduledRun();
      case JOB.PLATFORM_WAITLIST_EVALUATE:
        return this.processWaitlistEvaluate(job);
      case JOB.PLATFORM_WAITLIST_EXPIRY:
        return this.processWaitlistExpiry();
      case JOB.PLATFORM_QUEUE_DAY_CLOSE:
        return this.processQueueDayClose();
      case JOB.PLATFORM_EXPORT_EXPIRY:
        return this.processExportExpiry();
      case JOB.PLATFORM_BIRTHDAY_GREETINGS:
        return this.processBirthdayGreetings();
      case JOB.PLATFORM_NOTIFICATION_RULES_SWEEP:
        return this.processRulesSweep();
      case JOB.PLATFORM_CAMPAIGNS_SCHEDULED_LAUNCH:
        return this.processScheduledLaunch();
      case JOB.PLATFORM_FREE_ACCESS_NOTICE:
        return this.processFreeAccessNotice(job);
      case JOB.PLATFORM_FREE_ACCESS_EXPIRY_SWEEP:
        return this.processFreeAccessExpirySweep();
      case JOB.PLATFORM_TRIAL_ENGAGEMENT_SWEEP:
        return this.processTrialEngagementSweep();
      case JOB.PLATFORM_TRIAL_MESSAGE:
        return this.processTrialMessage(job);
      case JOB.PLATFORM_SERVICE_PROMOTION_SWEEP:
        return this.processPromotionSweep();
      case JOB.PLATFORM_RECURRING_EXPENSES:
        return this.processRecurringExpenses();
      case JOB.PLATFORM_LOG_CLEANUP:
      default:
        // Default preserves the pre-existing behaviour for any job enqueued
        // onto this queue without a recognised name.
        return this.maintenance.purgeOldLogs();
    }
  }

  /**
   * SYSTEM tier, no per-invocation tenant identity in the payload (see
   * `PlatformFreeAccessNoticeJob`'s own docblock) — `FreeAccessNoticeService.
   * deliver()` re-reads the override/tenant fresh from the database itself,
   * so there is no `runInTenantContext`/`validateJobPayload` wrapper here,
   * matching every other SYSTEM-tier branch in this processor (e.g.
   * `PLATFORM_AUTH_TOKEN_CLEANUP` above). A thrown error here (a failed
   * in-app emit) propagates to BullMQ's ordinary attempts/backoff.
   */
  private processFreeAccessNotice(job: Job) {
    const data = job.data as PlatformFreeAccessNoticeJob;
    return this.freeAccessNotice.deliver({
      overrideId: data.overrideId,
      kind: data.kind,
      endsAt: data.endsAt,
    });
  }

  /**
   * Same M5 shape as the sweeps below: a lock-unavailable run logs a VISIBLE
   * skip line and returns WITHOUT heartbeating; a COMPLETED run — even one
   * that claims zero rows — always heartbeats, so a stalled heartbeat can
   * only mean the sweep itself stopped running.
   */
  private async processFreeAccessExpirySweep() {
    const outcome = await withLock(
      this.lock,
      FREE_ACCESS_EXPIRY_SWEEP_LOCK_KEY,
      FREE_ACCESS_EXPIRY_SWEEP_LOCK_TTL_MS,
      async () => {
        const result = await this.freeAccessNotice.sweepExpiring();
        this.logger.log(
          `free-access expiry sweep: claimed=${result.claimed} batches=${result.batches}`,
        );
        this.metrics.setWorkerHeartbeat('platform.freeAccessExpirySweep');
        return result;
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'free-access expiry sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  /**
   * SYSTEM tier, no tenant identity in the payload — `deliver()` re-reads the
   * ledger row, subscription, tenant and owner fresh, so there is no
   * `runInTenantContext`/`validateJobPayload` wrapper (matches the free-access
   * notice branch above). A thrown error propagates to BullMQ's attempts/backoff.
   */
  private processTrialMessage(job: Job) {
    const data = job.data as PlatformTrialMessageJob;
    return this.trialEngagement.deliver({ messageId: data.messageId });
  }

  /**
   * No lock needed: the claim is a single conditional UPDATE, so concurrent or
   * repeated runs can never claim the same promotion twice.
   */
  private async processPromotionSweep() {
    if (!this.promotionSweep) return { skipped: true };
    const result = await this.promotionSweep.sweep();
    this.metrics.setWorkerHeartbeat('platform.servicePromotionSweep');
    return result;
  }

  /**
   * Same M5 shape as the sweeps above: a lock-guarded run, a heartbeat only when it
   * COMPLETED. A run that overlaps another is skipped; the per-period source key
   * means even a duplicate run could not create a second expense.
   */
  private async processRecurringExpenses() {
    if (!this.recurringExpenses) return { skipped: true };
    const outcome = await withLock(
      this.lock,
      RECURRING_EXPENSES_LOCK_KEY,
      RECURRING_EXPENSES_LOCK_TTL_MS,
      async () => {
        const result = await this.recurringExpenses!.run();
        this.logger.log(
          `recurring expenses: rules=${result.rules} created=${result.created} skipped=${result.skipped} failed=${result.failed}`,
        );
        this.metrics.setWorkerHeartbeat('platform.recurringExpenses');
        return result;
      },
    );
    return outcome.ran ? outcome.value : { skipped: true };
  }

  /** Same M5 shape as `processFreeAccessExpirySweep`: a skipped run logs and does not heartbeat; a completed run always does. */
  private async processTrialEngagementSweep() {
    const outcome = await withLock(
      this.lock,
      TRIAL_ENGAGEMENT_SWEEP_LOCK_KEY,
      TRIAL_ENGAGEMENT_SWEEP_LOCK_TTL_MS,
      async () => {
        const result = await this.trialEngagement.sweep();
        this.logger.log(
          `trial engagement sweep: claimed=${result.claimed} batches=${result.batches}${result.skipped ? ` skipped=${result.skipped}` : ''}${result.truncated ? ' TRUNCATED' : ''}`,
        );
        this.metrics.setWorkerHeartbeat('platform.trialEngagementSweep');
        return result;
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'trial engagement sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  private processWaitlistEvaluate(job: Job) {
    const data = job.data as PlatformWaitlistEvaluateJob;
    validateJobPayload(job.name, data);
    return runInTenantContext(this.ctx, this.authz, job.name, data, () =>
      this.waitlistOffers.evaluateFreedSlot(
        data.tenantId,
        data.appointmentId,
        data.freedStartAt &&
          data.freedEndAt &&
          data.freedBranchId &&
          data.freedStaffId
          ? {
              startAt: new Date(data.freedStartAt),
              endAt: new Date(data.freedEndAt),
              branchId: data.freedBranchId,
              staffId: data.freedStaffId,
            }
          : undefined,
      ),
    );
  }

  /**
   * M5 (Redis-failure behaviour) — a lock-unavailable run logs a VISIBLE
   * skip line and returns WITHOUT calling `metrics.setWorkerHeartbeat`, so
   * "sweep is healthy but nothing to do" (heartbeat advances every tick,
   * even a no-op one — see the COMPLETED branch below) stays observably
   * different from "sweep silently stopped running" (heartbeat stalls).
   */
  private async processWaitlistExpiry() {
    const outcome = await withLock(
      this.lock,
      WAITLIST_EXPIRY_LOCK_KEY,
      WAITLIST_EXPIRY_LOCK_TTL_MS,
      async () => {
        const expiredOffers = await this.waitlistOffers.expireDueOffers();
        const expiredEntries = await this.waitlistEntries.expireDueEntries();
        this.logger.log(
          `waitlist expiry: expiredOffers=${expiredOffers} expiredEntries=${expiredEntries}`,
        );
        // COMPLETED run — always heartbeats, even when both counts are zero
        // (a healthy, idle sweep), so a stalled heartbeat can only mean the
        // sweep itself stopped running, never "there was nothing to expire".
        this.metrics.setWorkerHeartbeat('platform.waitlistExpiry');
        return { expiredOffers, expiredEntries };
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'waitlist expiry sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  /**
   * FR-Q016/T174 — same M5 shape as `processWaitlistExpiry` immediately
   * above: a lock-unavailable run logs a VISIBLE skip line and returns
   * WITHOUT heartbeating; a COMPLETED run (even a no-op, zero-closed one)
   * always heartbeats, so a stalled heartbeat can only mean the sweep
   * itself stopped running.
   */
  private async processQueueDayClose() {
    const outcome = await withLock(
      this.lock,
      QUEUE_DAY_CLOSE_LOCK_KEY,
      QUEUE_DAY_CLOSE_LOCK_TTL_MS,
      async () => {
        const { closed } = await this.patientQueue.closeUnresolvedEntries();
        this.logger.log(`queue day-close: closed=${closed}`);
        this.metrics.setWorkerHeartbeat('platform.queueDayClose');
        return { closed };
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'queue day-close sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  /**
   * FR-X010/T183 — same M5 shape as the two sweeps above: a lock-unavailable
   * run logs a VISIBLE skip line and returns WITHOUT heartbeating; a
   * COMPLETED run (even a no-op, zero-expired one) always heartbeats, so a
   * stalled heartbeat can only mean the sweep itself stopped running — a
   * prolonged outage here would otherwise leave export files past their
   * retention window with no visible signal (FR-X010's own failure mode).
   */
  private async processExportExpiry() {
    const outcome = await withLock(
      this.lock,
      EXPORT_EXPIRY_LOCK_KEY,
      EXPORT_EXPIRY_LOCK_TTL_MS,
      async () => {
        const { expired } = await this.reportExport.expireDueExports();
        this.logger.log(`export expiry: expired=${expired}`);
        this.metrics.setWorkerHeartbeat('platform.exportExpiry');
        return { expired };
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'export expiry sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  /**
   * Same M5 shape as the sweeps above: a lock-unavailable run logs a VISIBLE
   * skip line and returns WITHOUT heartbeating; a COMPLETED run — even one
   * where no clinic was in its greeting hour — always heartbeats, so a stalled
   * heartbeat can only mean the sweep itself stopped running.
   */
  private async processBirthdayGreetings() {
    const outcome = await withLock(
      this.lock,
      BIRTHDAY_GREETINGS_LOCK_KEY,
      BIRTHDAY_GREETINGS_LOCK_TTL_MS,
      async (keepAlive) => {
        const result = await this.birthdayGreetings.sweep(new Date(), {
          keepAlive: () => keepAlive(),
        });
        this.logger.log(
          `birthday greetings: tenants=${result.tenants} processed=${result.processed} emitted=${result.emitted}`,
        );
        this.metrics.setWorkerHeartbeat('platform.birthdayGreetings');
        return result;
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'birthday greetings sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  /** Time-driven ready-made rules; one run at a time across all workers. */
  private async processRulesSweep() {
    const rulesSweep = this.rulesSweep;
    if (!rulesSweep) return { skipped: true };
    const outcome = await withLock(
      this.lock,
      RULES_SWEEP_LOCK_KEY,
      RULES_SWEEP_LOCK_TTL_MS,
      async (keepAlive) => {
        const result = await rulesSweep.sweep(new Date(), {
          keepAlive: () => keepAlive(),
        });
        this.logger.log(
          `notification rules sweep: tenants=${result.tenants} processed=${result.processed} scheduled=${result.scheduled}`,
        );
        this.metrics.setWorkerHeartbeat('platform.notificationRulesSweep');
        return result;
      },
    );
    if (!outcome.ran) {
      this.logger.log(
        'notification rules sweep already in progress elsewhere (or the lock is unavailable) — skipping this run',
      );
      return { skipped: true };
    }
    return outcome.value;
  }

  /** Launches scheduled campaigns that came due; one run at a time across all workers. */
  private async processScheduledLaunch() {
    const scheduledLaunch = this.scheduledLaunch;
    if (!scheduledLaunch) return { skipped: true };
    const outcome = await withLock(
      this.lock,
      SCHEDULED_LAUNCH_LOCK_KEY,
      SCHEDULED_LAUNCH_LOCK_TTL_MS,
      async (keepAlive) => {
        const result = await scheduledLaunch.sweep(new Date(), {
          keepAlive: () => keepAlive(),
        });
        if (result.due > 0) {
          this.logger.log(
            `scheduled campaign launch: due=${result.due} launched=${result.launched} failed=${result.failed}`,
          );
        }
        this.metrics.setWorkerHeartbeat('platform.campaignsScheduledLaunch');
        return result;
      },
    );
    if (!outcome.ran) {
      return { skipped: true };
    }
    return outcome.value;
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(`${job?.name} job=${job?.id} FAILED: ${err?.message}`);

    // `failed` fires on EVERY failed attempt; only the last one is final. Record
    // that on the ledger so the admin view shows FAILED instead of a message
    // stuck in PROCESSING. Best-effort: a failure to record it is only logged.
    if (
      job?.name === JOB.PLATFORM_TRIAL_MESSAGE &&
      job.attemptsMade >= (job.opts?.attempts ?? 1)
    ) {
      const { messageId } = job.data as PlatformTrialMessageJob;
      this.trialEngagement
        .markFailed(messageId, err)
        .catch((e: Error) =>
          this.logger.warn(
            `could not mark trial message ${messageId} failed: ${e?.message}`,
          ),
        );
    }
  }
}
