import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, JobsOptions, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';

import { TenantContextService } from '../core/tenant-context/tenant-context.service';
import { ProducerQueues } from './producer-queues';
import { AppRedisService } from './app-redis.service';
import { RedisHeadroomProbe } from './redis-headroom';
import {
  ALL_QUEUES,
  BACKOFF_EXPO_JITTER,
  dlqExpiresAt,
  JOB,
  PII_REMOVE_ON_FAIL_SECONDS,
  QUEUE,
  QueueName,
} from './queue.constants';
import {
  AiExecuteJob,
  AnalyticsAggregateJob,
  AnalyticsCleanupJob,
  AnalyticsExportGenerateJob,
  AnalyticsGenerateReportJob,
  AnalyticsInvoiceDocumentJob,
  BaseJobData,
  CampaignDlqJob,
  CampaignFanoutChunkJob,
  CampaignLaunchJob,
  CampaignProcessRecipientJob,
  EmailSendJob,
  NotificationDispatchJob,
  NotificationDlqJob,
  RefundsReapJob,
  PaymentsReconcileJob,
  PaymentsProviderReconcileJob,
  SettlementsProcessJob,
  SubscriptionsRenewalCheckJob,
  UsageReportRunJob,
  WhatsappSendJob,
  WhatsappWebhookProcessJob,
  WhatsappMediaDownloadJob,
  WhatsappCoexistenceSyncJob,
  WhatsappTemplateBulkSubmitJob,
  WhatsappTemplateSyncJob,
  WhatsappDlqJob,
  WebhookDeliverJob,
  WebhookDlqJob,
  WorkflowActionJob,
  WorkflowRunJob,
  IntegrationImportJobData,
  IntegrationSyncJobData,
  IntegrationInboundJobData,
  PlatformWaitlistEvaluateJob,
} from './job-data.interface';

/** `YYYYMMDDTHH` (UTC) - a colon-free hourly window for jobIds. */
export function utcHourWindow(now: Date = new Date()): string {
  return now.toISOString().slice(0, 13).replace(/-/g, '');
}

