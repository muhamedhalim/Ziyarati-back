import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../../common/errors';
import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { WhatsappAccount } from '../../../entities/WhatsApp/WhatsappAccount';
import { WhatsappTemplateBulkJob } from '../../../entities/WhatsApp/WhatsappTemplateBulkJob';
import { WhatsappTemplateBulkJobItem } from '../../../entities/WhatsApp/WhatsappTemplateBulkJobItem';
import { QueueService } from '../../../queue/queue.service';
import { BulkLibraryTemplatesDto } from '../dto/bulk-library-templates.dto';
import { WhatsappTemplateService } from '../whatsapp-template.service';
import { WHATSAPP_TEMPLATE_STATUS } from '../whatsapp.constants';
import {
  bulkItemError,
  bulkStoppingReason,
  TRANSIENT_STOP_REASONS,
} from './bulk-outcome.util';
import { findLibraryTemplate } from './template-library.catalog';
import { WhatsappTemplateLibraryService } from './template-library.service';

const PG_UNIQUE_VIOLATION = '23505';

export const BULK_JOB_STATUS = {
  QUEUED: 'queued',
  RUNNING: 'running',
  WAITING: 'waiting',
  COMPLETED: 'completed',
  STOPPED: 'stopped',
  CANCELLED: 'cancelled',
} as const;
const ACTIVE = [
  BULK_JOB_STATUS.QUEUED,
  BULK_JOB_STATUS.RUNNING,
  BULK_JOB_STATUS.WAITING,
] as string[];

export const BULK_ITEM_OUTCOME = {
  PENDING: 'pending',
  SUBMITTING: 'submitting',
  SUBMITTED: 'submitted',
  ALREADY_SUBMITTED: 'already_submitted',
  FAILED: 'failed',
  NOT_ATTEMPTED: 'not_attempted',
} as const;
const OPEN_ITEMS = [BULK_ITEM_OUTCOME.PENDING, BULK_ITEM_OUTCOME.SUBMITTING];

/** Meta: 100 template creations per hour per WhatsApp Business Account. */
const META_CREATES_PER_HOUR = 100;
const HOUR_MS = 60 * 60 * 1000;
/** Transient refusals waited out before the run stops for a human. */
const MAX_TRANSIENT_RETRIES = 5;
/** One worker slice: then the run re-enqueues itself so it never hogs a worker. */
const SLICE_MS = 60_000;

export interface BulkJobView {
  id: string;
  accountId: string | null;
  wabaId: string;
  status: string;
  stoppedReason: string | null;
  total: number;
  counts: Record<string, number>;
  nextRunAt: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  items?: Array<{
    key: string;
    position: number;
    outcome: string;
    templateId: string | null;
    templateStatus: string | null;
    error: { code: string; message: string; reason?: string } | null;
  }>;
}

/**
 * Background submission of library templates to ONE clinic WABA (audit R5 /
 * M4). The catalog is only a CONTENT source: every item becomes the clinic's
 * own copy on the run's WABA (`WhatsappTemplateLibraryService.adopt`) and is
 * submitted through the one submit path (`WhatsappTemplateService.submit`,
 * with its validation, sibling guard and timeout → find-by-name recovery).
 * Approval is Meta's, per WABA, and arrives on the template row (sync/webhook).
 *
 *  - Durable: each item's outcome is written the moment it is known.
 *  - Paced: at most `WHATSAPP_TEMPLATE_CREATES_PER_HOUR` (default 60, Meta's
 *    cap is 100) create calls per WABA in any rolling hour, counted from the
 *    items' `meta_called_at` across every run on that WABA; a run that reaches
 *    the budget waits (status `waiting`) and resumes by itself.
 *  - Safe retries: a throttled / unavailable answer backs off (5, 10, 20, 40,
 *    60 min) and resumes; after 5 the run stops. A redelivered slice re-runs an
 *    in-flight item, and Meta refuses a duplicate name + language, so a
 *    template is never created twice. Refusals that would repeat (token,
 *    permission, template cap, unknown outcome) stop the run; the clinic can
 *    resume it after fixing the cause.
 *  - Isolation: every read and write is scoped by tenant; the WABA is the one
 *    of an account re-validated against the tenant at creation.
 */
@Injectable()
export class WhatsappTemplateBulkJobService {
  private readonly logger = new Logger('WhatsappTemplateBulkJobService');

  constructor(
    @InjectRepository(WhatsappTemplateBulkJob)
    private readonly jobs: Repository<WhatsappTemplateBulkJob>,
    @InjectRepository(WhatsappTemplateBulkJobItem)
    private readonly items: Repository<WhatsappTemplateBulkJobItem>,
    private readonly library: WhatsappTemplateLibraryService,
    private readonly templates: WhatsappTemplateService,
    private readonly queue: QueueService,
    private readonly config: ConfigService,
  ) {}

  // ───────────────────────────────── API ───────────────────────────────── //

  /** Creates a run for `dto.keys` on the account's WABA and queues it. */
  async start(
    tenantId: string,
    dto: BulkLibraryTemplatesDto,
    actorUserId?: string,
  ): Promise<BulkJobView> {
    const account = await this.library.targetAccount(tenantId, dto.accountId);
    if (!account?.waba_id) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Choose a connected WhatsApp number before submitting templates to Meta.',
        publicContext: { reason: 'NO_TARGET_WABA' },
      });
    }
    const unknown = dto.keys.filter((k) => !findLibraryTemplate(k));
    if (unknown.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Unknown library template(s): ${unknown.join(', ')}`,
        publicContext: { reason: 'UNKNOWN_LIBRARY_KEY', keys: unknown },
      });
    }
    const keys = [...new Set(dto.keys)];

    let job: WhatsappTemplateBulkJob;
    try {
      job = await this.jobs.manager.transaction(async (m) => {
        const saved = await m.getRepository(WhatsappTemplateBulkJob).save(
          m.getRepository(WhatsappTemplateBulkJob).create({
            tenant: { id: tenantId } as Tenant,
            whatsapp_account: { id: account.id } as WhatsappAccount,
            waba_id: account.waba_id,
            status: BULK_JOB_STATUS.QUEUED,
            options: {
              ...(dto.phoneNumber ? { phoneNumber: dto.phoneNumber } : {}),
              ...(dto.offerUrl ? { offerUrl: dto.offerUrl } : {}),
            },
            total: keys.length,
            actor_user_id: actorUserId ?? null,
          }),
        );
        await m.getRepository(WhatsappTemplateBulkJobItem).save(
          keys.map((key, position) =>
            m.getRepository(WhatsappTemplateBulkJobItem).create({
              job: { id: saved.id } as WhatsappTemplateBulkJob,
              tenant: { id: tenantId } as Tenant,
              waba_id: account.waba_id,
              position,
              library_key: key,
              outcome: BULK_ITEM_OUTCOME.PENDING,
            }),
          ),
        );
        return saved;
      });
    } catch (err) {
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        throw await this.activeConflict(tenantId, account.waba_id);
      }
      throw err;
    }

    await this.enqueue(tenantId, job.id);
    this.logger.log(
      `Tenant ${tenantId} started template bulk job ${job.id} on waba=${account.waba_id} (${keys.length} item(s))`,
    );
    return this.view(tenantId, job.id, true);
  }

  async get(tenantId: string, id: string): Promise<BulkJobView> {
    return this.view(tenantId, id, true);
  }

  /** The tenant's recent runs, newest first (optionally for one account). */
  async list(tenantId: string, accountId?: string): Promise<BulkJobView[]> {
    const rows = await this.jobs.find({
      where: {
        tenant: { id: tenantId },
        ...(accountId ? { whatsapp_account: { id: accountId } } : {}),
      },
      relations: { whatsapp_account: true },
      order: { created_at: 'DESC' },
      take: 20,
    });
    return Promise.all(rows.map((r) => this.toView(tenantId, r, false)));
  }

  /** Re-queues a stopped or cancelled run: its `not_attempted` items go again. */
  async resume(tenantId: string, id: string): Promise<BulkJobView> {
    const job = await this.requireJob(tenantId, id);
    if (
      job.status !== BULK_JOB_STATUS.STOPPED &&
      job.status !== BULK_JOB_STATUS.CANCELLED
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'Only a stopped or cancelled run can be resumed.',
        publicContext: { reason: 'NOT_RESUMABLE', status: job.status },
      });
    }
    try {
      await this.jobs.manager.transaction(async (m) => {
        await m.getRepository(WhatsappTemplateBulkJobItem).update(
          {
            job: { id: job.id },
            tenant: { id: tenantId },
            outcome: BULK_ITEM_OUTCOME.NOT_ATTEMPTED,
          },
          { outcome: BULK_ITEM_OUTCOME.PENDING },
        );
        await m.getRepository(WhatsappTemplateBulkJob).update(
          { id: job.id, tenant: { id: tenantId } },
          {
            status: BULK_JOB_STATUS.QUEUED,
            stopped_reason: null,
            transient_retries: 0,
            next_run_at: null,
            finished_at: null,
          },
        );
      });
    } catch (err) {
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        throw await this.activeConflict(tenantId, job.waba_id);
      }
      throw err;
    }
    await this.enqueue(tenantId, job.id);
    return this.view(tenantId, job.id, true);
  }

  /** Stops a run before its remaining items are sent. An item already at Meta stays sent. */
  async cancel(tenantId: string, id: string): Promise<BulkJobView> {
    const job = await this.requireJob(tenantId, id);
    if (!ACTIVE.includes(job.status)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This run has already finished.',
        publicContext: { reason: 'NOT_ACTIVE', status: job.status },
      });
    }
    await this.finish(tenantId, job, BULK_JOB_STATUS.CANCELLED, null);
    return this.view(tenantId, job.id, true);
  }

  // ──────────────────────────────── worker ──────────────────────────────── //

  /**
   * One slice of a run (the `whatsapp.templateBulkSubmit` job). Never throws
   * for an expected Meta refusal: it is recorded on the item. Throws only for
   * infrastructure failures (DB), which BullMQ retries — safe, because the
   * run's whole state is re-read here.
   */
  async runSlice(tenantId: string, id: string): Promise<{ status: string }> {
    const job = await this.jobs.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!job || !ACTIVE.includes(job.status)) {
      return { status: job?.status ?? 'missing' };
    }
    if (
      job.status === BULK_JOB_STATUS.WAITING &&
      job.next_run_at &&
      job.next_run_at.getTime() > Date.now() + 1000
    ) {
      // An early duplicate; the delayed continuation is already queued.
      return { status: job.status };
    }
    await this.jobs.update(
      { id: job.id, tenant: { id: tenantId } },
      {
        status: BULK_JOB_STATUS.RUNNING,
        started_at: job.started_at ?? new Date(),
        next_run_at: null,
      },
    );

    const sliceEnds = Date.now() + SLICE_MS;
    const pending = await this.items.find({
      where: {
        job: { id: job.id },
        tenant: { id: tenantId },
        outcome: In(OPEN_ITEMS),
      },
      order: { position: 'ASC' },
    });

    for (const item of pending) {
      if (await this.wasCancelled(tenantId, job.id)) {
        return { status: BULK_JOB_STATUS.CANCELLED };
      }
      if (Date.now() >= sliceEnds) {
        await this.jobs.update(
          { id: job.id, tenant: { id: tenantId } },
          { status: BULK_JOB_STATUS.QUEUED },
        );
        await this.enqueue(tenantId, job.id);
        return { status: BULK_JOB_STATUS.QUEUED };
      }
      const waitUntil = await this.budgetExhaustedUntil(job.waba_id);
      if (waitUntil) {
        return this.waitUntil(tenantId, job, waitUntil, false);
      }

      const stop = await this.processItem(tenantId, job, item);
      if (stop && TRANSIENT_STOP_REASONS.has(stop)) {
        if ((job.transient_retries ?? 0) + 1 > MAX_TRANSIENT_RETRIES) {
          await this.finish(tenantId, job, BULK_JOB_STATUS.STOPPED, stop);
          return { status: BULK_JOB_STATUS.STOPPED };
        }
        const backoffMin = Math.min(5 * 2 ** (job.transient_retries ?? 0), 60);
        return this.waitUntil(
          tenantId,
          job,
          new Date(Date.now() + backoffMin * 60_000),
          true,
        );
      }
      if (stop) {
        await this.finish(tenantId, job, BULK_JOB_STATUS.STOPPED, stop);
        return { status: BULK_JOB_STATUS.STOPPED };
      }
      if (item.meta_called_at) await this.sleep(this.spacingMs());
    }

    await this.finish(tenantId, job, BULK_JOB_STATUS.COMPLETED, null);
    return { status: BULK_JOB_STATUS.COMPLETED };
  }

  /**
   * The worker gave up on a slice (retries exhausted, or refused by worker
   * authorization): the run is stopped instead of being left "running", which
   * would block every later run on its WABA.
   */
  async markWorkerFailed(tenantId: string, id: string): Promise<void> {
    const job = await this.jobs.findOne({
      where: { id, tenant: { id: tenantId } },
    });
    if (job && ACTIVE.includes(job.status)) {
      await this.finish(
        tenantId,
        job,
        BULK_JOB_STATUS.STOPPED,
        'WORKER_FAILED',
      );
    }
  }

  // ─────────────────────────────── internals ─────────────────────────────── //

  /** Adopts + submits one item; returns a stop reason, or null to go on. */
  private async processItem(
    tenantId: string,
    job: WhatsappTemplateBulkJob,
    item: WhatsappTemplateBulkJobItem,
  ): Promise<string | null> {
    const wasInFlight = item.outcome === BULK_ITEM_OUTCOME.SUBMITTING;
    let template;
    try {
      template = (
        await this.library.adopt(
          tenantId,
          item.library_key,
          {
            accountId: job.whatsapp_account?.id,
            phoneNumber: job.options?.phoneNumber,
            offerUrl: job.options?.offerUrl,
          },
          job.actor_user_id ?? undefined,
        )
      ).template;
    } catch (err) {
      await this.settle(item, BULK_ITEM_OUTCOME.FAILED, {
        error: this.errorOf(err),
      });
      return null;
    }

    if (
      template.status !== WHATSAPP_TEMPLATE_STATUS.DRAFT ||
      template.provider_template_id
    ) {
      // An in-flight item whose copy is now with Meta: the earlier slice's call
      // went through before the worker stopped.
      await this.settle(
        item,
        wasInFlight
          ? BULK_ITEM_OUTCOME.SUBMITTED
          : BULK_ITEM_OUTCOME.ALREADY_SUBMITTED,
        { templateId: template.id, templateStatus: template.status },
      );
      return null;
    }

    // The pacing ledger is written BEFORE the call: a call that crashes still
    // counts against the WABA's hourly budget.
    item.meta_called_at = new Date();
    item.template_id = template.id;
    item.outcome = BULK_ITEM_OUTCOME.SUBMITTING;
    await this.items.save(item);

    try {
      const sent = await this.templates.submit(
        tenantId,
        template.id,
        job.actor_user_id ?? undefined,
      );
      await this.settle(item, BULK_ITEM_OUTCOME.SUBMITTED, {
        templateId: template.id,
        templateStatus: sent.status,
      });
      if (job.transient_retries > 0) {
        job.transient_retries = 0;
        await this.jobs.update(
          { id: job.id, tenant: { id: tenantId } },
          { transient_retries: 0 },
        );
      }
      return null;
    } catch (err) {
      const stop = bulkStoppingReason(err);
      if (stop && TRANSIENT_STOP_REASONS.has(stop)) {
        // Meta created nothing: the item goes again after the backoff.
        await this.settle(item, BULK_ITEM_OUTCOME.PENDING, {
          templateId: template.id,
          error: this.errorOf(err),
        });
        return stop;
      }
      await this.settle(item, BULK_ITEM_OUTCOME.FAILED, {
        templateId: template.id,
        error: this.errorOf(err),
      });
      return stop;
    }
  }

  private async settle(
    item: WhatsappTemplateBulkJobItem,
    outcome: string,
    extra: {
      templateId?: string;
      templateStatus?: string;
      error?: WhatsappTemplateBulkJobItem['error'];
    },
  ): Promise<void> {
    item.outcome = outcome;
    if (extra.templateId) item.template_id = extra.templateId;
    if (extra.templateStatus !== undefined)
      item.template_status = extra.templateStatus;
    item.error = extra.error ?? null;
    await this.items.save(item);
  }

  /**
   * When the WABA's rolling-hour creation budget frees up again, or null when a
   * call may be made now. Counted across EVERY run on this WABA.
   */
  private async budgetExhaustedUntil(wabaId: string): Promise<Date | null> {
    const since = new Date(Date.now() - HOUR_MS);
    const limit = this.createsPerHour();
    const used = await this.items.count({
      where: { waba_id: wabaId, meta_called_at: MoreThan(since) },
    });
    if (used < limit) return null;
    const oldest = await this.items.findOne({
      where: { waba_id: wabaId, meta_called_at: MoreThan(since) },
      order: { meta_called_at: 'ASC' },
    });
    const freesAt = (oldest?.meta_called_at?.getTime() ?? Date.now()) + HOUR_MS;
    return new Date(freesAt + 5_000);
  }

  private async waitUntil(
    tenantId: string,
    job: WhatsappTemplateBulkJob,
    at: Date,
    transient: boolean,
  ): Promise<{ status: string }> {
    await this.jobs.update(
      { id: job.id, tenant: { id: tenantId } },
      {
        status: BULK_JOB_STATUS.WAITING,
        next_run_at: at,
        ...(transient
          ? { transient_retries: (job.transient_retries ?? 0) + 1 }
          : {}),
      },
    );
    await this.enqueue(
      tenantId,
      job.id,
      Math.max(0, at.getTime() - Date.now()),
    );
    return { status: BULK_JOB_STATUS.WAITING };
  }

  /** Final state; open items become `not_attempted` (completed leaves none). */
  private async finish(
    tenantId: string,
    job: WhatsappTemplateBulkJob,
    status: string,
    reason: string | null,
  ): Promise<void> {
    const scope = { tenant: { id: tenantId } };
    await this.jobs.manager.transaction(async (m) => {
      if (status !== BULK_JOB_STATUS.COMPLETED) {
        // A `submitting` item is left alone: its call may have reached Meta.
        await m.getRepository(WhatsappTemplateBulkJobItem).update(
          {
            job: { id: job.id },
            ...scope,
            outcome: BULK_ITEM_OUTCOME.PENDING,
          },
          { outcome: BULK_ITEM_OUTCOME.NOT_ATTEMPTED },
        );
      }
      await m.getRepository(WhatsappTemplateBulkJob).update(
        { id: job.id, ...scope },
        {
          status,
          stopped_reason: reason,
          next_run_at: null,
          finished_at: new Date(),
        },
      );
    });
    this.logger.log(
      `Template bulk job ${job.id} on waba=${job.waba_id} ${status}${reason ? ` (${reason})` : ''}`,
    );
  }

  private async wasCancelled(tenantId: string, id: string): Promise<boolean> {
    const row = await this.jobs.findOne({
      where: { id, tenant: { id: tenantId } },
      select: { id: true, status: true },
    });
    return row?.status === BULK_JOB_STATUS.CANCELLED;
  }

  private async enqueue(
    tenantId: string,
    id: string,
    delay = 0,
  ): Promise<void> {
    try {
      await this.queue.enqueueWhatsappTemplateBulkSubmit(
        { tenantId, bulkJobId: id },
        {
          jobId: `wa-tpl-bulk-${id}-${Date.now()}`,
          ...(delay > 0 ? { delay } : {}),
        },
      );
    } catch (err) {
      // Never leave a run "queued" with nothing that will pick it up.
      const job = await this.jobs.findOne({
        where: { id, tenant: { id: tenantId } },
      });
      if (job)
        await this.finish(
          tenantId,
          job,
          BULK_JOB_STATUS.STOPPED,
          'QUEUE_UNAVAILABLE',
        );
      // Not SERVICE_UNAVAILABLE: the web client treats that as "site down".
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'The background queue is unavailable. The run was saved as stopped; resume it in a moment.',
        publicContext: { reason: 'QUEUE_UNAVAILABLE', jobId: id },
        cause: err,
      });
    }
  }

  private async activeConflict(
    tenantId: string,
    wabaId: string,
  ): Promise<AppError> {
    const active = await this.jobs.findOne({
      where: { tenant: { id: tenantId }, waba_id: wabaId, status: In(ACTIVE) },
      select: { id: true },
    });
    return new AppError(ErrorCode.CONFLICT, {
      message:
        'A submission run is already in progress for this WhatsApp Business Account. Wait for it to finish, or cancel it.',
      publicContext: {
        reason: 'BULK_JOB_ACTIVE',
        ...(active ? { jobId: active.id } : {}),
      },
    });
  }

  private async requireJob(
    tenantId: string,
    id: string,
  ): Promise<WhatsappTemplateBulkJob> {
    const job = await this.jobs.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { whatsapp_account: true },
    });
    if (!job) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Submission run not found',
      });
    }
    return job;
  }

  private async view(
    tenantId: string,
    id: string,
    withItems: boolean,
  ): Promise<BulkJobView> {
    return this.toView(
      tenantId,
      await this.requireJob(tenantId, id),
      withItems,
    );
  }

  private async toView(
    tenantId: string,
    job: WhatsappTemplateBulkJob,
    withItems: boolean,
  ): Promise<BulkJobView> {
    const rows = await this.items.find({
      where: { job: { id: job.id }, tenant: { id: tenantId } },
      order: { position: 'ASC' },
    });
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
    return {
      id: job.id,
      accountId: job.whatsapp_account?.id ?? null,
      wabaId: job.waba_id,
      status: job.status,
      stoppedReason: job.stopped_reason ?? null,
      total: job.total,
      counts,
      nextRunAt: job.next_run_at ?? null,
      createdAt: job.created_at,
      startedAt: job.started_at ?? null,
      finishedAt: job.finished_at ?? null,
      ...(withItems
        ? {
            items: rows.map((r) => ({
              key: r.library_key,
              position: r.position,
              outcome: r.outcome,
              templateId: r.template_id ?? null,
              templateStatus: r.template_status ?? null,
              error: r.error ?? null,
            })),
          }
        : {}),
    };
  }

  private errorOf(
    err: unknown,
  ): NonNullable<WhatsappTemplateBulkJobItem['error']> {
    return bulkItemError(err, (message) =>
      this.logger.warn(`Template bulk item failed unexpectedly: ${message}`),
    );
  }

  /** Create calls per WABA per rolling hour; never above Meta's 100. */
  private createsPerHour(): number {
    const raw = Number(
      this.config.get('WHATSAPP_TEMPLATE_CREATES_PER_HOUR', 60),
    );
    return Number.isFinite(raw) && raw >= 1
      ? Math.min(Math.floor(raw), META_CREATES_PER_HOUR)
      : 60;
  }

  /** Pause between two Meta create calls of one run. */
  private spacingMs(): number {
    const raw = Number(
      this.config.get('WHATSAPP_TEMPLATE_BULK_SPACING_MS', 1000),
    );
    return Number.isFinite(raw) && raw >= 0 ? raw : 1000;
  }

  private sleep(ms: number): Promise<void> {
    return ms > 0
      ? new Promise((resolve) => setTimeout(resolve, ms))
      : Promise.resolve();
  }
}