/** `YYYYMMDD` (UTC) - a daily window for jobIds. */
export function utcDayWindow(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * The single producer facade for the whole platform.
 *
 * Domain services inject this (one global provider) instead of BullMQ tokens, so
 * they stay decoupled from the queue plumbing. Every enqueue is stamped with the
 * current tenant context (correlationId + actorId from TenantContextService), and
 * retry-sensitive jobs get DETERMINISTIC job ids so a retry/duplicate enqueue is
 * idempotent at the queue layer.
 */
@Injectable()
export class QueueService {
  private readonly logger = new Logger('QueueService');
  private readonly queues: Record<QueueName, Queue>;
  private headroom?: RedisHeadroomProbe;

  constructor(
    private readonly producers: ProducerQueues,
    private readonly ctx: TenantContextService,
    private readonly appRedis: AppRedisService,
    private readonly config: ConfigService,
  ) {
    // All enqueues go through the dedicated PRODUCER-profile Queue instances.
    this.queues = producers.record();
  }

  // ── Typed producers ─────────────────────────────────────────────────────

  enqueueNotificationDispatch(
    data: NotificationDispatchJob,
    opts?: JobsOptions,
  ) {
    return this.add(QUEUE.NOTIFICATIONS, JOB.NOTIFICATIONS_DISPATCH, data, {
      jobId: `notification-${data.notificationId}`, // idempotent (1 job per notification)
      ...opts,
    });
  }

  /** Manual retry: unique job id so it re-runs even if the prior job lingers. */
  retryNotificationDispatch(data: NotificationDispatchJob, opts?: JobsOptions) {
    return this.add(QUEUE.NOTIFICATIONS, JOB.NOTIFICATIONS_DISPATCH, data, {
      jobId: `notification-${data.notificationId}-retry-${Date.now()}`,
      ...opts,
    });
  }

  /** Best-effort removal of a scheduled (delayed) notification job. */
  async removeNotificationDispatch(notificationId: string): Promise<void> {
    const job = await this.queues[QUEUE.NOTIFICATIONS].getJob(
      `notification-${notificationId}`,
    );
    if (job) await job.remove().catch(() => undefined);
  }

  /** Bulk-enqueue dispatch jobs (used by the maintenance sweep). Idempotent ids. */
  enqueueNotificationDispatchBulk(items: NotificationDispatchJob[]) {
    if (items.length === 0) return Promise.resolve([] as Job[]);
    return this.queues[QUEUE.NOTIFICATIONS].addBulk(
      items.map((data) => ({
        name: JOB.NOTIFICATIONS_DISPATCH,
        data: this.stamp(data),
        opts: { jobId: `notification-${data.notificationId}` },
      })),
    );
  }

  /** Park an exhausted notification dispatch in the DLQ (never auto-processed). */
  enqueueNotificationDlq(data: NotificationDlqJob, opts?: JobsOptions) {
    // `notificationId` is the only payload field — no raw PII (FND-037: standard class).
    return this.add(
      QUEUE.NOTIFICATIONS_DLQ,
      JOB.NOTIFICATIONS_DLQ,
      { ...data, expiresAt: dlqExpiresAt(false) },
      {
        jobId: `notif-dlq-${data.notificationId}-${Date.now()}`,
        ...opts,
      },
    );
  }

  enqueueWhatsappSend(data: WhatsappSendJob, opts?: JobsOptions) {
    // `payload.variables` carries template variables — PII (M1). Shorter
    // failed-job retention than the 7-day default.
    return this.add(QUEUE.WHATSAPP_OUTBOUND, JOB.WHATSAPP_SEND, data, {
      removeOnFail: { age: PII_REMOVE_ON_FAIL_SECONDS, count: 10_000 },
      ...opts,
    });
  }

  enqueueWhatsappRetry(data: WhatsappSendJob, opts?: JobsOptions) {
    return this.add(QUEUE.WHATSAPP_OUTBOUND, JOB.WHATSAPP_RETRY, data, {
      removeOnFail: { age: PII_REMOVE_ON_FAIL_SECONDS, count: 10_000 },
      ...opts,
    });
  }

  /**
   * Process a persisted inbound webhook event.
   *
   * The jobId is the event id, so Meta redelivering the same event (or a manual
   * retry) collapses onto one job instead of processing a patient's message
   * twice. Ingestion already de-duplicates on the `wamid`; this is the second,
   * queue-level floor.
   */
  enqueueWhatsappWebhook(data: WhatsappWebhookProcessJob, opts?: JobsOptions) {
    return this.add(
      QUEUE.WHATSAPP_WEBHOOK,
      JOB.WHATSAPP_WEBHOOK_PROCESS,
      data,
      {
        jobId: `wa-webhook-${data.webhookEventId}`,
        ...opts,
      },
    );
  }

  /**
   * Manual re-run of a stored webhook event. Same deterministic id as the
   * original, but a retained COMPLETED/FAILED original is cleared first:
   * re-adding an id BullMQ still retains is a silent no-op [IDM-12]. A job
   * that is still queued/active is left alone (it WILL run), so a burst of
   * clicks still collapses onto one job.
   */
  retryWhatsappWebhook(data: WhatsappWebhookProcessJob): Promise<boolean> {
    return this.requeueDeterministic(
      QUEUE.WHATSAPP_WEBHOOK,
      JOB.WHATSAPP_WEBHOOK_PROCESS,
      data,
      `wa-webhook-${data.webhookEventId}`,
    );
  }

  /** Stale-row recovery re-enqueue (see `requeueDeterministic`). */
  recoverIntegrationImport(data: IntegrationImportJobData): Promise<boolean> {
    return this.requeueDeterministic(
      QUEUE.INTEGRATION_IMPORT,
      JOB.INTEGRATION_IMPORT,
      data,
      `integration-import-${data.importJobId}`,
    );
  }

  recoverIntegrationSync(data: IntegrationSyncJobData): Promise<boolean> {
    return this.requeueDeterministic(
      QUEUE.INTEGRATION_SYNC,
      JOB.INTEGRATION_SYNC,
      data,
      `integration-sync-${data.syncJobId}`,
    );
  }

  recoverIntegrationInbound(data: IntegrationInboundJobData): Promise<boolean> {
    return this.requeueDeterministic(
      QUEUE.INTEGRATION_INBOUND,
      JOB.INTEGRATION_INBOUND,
      data,
      `integration-inbound-${data.inboundEventId}`,
    );
  }

  /**
   * Enqueue under `jobId`, first removing a retained TERMINAL job with that id.
   * Returns true only when a NEW job was really queued; false when a live
   * (waiting/active/delayed) job already holds the id, so callers can report
   * real results instead of counting a silent no-op as a re-queue.
   */
  async requeueDeterministic<T extends BaseJobData>(
    queue: QueueName,
    name: string,
    data: T,
    jobId: string,
  ): Promise<boolean> {
    const existing = await this.queues[queue].getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state !== 'completed' && state !== 'failed') return false;
      await existing.remove();
    }
    await this.add(queue, name, data, { jobId });
    return true;
  }

  /**
   * Download one inbound media object. Deduped per (message, media) so a
   * retried webhook cannot attach the same file twice.
   */
  enqueueWhatsappMediaDownload(
    data: WhatsappMediaDownloadJob,
    opts?: JobsOptions,
  ) {
    return this.add(QUEUE.WHATSAPP_MEDIA, JOB.WHATSAPP_MEDIA_DOWNLOAD, data, {
      jobId: `wa-media-${data.messageId}-${data.mediaId}`,
      ...opts,
    });
  }

  /**
   * Coexistence `smb_app_state_sync` → `history` pair for one account.
   * Deterministic jobId per ACCOUNT (not per call) — a second onboarding
   * retry or an admin re-trigger collapses onto the SAME job while one is
   * still queued/running; `WhatsappCoexistenceSyncService` re-checks the
   * account's persisted sync status on every run, so this stays a safe no-op
   * even once the job has already completed and a new one is enqueued later.
   */
  enqueueWhatsappCoexistenceSync(
    data: WhatsappCoexistenceSyncJob,
    opts?: JobsOptions,
  ) {
    return this.add(
      QUEUE.WHATSAPP_OUTBOUND,
      JOB.WHATSAPP_COEXISTENCE_SYNC,
      data,
      {
        jobId: `wa-coexistence-sync-${data.accountId}`,
        ...opts,
      },
    );
  }

  /**
   * One slice of a library bulk-submit run. `jobId` is per SLICE (run id +
   * sequence), so a continuation can be queued while the previous slice is
   * finishing; duplicates are harmless because the run's state is in the DB.
   */
  /** One scheduled template pull of a clinic WABA (reconciliation fan-out). */
  enqueueWhatsappTemplateSync(
    data: WhatsappTemplateSyncJob,
    opts?: JobsOptions,
  ) {
    return this.add(
      QUEUE.WHATSAPP_OUTBOUND,
      JOB.WHATSAPP_TEMPLATE_SYNC,
      data,
      opts,
    );
  }

  enqueueWhatsappTemplateBulkSubmit(
    data: WhatsappTemplateBulkSubmitJob,
    opts?: JobsOptions,
  ) {
    return this.add(
      QUEUE.WHATSAPP_OUTBOUND,
      JOB.WHATSAPP_TEMPLATE_BULK_SUBMIT,
      data,
      opts,
    );
  }

  /**
   * Park an exhausted whatsapp-webhook/whatsapp-media job (never
   * auto-processed; inspected/replayed by admin tooling, same pattern as
   * `enqueueCampaignDlq`).
   */
  enqueueWhatsappDlq(data: WhatsappDlqJob, opts?: JobsOptions) {
    // `originalData` carries template variables — PII (FND-037: short class).
    return this.add(
      QUEUE.WHATSAPP_DLQ,
      JOB.WHATSAPP_DLQ,
      { ...data, expiresAt: dlqExpiresAt(true) },
      {
        jobId: `dlq-${data.sourceQueue}-${data.originalJobId ?? Date.now()}`,
        ...opts,
      },
    );
  }

  // ── Campaign pipeline ────────────────────────────────────────────────────

  /** Launch fan-out kick-off. Idempotent per run. */
  enqueueCampaignLaunch(data: CampaignLaunchJob, opts?: JobsOptions) {
    return this.add(QUEUE.CAMPAIGNS_LAUNCH, JOB.CAMPAIGNS_LAUNCH, data, {
      jobId: `campaign-launch-${data.runId}`,
      ...opts,
    });
  }

  /** One keyset window of a run's audience. Idempotent per (run, cursor). */
  enqueueCampaignFanoutChunk(data: CampaignFanoutChunkJob, opts?: JobsOptions) {
    return this.add(QUEUE.CAMPAIGNS_FANOUT, JOB.CAMPAIGNS_FANOUT_CHUNK, data, {
      jobId: `campaign-fanout-${data.runId}-${data.cursor ?? 'start'}`,
      ...opts,
    });
  }

  /** Single recipient send. Idempotent per (run, recipient). */
  enqueueCampaignRecipient(
    data: CampaignProcessRecipientJob,
    opts?: JobsOptions,
  ) {
    return this.add(
      QUEUE.CAMPAIGNS_PROCESS,
      JOB.CAMPAIGNS_PROCESS_RECIPIENT,
      data,
      {
        jobId: `campaign-recipient-${data.runId}-${data.recipientId}`,
        ...opts,
      },
    );
  }

  /**
   * Bulk-enqueue recipient send jobs in ONE Redis round-trip. The fan-out uses
   * this so millions of recipients become thousands of `addBulk` calls, not
   * millions of sequential `add`s.
   */
  enqueueCampaignRecipientsBulk(
    items: { data: CampaignProcessRecipientJob; opts?: JobsOptions }[],
  ) {
    if (items.length === 0) return Promise.resolve([] as Job[]);
    return this.queues[QUEUE.CAMPAIGNS_PROCESS].addBulk(
      items.map((it) => ({
        name: JOB.CAMPAIGNS_PROCESS_RECIPIENT,
        data: this.stamp(it.data),
        opts: {
          jobId: `campaign-recipient-${it.data.runId}-${it.data.recipientId}`,
          backoff: { type: BACKOFF_EXPO_JITTER },
          ...it.opts,
        },
      })),
    );
  }

  /** Park a dead-letter job (never auto-processed; replayed by admin tooling). */
  enqueueCampaignDlq(data: CampaignDlqJob, opts?: JobsOptions) {
    // `originalData` carries only internal ids (tenantId/runId/recipientId/campaignId/cursor) — no raw PII (FND-037: standard class).
    return this.add(
      QUEUE.CAMPAIGNS_DLQ,
      JOB.CAMPAIGNS_DLQ,
      { ...data, expiresAt: dlqExpiresAt(false) },
      {
        jobId: `dlq-${data.sourceQueue}-${data.originalJobId ?? Date.now()}`,
        ...opts,
      },
    );
  }

  /**
   * AI-014 (FR-059-FR-061, R8, I-9): the shared BullMQ producer profile
   * (`redis.config.ts:54-65`, reference-only, NOT modified here) deliberately
   * has NO `commandTimeout` — a Phase 0 decision preserved for every other
   * producer (FR-060, FR-061). Wrapping only THIS AI-specific method confines
   * the bound to the AI surface (FR-103) rather than changing that shared
   * profile platform-wide. Below the bound a brief Redis blip is still
   * buffered exactly as today; at/after the bound the caller gets a clear
   * rejection instead of an indefinite hang on ioredis's own uncapped
   * `retryStrategy`. The underlying enqueue is never cancelled — it may still
   * land once Redis recovers, matching a real BullMQ enqueue's semantics.
   */
  enqueueAiExecute(data: AiExecuteJob, opts?: JobsOptions): Promise<Job> {
    const enqueued = this.add(QUEUE.AI, JOB.AI_EXECUTE, data, {
      jobId: `ai-${createHash('sha256').update(`${data.tenantId}:${data.idempotencyKey}`).digest('hex')}`,
      // Provider retries are owned by the provider adapter. BullMQ must never
      // replay a possibly-paid request or a completed tool side effect.
      attempts: 1,
      // `content` is the raw message text — PII (M1). Shorter failed-job
      // retention than the 7-day default.
      removeOnFail: { age: PII_REMOVE_ON_FAIL_SECONDS, count: 10_000 },
      ...opts,
    });
    const timeoutMs = this.config.get<number>(
      'AI_QUEUE_ENQUEUE_TIMEOUT_MS',
      8000,
    );
    return this.withEnqueueTimeout(enqueued, timeoutMs);
  }

  /** Races an in-flight enqueue against a bounded timer without cancelling it. */
  private withEnqueueTimeout(
    pending: Promise<Job>,
    timeoutMs: number,
  ): Promise<Job> {
    return new Promise<Job>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `AI enqueue timed out after ${timeoutMs}ms — the Redis producer connection did not respond in time`,
          ),
        );
      }, timeoutMs);
      pending.then(
        (job) => {
          clearTimeout(timer);
          resolve(job);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  enqueueAnalyticsAggregate(data: AnalyticsAggregateJob, opts?: JobsOptions) {
    return this.add(QUEUE.ANALYTICS, JOB.ANALYTICS_AGGREGATE, data, opts);
  }

  /**
   * Bulk fan-out for the `analytics.aggregate` sweep (gap-closure — see
   * docs/CACHING_QUEUES_AUDIT.md M7): one `addBulk` round trip per page
   * instead of one `add()` per tenant, with a deterministic jobId so a
   * retried sweep run can't enqueue a duplicate per-tenant job.
   */
  enqueueAnalyticsAggregateBulk(tenantIds: string[]) {
    // The id carries the UTC hour: a bare per-tenant id collides with the
    // retained completed job (1 h) / failed job (7 d) and the hourly sweep
    // would silently enqueue nothing for that tenant [IDM-12].
    if (tenantIds.length === 0) return Promise.resolve([] as Job[]);
    return this.queues[QUEUE.ANALYTICS].addBulk(
      tenantIds.map((tenantId) => ({
        name: JOB.ANALYTICS_AGGREGATE,
        data: this.stamp({ tenantId } as AnalyticsAggregateJob),
        opts: { jobId: `analytics-aggregate-${tenantId}-${utcHourWindow()}` },
      })),
    );
  }

  enqueueAnalyticsReport(data: AnalyticsGenerateReportJob, opts?: JobsOptions) {
    return this.add(QUEUE.ANALYTICS, JOB.ANALYTICS_GENERATE_REPORT, data, opts);
  }

  /** Bulk fan-out for the `analytics.generateReport` daily sweep (M7). Deterministic jobId per (tenant, date). */
  enqueueAnalyticsReportBulk(items: Array<{ tenantId: string; date: string }>) {
    if (items.length === 0) return Promise.resolve([] as Job[]);
    return this.queues[QUEUE.ANALYTICS].addBulk(
      items.map(({ tenantId, date }) => ({
        name: JOB.ANALYTICS_GENERATE_REPORT,
        data: this.stamp({
          tenantId,
          kind: 'daily',
          date,
        } as AnalyticsGenerateReportJob),
        opts: { jobId: `analytics-daily-${tenantId}-${date}` },
      })),
    );
  }

  /**
   * Bulk fan-out for the `analytics.generateReport` MONTHLY sweep (FND-014,
   * mirrors the daily M7 fan-out above). Deterministic jobId per (tenant,
   * month) — the queue-layer half of duplicate prevention; the DB-level half
   * is `MonthlyReportService`'s pre-existing `(tenant, branch, period_month)`
   * unique upsert.
   */
  enqueueAnalyticsReportMonthlyBulk(
    items: Array<{ tenantId: string; month: string }>,
  ) {
    if (items.length === 0) return Promise.resolve([] as Job[]);
    return this.queues[QUEUE.ANALYTICS].addBulk(
      items.map(({ tenantId, month }) => ({
        name: JOB.ANALYTICS_GENERATE_REPORT,
        data: this.stamp({
          tenantId,
          kind: 'monthly',
          month,
        } as AnalyticsGenerateReportJob),
        opts: { jobId: `analytics-monthly-${tenantId}-${month}` },
      })),
    );
  }

  enqueueAnalyticsCleanup(data: AnalyticsCleanupJob, opts?: JobsOptions) {
    return this.add(QUEUE.ANALYTICS, JOB.ANALYTICS_CLEANUP, data, opts);
  }

  /**
   * T095 (spec 014, US12) — deterministic jobId on `(invoiceId,
   * documentVersion)`: a redelivered/duplicate enqueue for the SAME version
   * collapses into the same BullMQ job, never a second render.
   */
  enqueueAnalyticsInvoiceDocument(
    data: AnalyticsInvoiceDocumentJob,
    opts?: JobsOptions,
  ) {
    return this.add(QUEUE.ANALYTICS, JOB.ANALYTICS_INVOICE_DOCUMENT, data, {
      jobId: `analytics-invoice-doc-${data.invoiceId}-${data.documentVersion}`,
      ...opts,
    });
  }

  /**
   * An 80 mm receipt somebody is waiting for. The job leaves nothing behind, so the next request
   * can ask again if it failed; while it is queued, repeated requests collapse into it.
   */
  enqueueInvoiceReceipt(data: Omit<AnalyticsInvoiceDocumentJob, 'format'>) {
    return this.add(
      QUEUE.ANALYTICS,
      JOB.ANALYTICS_INVOICE_DOCUMENT,
      { ...data, format: 'receipt' } as AnalyticsInvoiceDocumentJob,
      {
        jobId: `analytics-invoice-receipt-${data.invoiceId}-${data.documentVersion}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  /**
   * T183 (spec 014, US13) — deterministic jobId on `exportJobId`: a
   * redelivered/duplicate enqueue for the SAME export job collapses into
   * the same BullMQ job, never a second generation run.
   */
  enqueueAnalyticsExportGenerate(
    data: AnalyticsExportGenerateJob,
    opts?: JobsOptions,
  ) {
    return this.add(QUEUE.ANALYTICS, JOB.ANALYTICS_EXPORT_GENERATE, data, {
      jobId: `analytics-export-generate-${data.exportJobId}`,
      ...opts,
    });
  }

  enqueueSettlementsProcess(data: SettlementsProcessJob, opts?: JobsOptions) {
    return this.add(QUEUE.SETTLEMENTS, JOB.SETTLEMENTS_PROCESS, data, opts);
  }

  /**
   * Bulk fan-out for the `settlements.process` sweep (M7). Deterministic
   * jobId per (tenant, periodStart) — `periodStart` is the closest thing this
   * sweep has to a "run" key; falling back to a fixed literal when unset
   * still collapses duplicate ENQUEUES within the same sweep tick (BullMQ's
   * own attempts/backoff still cover a mid-processing retry).
   */
  enqueueSettlementsProcessBulk(items: SettlementsProcessJob[]) {
    if (items.length === 0) return Promise.resolve([] as Job[]);
    return this.queues[QUEUE.SETTLEMENTS].addBulk(
      items.map((data) => ({
        name: JOB.SETTLEMENTS_PROCESS,
        data: this.stamp(data),
        opts: {
          jobId: `settlements-${data.tenantId}-${data.periodStart ?? `default-${utcDayWindow()}`}`,
        },
      })),
    );
  }

  enqueueSubscriptionsRenewalCheck(
    data: SubscriptionsRenewalCheckJob,
    opts?: JobsOptions,
  ) {
    return this.add(
      QUEUE.SUBSCRIPTIONS,
      JOB.SUBSCRIPTIONS_RENEWAL_CHECK,
      data,
      opts,
    );
  }

  enqueueRefundsReap(data: RefundsReapJob, opts?: JobsOptions) {
    return this.add(QUEUE.REFUNDS, JOB.REFUNDS_REAP, data, opts);
  }

  enqueuePaymentsReconcile(data: PaymentsReconcileJob, opts?: JobsOptions) {
    return this.add(QUEUE.PAYMENTS, JOB.PAYMENTS_RECONCILE, data, opts);
  }

  enqueuePaymentsProviderReconcile(
    data: PaymentsProviderReconcileJob,
    opts?: JobsOptions,
  ) {
    return this.add(
      QUEUE.PAYMENTS,
      JOB.PAYMENTS_PROVIDER_RECONCILE,
      data,
      opts,
    );
  }

  /**
   * Enqueue a transactional email. The `idempotencyKey` becomes the jobId so a
   * duplicate enqueue is a no-op at the queue layer (and again at the email-log
   * layer in the delivery service).
   */
  enqueueEmail(data: EmailSendJob, opts?: JobsOptions) {
    // `variables` carries template variables (patient name, appointment time,
    // invoice details) — PII (M1). Shorter failed-job retention than the
    // 7-day default.
    return this.add(QUEUE.EMAIL, JOB.EMAIL_SEND, data, {
      // BullMQ rejects a custom job id containing ':' unless it splits into
      // EXACTLY 3 segments (reserved for its own repeatable-job id shape —
      // see bullmq's Job#id setter). Every EmailService idempotency key
      // (`invite:<token>`, `verify:<token>`, `welcome:<userId>`,
      // `auto:<sha256>`, …) contains ':' and virtually never splits into 3,
      // so passing it straight through threw "Custom Id cannot contain :"
      // SYNCHRONOUSLY inside `add()` — caught by EmailService.send()'s
      // best-effort try/catch and only ever logged, so the job silently
      // never reached Redis at all (found while investigating platform-staff
      // invitations never arriving — every typed email, not just invites,
      // was affected). Substituting ':' keeps the id just as deterministic
      // for queue-layer dedup, without hitting BullMQ's reserved format.
      ...(data.idempotencyKey
        ? { jobId: `email-${data.idempotencyKey.replace(/:/g, '_')}` }
        : {}),
      removeOnFail: { age: PII_REMOVE_ON_FAIL_SECONDS, count: 10_000 },
      ...opts,
    });
  }

  /** Enqueue a single scheduled-report run. Idempotent per (schedule, minute). */
  enqueueUsageReportRun(data: UsageReportRunJob, opts?: JobsOptions) {
    const minute = Math.floor(Date.now() / 60_000);
    return this.add(QUEUE.USAGE_REPORT, JOB.USAGE_REPORT_RUN, data, {
      jobId: `usage-report-${data.scheduleId}-${minute}`,
      ...opts,
    });
  }

  // ── Workflow engine ──────────────────────────────────────────────────────
  //
  // Every job id in this file uses DASHES only (never `:`) — BullMQ's
  // custom-id validator rejects any id containing `:` unless it splits into
  // EXACTLY 3 parts (a legacy compatibility rule for its own repeatable-job
  // ids; see node_modules/bullmq/dist/cjs/classes/job.js `validateOptions`).
  // The 2- and 4-part colon ids that used to live throughout this file threw
  // "Custom Id cannot contain :" on every real (non-mocked) enqueue call —
  // caught and swallowed by each caller's try/catch, so webhook/notification/
  // campaign-launch/email jobs were silently never queued against real Redis.
  // Found by an HTTP e2e test that actually boots the app against real
  // Postgres + Redis; unit tests mock QueueService entirely and can't catch
  // this class of runtime-only failure — same as the workflow-engine
  // discovery below.

  /** Kick off a workflow run. Idempotent per run (one fan-out job per run). */
  enqueueWorkflowRun(data: WorkflowRunJob, opts?: JobsOptions) {
    return this.add(QUEUE.WORKFLOW, JOB.WORKFLOW_RUN, data, {
      jobId: `wf-run-${data.runId}`,
      ...opts,
    });
  }

  /**
   * Execute one action of a run. Idempotent per (run, action); `delay` carries
   * the action's configured delay and the default job options add retry/backoff.
   */
  enqueueWorkflowAction(data: WorkflowActionJob, opts?: JobsOptions) {
    return this.add(QUEUE.WORKFLOW, JOB.WORKFLOW_ACTION, data, {
      jobId: `wf-action-${data.runId}-${data.actionIndex}`,
      ...opts,
    });
  }

  /**
   * Manual retry of one FAILED action. Unique job id (unlike
   * `enqueueWorkflowAction`) so it re-runs even though the original attempt's
   * job still exists in BullMQ's failed set (`removeOnFail: false`).
   */
  retryWorkflowAction(data: WorkflowActionJob, opts?: JobsOptions) {
    return this.add(QUEUE.WORKFLOW, JOB.WORKFLOW_ACTION, data, {
      jobId: `wf-action-${data.runId}-${data.actionIndex}-retry-${Date.now()}`,
      ...opts,
    });
  }

  // ── Outbound webhooks (Phase 2 — Integration platform) ──────────────────

  /**
   * Deliver one webhook delivery attempt. Idempotent per delivery row: the
   * deterministic jobId means a domain event that races an existing enqueue
   * (or a duplicate `@OnEvent` fan-out) collapses onto one job.
   */
  enqueueWebhookDeliver(data: WebhookDeliverJob, opts?: JobsOptions) {
    return this.add(QUEUE.WEBHOOKS_DELIVER, JOB.WEBHOOKS_DELIVER, data, {
      jobId: `webhook-delivery-${data.webhookDeliveryId}`,
      ...opts,
    });
  }

  /**
   * Manual replay from the dashboard. Unique job id (unlike
   * `enqueueWebhookDeliver`) so it re-runs even though the original attempt's
   * job still exists in BullMQ's retained failed/completed set.
   */
  retryWebhookDeliver(data: WebhookDeliverJob, opts?: JobsOptions) {
    return this.add(QUEUE.WEBHOOKS_DELIVER, JOB.WEBHOOKS_DELIVER, data, {
      jobId: `webhook-delivery-${data.webhookDeliveryId}-retry-${Date.now()}`,
      ...opts,
    });
  }

  /**
   * Park an exhausted webhook delivery (never auto-processed; platform
   * ops-depth visibility only — the tenant-facing replay flow operates on the
   * `webhook_deliveries` row directly, never on this queue, so a tenant can
   * never read or replay another tenant's parked job by guessing a jobId).
   */
  enqueueWebhookDlq(data: WebhookDlqJob, opts?: JobsOptions) {
    // Only `webhookDeliveryId` (an internal id) — no raw PII (FND-037: standard class).
    return this.add(
      QUEUE.WEBHOOKS_DLQ,
      JOB.WEBHOOKS_DLQ,
      { ...data, expiresAt: dlqExpiresAt(false) },
      {
        jobId: `webhook-dlq-${data.originalJobId ?? Date.now()}`,
        ...opts,
      },
    );
  }

  // ── Integration platform (Phase 4) ───────────────────────────────────────

  /** Enqueue async import processing. Deterministic jobId → duplicate-safe. */
  enqueueIntegrationImport(data: IntegrationImportJobData, opts?: JobsOptions) {
    return this.add(QUEUE.INTEGRATION_IMPORT, JOB.INTEGRATION_IMPORT, data, {
      jobId: `integration-import-${data.importJobId}`,
      ...opts,
    });
  }

  /** Manual retry of an import job — unique jobId so it re-runs past a retained job. */
  retryIntegrationImport(data: IntegrationImportJobData, opts?: JobsOptions) {
    return this.add(QUEUE.INTEGRATION_IMPORT, JOB.INTEGRATION_IMPORT, data, {
      jobId: `integration-import-${data.importJobId}-retry-${Date.now()}`,
      ...opts,
    });
  }

  /** Enqueue a sync run. Deterministic jobId → duplicate-safe at the queue layer. */
  enqueueIntegrationSync(data: IntegrationSyncJobData, opts?: JobsOptions) {
    return this.add(QUEUE.INTEGRATION_SYNC, JOB.INTEGRATION_SYNC, data, {
      jobId: `integration-sync-${data.syncJobId}`,
      ...opts,
    });
  }

  /** Manual retry/resume of a sync run — unique jobId so it re-runs. */
  retryIntegrationSync(data: IntegrationSyncJobData, opts?: JobsOptions) {
    return this.add(QUEUE.INTEGRATION_SYNC, JOB.INTEGRATION_SYNC, data, {
      jobId: `integration-sync-${data.syncJobId}-retry-${Date.now()}`,
      ...opts,
    });
  }

  // ── Waitlist (Spec 014 "Clinic Platform Completion" — US9) ──────────────

  /**
   * T159 — enqueue matching for one freed slot. Deterministic jobId per
   * (appointment, whether it's the cancel or the reschedule side) so a
   * duplicate `@OnEvent` fan-out collapses onto one evaluation job rather
   * than running the matcher twice for the same freed time.
   */
  enqueueWaitlistEvaluate(
    data: PlatformWaitlistEvaluateJob,
    opts?: JobsOptions,
  ) {
    return this.add(QUEUE.PLATFORM, JOB.PLATFORM_WAITLIST_EVALUATE, data, {
      jobId: `waitlist-evaluate-${data.appointmentId}-${data.freedStartAt ?? 'cancel'}`,
      ...opts,
    });
  }

  /** Enqueue inbound-webhook processing. Deterministic jobId → duplicate-safe. */
  enqueueIntegrationInbound(
    data: IntegrationInboundJobData,
    opts?: JobsOptions,
  ) {
    return this.add(QUEUE.INTEGRATION_INBOUND, JOB.INTEGRATION_INBOUND, data, {
      jobId: `integration-inbound-${data.inboundEventId}`,
      ...opts,
    });
  }

  // ── Generic / relay primitives ───────────────────────────────────────────

  /**
   * Low-level publish used by the OUTBOX RELAY. `dedupeKey` becomes the jobId so
   * an at-least-once relay is idempotent at the queue layer.
   */
  publish(
    queue: QueueName,
    name: string,
    data: BaseJobData,
    dedupeKey: string,
    opts?: JobsOptions,
  ): Promise<Job> {
    return this.add(queue, name, data, { jobId: dedupeKey, ...opts });
  }

  // ── Repeatable (scheduled) jobs ──────────────────────────────────────────

  /** Cron patterns this process registered, per `queue|name` (see prune). */
  private readonly registeredRepeatables = new Map<string, Set<string>>();

  /** Idempotent: BullMQ dedups repeatables by their {name, repeat} key. */
  addRepeatable(
    queue: QueueName,
    name: string,
    data: BaseJobData,
    cronPattern: string,
  ) {
    const key = `${queue}|${name}`;
    const patterns = this.registeredRepeatables.get(key) ?? new Set<string>();
    patterns.add(cronPattern);
    this.registeredRepeatables.set(key, patterns);
    return this.queues[queue].add(name, this.stamp(data), {
      repeat: { pattern: cronPattern },
    });
  }

  /**
   * A repeatable is keyed by {name, pattern}, so CHANGING a cron in code leaves
   * the old schedule firing forever next to the new one [IDM-18]. After
   * registration, remove any repeatable whose name this process registered but
   * whose pattern it did not. Deliberately narrow: a repeatable under a name
   * this process never registered is left untouched. Returns the number removed.
   */
  async pruneStaleRepeatables(): Promise<number> {
    let removed = 0;
    const queuesSeen = new Set(
      [...this.registeredRepeatables.keys()].map((k) => k.split('|')[0]),
    );
    for (const queueName of queuesSeen) {
      const q = this.queues[queueName as QueueName];
      const existing = await q.getRepeatableJobs();
      for (const r of existing) {
        const wanted = this.registeredRepeatables.get(`${queueName}|${r.name}`);
        if (!wanted || !r.pattern || wanted.has(r.pattern)) continue;
        await q.removeRepeatableByKey(r.key);
        removed += 1;
        this.logger.warn(
          `Removed stale repeatable ${queueName}/${r.name} (pattern "${r.pattern}" is no longer registered)`,
        );
      }
    }
    return removed;
  }

  // ── Health helpers (used by HealthController) ────────────────────────────
  //
  // These delegate to AppRedisService's dedicated `application` client — NOT
  // a BullMQ producer connection. Before Phase 0 they rode
  // `queues[NOTIFICATIONS].client`, which meant a Redis outage made them hang
  // for the producer profile's buffered-retry window (~60-80s) instead of
  // failing fast. See docs/CACHING_QUEUES_AUDIT.md §0.2/§0.5 (C2).

  async kvSet(key: string, value: string, ttlSec?: number): Promise<void> {
    if (ttlSec) await this.appRedis.application.set(key, value, 'EX', ttlSec);
    else await this.appRedis.application.set(key, value);
  }

  /** Deletes keys (no-op for an empty list). Used for secure cache eviction. */
  async kvDel(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.appRedis.application.del(...keys);
  }

  async kvGet(key: string): Promise<string | null> {
    return this.appRedis.application.get(key);
  }

  /**
   * Batched read (M5 — docs/CACHING_QUEUES_AUDIT.md): one `MGET` round trip
   * for N keys instead of N sequential `GET`s. Used by the embedding cache's
   * multi-text lookup. Empty input short-circuits (ioredis's own `mget()`
   * rejects a zero-argument call).
   */
  async kvMget(keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    return this.appRedis.application.mget(...keys);
  }

  /**
   * RL-08: `false` once Redis memory is at or above
   * `QUEUE_ENQUEUE_MAX_REDIS_MEMORY_PERCENT` of `maxmemory`. Producers that
   * can wait (outbox relay, on-demand exports) check this and hold back.
   * Fails open — see {@link RedisHeadroomProbe}.
   */
  hasEnqueueHeadroom(): Promise<boolean> {
    this.headroom ??= new RedisHeadroomProbe({
      info: () => this.appRedis.application.info('memory'),
      maxPercent: this.config.get<number>(
        'QUEUE_ENQUEUE_MAX_REDIS_MEMORY_PERCENT',
        85,
      ),
    });
    return this.headroom.hasHeadroom();
  }

  async redisPing(): Promise<number> {
    const started = Date.now();
    await this.appRedis.application.ping();
    return Date.now() - started;
  }

  async queueCounts(): Promise<Record<string, Record<string, number>>> {
    const entries = await Promise.all(
      ALL_QUEUES.map(
        async (name) =>
          [
            name,
            await this.queues[name].getJobCounts(
              'waiting',
              'active',
              'delayed',
              'completed',
              'failed',
            ),
          ] as const,
      ),
    );
    return Object.fromEntries(entries);
  }

  /**
   * Per-queue count of jobs that FAILED at or after `sinceMs`. `queueCounts()`
   * reports everything still retained in the failed set (up to the 7-day
   * `removeOnFail` window), which cannot tell a failure from last week apart
   * from one a minute ago. BullMQ scores the failed sorted set by finish
   * timestamp (moveToFinished: `ZADD failed <timestamp> <jobId>`), so this is
   * one O(log N) ZCOUNT per queue — no job hashes are read.
   */
  async failedSinceCounts(sinceMs: number): Promise<Record<string, number>> {
    const entries = await Promise.all(
      ALL_QUEUES.map(async (name) => {
        const queue = this.queues[name];
        // BullMQ types its connection as a minimal IRedisClient; at runtime it
        // is the ioredis instance, which has ZCOUNT.
        const client = (await queue.client) as unknown as Redis;
        return [
          name,
          await client.zcount(queue.keys.failed, sinceMs, '+inf'),
        ] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  /** Current DLQ depth (waiting + delayed) — surfaced by monitoring/alerting. */
  async dlqDepth(queue: QueueName = QUEUE.CAMPAIGNS_DLQ): Promise<number> {
    const counts = await this.queues[queue].getJobCounts('waiting', 'delayed');
    return (counts.waiting ?? 0) + (counts.delayed ?? 0);
  }

  queue(name: QueueName): Queue {
    return this.queues[name];
  }

  // ── Private ──────────────────────────────────────────────────────────────

  private async add<T extends BaseJobData>(
    queue: QueueName,
    name: string,
    data: T,
    opts?: JobsOptions,
  ): Promise<Job> {
    const stamped = this.stamp(data);
    const job = await this.queues[queue].add(name, stamped, opts);
    this.logger.log(
      `enqueued ${name} job=${job.id} tenant=${stamped.tenantId ?? '-'} cid=${stamped.correlationId ?? '-'}`,
    );
    return job;
  }

  /** Stamp tenant context (correlationId + actorId) onto the payload when absent. */
  private stamp<T extends BaseJobData>(data: T): T {
    return {
      ...data,
      correlationId:
        data.correlationId ?? this.ctx.getCorrelationId() ?? undefined,
      actorId: data.actorId ?? this.ctx.getUser()?.id,
    };
  }
}
