import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';

import { Campaign } from '../../entities/Campaigns/Campaign';
import { CampaignRun } from '../../entities/Campaigns/CampaignRun';
import { CampaignRecipient } from '../../entities/Campaigns/CampaignRecipient';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import {
  CampaignLifecycle,
  CampaignExecution,
  RecipientProcessing,
} from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';

import { QUEUE, JOB } from '../../queue/queue.constants';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WhatsappMessageRouter } from '../whatsapp/routing/whatsapp-message.router';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { CampaignRunService } from './campaign-run.service';
import { CustomerSegmentService } from '../crm/customer-segment.service';
import { ScheduleCampaignDto } from './dto/schedule-campaign.dto';
import { LaunchCampaignDto } from './dto/launch-campaign.dto';
import { CancelCampaignDto } from './dto/cancel-campaign.dto';
import {
  CAMPAIGN_CHANNEL,
  LIFECYCLE_TRANSITIONS,
  TERMINAL_LIFECYCLES,
} from './campaign.constants';
import {
  CampaignAuditService,
  CAMPAIGN_AUDIT_ACTION,
} from './campaign-audit.service';
import { parsePlatformInstant } from '../scheduling/timezone.util';

/**
 * Campaign lifecycle (operator intent) + the produce side of execution.
 *
 * Lifecycle transitions are validated here (the API boundary). Launching does
 * NOT enqueue directly: it writes the run state change + an OutboxJob in ONE
 * transaction, and the OutboxRelay (worker) publishes the launch job. This is
 * what guarantees no lost/phantom jobs. Per-recipient sending and execution
 * state transitions are owned by the worker (CampaignDispatchService /
 * CampaignFanoutService), never here.
 */
@Injectable()
export class CampaignExecutionService {
  private readonly logger = new Logger('CampaignExecutionService');

  constructor(
    @InjectRepository(Campaign)
    private readonly campaigns: Repository<Campaign>,
    @InjectRepository(CampaignRecipient)
    private readonly recipients: Repository<CampaignRecipient>,
    private readonly runs: CampaignRunService,
    private readonly dataSource: DataSource,
    private readonly whatsappRouter: WhatsappMessageRouter,
    private readonly templates: WhatsappTemplateService,
    private readonly ctx: TenantContextService,
    private readonly segments: CustomerSegmentService,
    private readonly audit: CampaignAuditService,
  ) {}

  async schedule(
    tenantId: string,
    id: string,
    dto: ScheduleCampaignDto,
  ): Promise<Campaign> {
    const campaign = await this.loadOwned(tenantId, id);
    this.assertLifecycle(campaign.lifecycle, CampaignLifecycle.SCHEDULED);

    const when = parsePlatformInstant(dto.scheduledAt);
    if (when.getTime() <= Date.now()) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'scheduledAt must be in the future',
      });
    }
    campaign.lifecycle = CampaignLifecycle.SCHEDULED;
    campaign.scheduled_at = when;
    await this.campaigns.save(campaign);
    return this.loadOwned(tenantId, id);
  }

  /**
   * Launch immediately. In one DB transaction: flip lifecycle → ACTIVE, take the
   * current IDLE run to ENQUEUEING with a frozen audience size, and write the
   * launch OutboxJob. The relay publishes it to the launch queue.
   *
   * Preflight (outside the transaction, so it fails fast and cheaply) asserts
   * the tenant can actually send: a connected WhatsApp number and an APPROVED
   * template. Both are re-checked per recipient at dispatch, but discovering a
   * bad template only there would fan out and fail the whole audience one job
   * at a time instead of rejecting the launch outright.
   */
  async launch(
    tenantId: string,
    id: string,
    dto: LaunchCampaignDto,
  ): Promise<Campaign> {
    await this.assertSendable(tenantId, id);

    await this.dataSource.transaction(async (mgr) => {
      const campaign = await mgr.findOne(Campaign, {
        where: { id, tenant: { id: tenantId }, deleted_at: IsNull() },
        relations: { audience_segment: true },
      });
      if (!campaign) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Campaign not found',
        });
      }
      this.assertLifecycle(campaign.lifecycle, CampaignLifecycle.ACTIVE);

      const run = await this.runs.currentEditable(tenantId, id, mgr);
      // T125 (FR-S007) — a segment-audience campaign has no pre-materialised
      // recipient rows at launch time; its size is a live PREVIEW COUNT, and
      // membership is re-resolved live, per chunk, by CampaignFanoutService.
      // This total is therefore an ESTIMATE, not a promise every fanout chunk
      // will reproduce exactly — the fanout's own empty-window completion
      // handles a segment run whose actual resolved count differs from it.
      //
      // A CRM-tag filter (alone, or ANDed with the segment) is dynamic in the
      // same way: counted live HERE from the saved campaign row — never from
      // anything the browser showed — and re-resolved per chunk at fan-out.
      const tagIds = campaign.audience_tag_ids ?? [];
      const total =
        tagIds.length > 0
          ? await this.segments.countAudience(tenantId, {
              segmentId: campaign.audience_segment?.id ?? null,
              tagIds,
              tagMatch: campaign.audience_tag_match,
            })
          : campaign.audience_segment
            ? (
                await this.segments.preview(
                  tenantId,
                  campaign.audience_segment.rules,
                  campaign.audience_segment.match,
                )
              ).count
            : await mgr.count(CampaignRecipient, {
                where: {
                  run: { id: run.id },
                  processing: RecipientProcessing.PENDING,
                },
              });
      if (total === 0 && !dto.force) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'Campaign run has no pending recipients. Add recipients or launch with force=true.',
        });
      }

      // T137 (FR-E015/E016) — warn (never block) when the resolved audience
      // exceeds the remaining daily/monthly cap: the clinic is told, but
      // nothing already sent (there is nothing sent yet at launch time) is
      // affected, and dispatch itself still stops cleanly at the cap either
      // way (CampaignDispatchService's existing rate-limiter gate).
      this.warnIfAudienceExceedsCaps(
        id,
        total,
        campaign.daily_cap,
        campaign.monthly_cap,
      );

      campaign.lifecycle = CampaignLifecycle.ACTIVE;
      if (!campaign.scheduled_at) campaign.scheduled_at = new Date();
      await mgr.save(campaign);

      run.execution = CampaignExecution.ENQUEUEING;
      run.total_recipients = total;
      run.queued = total;
      run.started_at = new Date();
      await mgr.save(run);

      await mgr.save(
        mgr.create(OutboxJob, {
          queue: QUEUE.CAMPAIGNS_LAUNCH,
          job_name: JOB.CAMPAIGNS_LAUNCH,
          dedupe_key: `campaign-launch-${run.id}`,
          payload: {
            tenantId,
            campaignId: id,
            runId: run.id,
            idempotencyKey: run.idempotency_key,
            // Captured NOW, not left to auto-stamping at relay time: the
            // outbox relay runs on its own poll loop with no HTTP request or
            // job in flight, so `ctx.getCorrelationId()` there would just be
            // null — without this, every outbox-relayed job would silently
            // lose the trace back to the request that triggered it.
            correlationId: this.ctx.getCorrelationId() ?? undefined,
          },
        }),
      );
      this.logger.log(
        `[cid=${this.ctx.getCorrelationId() ?? '-'}] Campaign ${id} launched (run=${run.id}, total=${total}) — outbox queued`,
      );

      // T139 — attributable, never leaking a recipient address: campaign id,
      // tenant, run id, channel and the aggregate audience size only.
      await this.audit.record(CAMPAIGN_AUDIT_ACTION.LAUNCHED, tenantId, id, {
        runId: run.id,
        channel: campaign.channel,
        totalRecipients: total,
      });
    });
    return this.loadOwned(tenantId, id);
  }

  /**
   * T137 (FR-E015/E016) — pre-launch visibility only, never a block: logs
   * (the clinic-facing surface for this is the frontend composer, T140,
   * explicitly out of scope for this backend phase) when the resolved
   * audience exceeds either remaining cap.
   */
  private warnIfAudienceExceedsCaps(
    campaignId: string,
    total: number,
    dailyCap?: number | null,
    monthlyCap?: number | null,
  ): void {
    if (dailyCap != null && total > dailyCap) {
      this.logger.warn(
        `Campaign ${campaignId}: audience (${total}) exceeds the daily cap (${dailyCap}) — dispatch will stop at the cap; nothing already sent is affected.`,
      );
    }
    if (monthlyCap != null && total > monthlyCap) {
      this.logger.warn(
        `Campaign ${campaignId}: audience (${total}) exceeds the monthly cap (${monthlyCap}) — dispatch will stop at the cap; nothing already sent is affected.`,
      );
    }
  }

  async pause(tenantId: string, id: string): Promise<Campaign> {
    await this.dataSource.transaction(async (mgr) => {
      const campaign = await this.loadOwnedTx(mgr, tenantId, id);
      this.assertLifecycle(campaign.lifecycle, CampaignLifecycle.PAUSED);
      campaign.lifecycle = CampaignLifecycle.PAUSED;
      await mgr.save(campaign);

      // Move an in-flight run to DRAINING — the dispatch claim guard then makes
      // not-yet-started recipients exit as SKIPPED while in-flight ones finish.
      const run = await this.runs.latest(tenantId, id, mgr);
      if (run && run.execution === CampaignExecution.PROCESSING) {
        run.execution = CampaignExecution.DRAINING;
        await mgr.save(run);
      }
    });
    return this.loadOwned(tenantId, id);
  }

  async resume(tenantId: string, id: string): Promise<Campaign> {
    await this.dataSource.transaction(async (mgr) => {
      const campaign = await this.loadOwnedTx(mgr, tenantId, id);
      this.assertLifecycle(campaign.lifecycle, CampaignLifecycle.ACTIVE);
      campaign.lifecycle = CampaignLifecycle.ACTIVE;
      await mgr.save(campaign);

      const run = await this.runs.latest(tenantId, id, mgr);
      if (run && run.execution === CampaignExecution.DRAINING) {
        run.execution = CampaignExecution.PROCESSING;
        await mgr.save(run);
        // Re-fan-out any still-PENDING recipients from the start cursor.
        await mgr.save(
          mgr.create(OutboxJob, {
            queue: QUEUE.CAMPAIGNS_FANOUT,
            job_name: JOB.CAMPAIGNS_FANOUT_CHUNK,
            dedupe_key: `campaign-fanout-${run.id}-resume-${Date.now()}`,
            payload: {
              tenantId,
              campaignId: id,
              runId: run.id,
              cursor: null,
              correlationId: this.ctx.getCorrelationId() ?? undefined,
            },
          }),
        );
      }
    });
    return this.loadOwned(tenantId, id);
  }

  async cancel(
    tenantId: string,
    id: string,
    _dto: CancelCampaignDto,
  ): Promise<Campaign> {
    await this.dataSource.transaction(async (mgr) => {
      const campaign = await this.loadOwnedTx(mgr, tenantId, id);
      this.assertLifecycle(campaign.lifecycle, CampaignLifecycle.ARCHIVED);
      campaign.lifecycle = CampaignLifecycle.ARCHIVED;
      campaign.deleted_at = new Date();
      await mgr.save(campaign);

      const run = await this.runs.latest(tenantId, id, mgr);
      if (
        run &&
        (run.execution === CampaignExecution.PROCESSING ||
          run.execution === CampaignExecution.ENQUEUEING)
      ) {
        run.execution = CampaignExecution.FAILED;
        run.finished_at = new Date();
        await mgr.save(run);
      }
    });
    return this.loadOwned(tenantId, id);
  }

  /**
   * Re-runs a campaign's FAILED recipients in a NEW run. Copies the failed
   * recipients of the latest run as PENDING into a fresh run, then enqueues a
   * launch via the outbox. No synchronous mass-send.
   */
  async retryFailed(tenantId: string, id: string) {
    return this.dataSource.transaction(async (mgr) => {
      const campaign = await this.loadOwnedTx(mgr, tenantId, id);
      const prev = await this.runs.latest(tenantId, id, mgr);
      if (!prev) return { requeued: 0, runId: null };

      const failed = await mgr.find(CampaignRecipient, {
        where: { run: { id: prev.id }, processing: RecipientProcessing.FAILED },
        relations: { customer: true },
        select: { id: true, customer: { id: true } },
      });
      if (failed.length === 0) return { requeued: 0, runId: null };

      const run = await this.runs.create(tenantId, id, mgr);
      await mgr
        .createQueryBuilder()
        .insert()
        .into(CampaignRecipient)
        .values(
          failed.map((r) => ({
            run: { id: run.id } as CampaignRun,
            campaign: { id } as Campaign,
            customer: { id: r.customer.id },
            processing: RecipientProcessing.PENDING,
          })),
        )
        .orIgnore()
        .execute();

      run.execution = CampaignExecution.ENQUEUEING;
      run.total_recipients = failed.length;
      run.queued = failed.length;
      run.started_at = new Date();
      await mgr.save(run);

      if (campaign.lifecycle !== CampaignLifecycle.ACTIVE) {
        campaign.lifecycle = CampaignLifecycle.ACTIVE;
        await mgr.save(campaign);
      }

      await mgr.save(
        mgr.create(OutboxJob, {
          queue: QUEUE.CAMPAIGNS_LAUNCH,
          job_name: JOB.CAMPAIGNS_LAUNCH,
          dedupe_key: `campaign-launch-${run.id}`,
          payload: {
            tenantId,
            campaignId: id,
            runId: run.id,
            idempotencyKey: run.idempotency_key,
            correlationId: this.ctx.getCorrelationId() ?? undefined,
          },
        }),
      );
      return { requeued: failed.length, runId: run.id };
    });
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * Launch preflight: can this campaign actually deliver?
   *
   * Validates the full ownership chain the Tech Provider model requires:
   *
   *   Campaign → WhatsappAccount → Template → same WABA
   *
   *  - the campaign must resolve to a connected, usable number — either the one
   *    explicitly bound to it, or (for campaigns predating that column) the
   *    tenant's default. There is no shared platform number to fall back on;
   *  - the campaign must carry a template, and Meta only accepts APPROVED
   *    templates for business-initiated sends;
   *  - the template must live on the SAME WABA as the sending number. Meta
   *    rejects a cross-WABA template at send time, which would otherwise fail
   *    the entire audience one recipient at a time.
   *
   * Reuses the same router + template seam the dispatcher uses, so "launchable"
   * and "sendable" can't drift into two different definitions.
   *
   * Phase 11 (US7, T131) — channel selection is the only difference between
   * the two paths (T131's own "Done when"): an EMAIL-channel campaign skips
   * the WhatsApp-specific WABA/template/number chain entirely (none of it
   * applies) and instead requires the clinic-authored `email_subject`/
   * `email_body` content T132 introduced.
   */
  private async assertSendable(
    tenantId: string,
    campaignId: string,
  ): Promise<void> {
    const campaign = await this.loadOwned(tenantId, campaignId);

    if (campaign.channel === CAMPAIGN_CHANNEL.EMAIL) {
      if (!campaign.email_subject || !campaign.email_body) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'Campaign has no email subject/body. An EMAIL campaign requires both before it can be launched.',
        });
      }
      return;
    }

    if (!campaign.template) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Campaign has no WhatsApp template. Business-initiated WhatsApp messages require an approved template.',
      });
    }

    // Account resolution and template validation are independent lookups —
    // neither consumes the other's result — so they run concurrently
    // (PERF-BE-005). Explicit account when bound; otherwise the tenant default
    // (throws 404 when the clinic has not connected a number yet). Template
    // throws 422 unless it is APPROVED (and tenant-owned).
    const [account, template] = await Promise.all([
      this.whatsappRouter.resolveForSend(
        tenantId,
        campaign.whatsapp_account
          ? { accountId: campaign.whatsapp_account.id }
          : {},
      ),
      this.templates.getSendableTemplate(tenantId, campaign.template.id),
    ]);

    this.assertSameWaba(account, template);
  }

  /**
   * A template belongs to a WABA. Sending it from a number on a DIFFERENT WABA
   * is rejected by Meta, so catch it at launch rather than per recipient.
   *
   * Only enforced when both sides know their WABA: templates authored locally
   * before template-sync existed carry no `waba_id`, and failing those would
   * break campaigns that work today. Once synced, the check is exact.
   */
  private assertSameWaba(
    account: { wabaId?: string },
    template: { waba_id?: string; name: string },
  ): void {
    if (!account.wabaId || !template.waba_id) return;
    if (account.wabaId === template.waba_id) return;

    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message:
        `Template "${template.name}" belongs to a different WhatsApp Business Account than the ` +
        "number this campaign sends from. Pick a template from the sending number's account.",
    });
  }

  private async loadOwned(tenantId: string, id: string): Promise<Campaign> {
    const campaign = await this.campaigns.findOne({
      where: { id, tenant: { id: tenantId }, deleted_at: IsNull() },
      relations: { template: true },
    });
    if (!campaign) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Campaign not found',
      });
    }
    return campaign;
  }

  private async loadOwnedTx(
    mgr: DataSource['manager'],
    tenantId: string,
    id: string,
  ): Promise<Campaign> {
    const campaign = await mgr.findOne(Campaign, {
      where: { id, tenant: { id: tenantId }, deleted_at: IsNull() },
    });
    if (!campaign) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Campaign not found',
      });
    }
    return campaign;
  }

  private assertLifecycle(
    from: CampaignLifecycle,
    to: CampaignLifecycle,
  ): void {
    if (from === to) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Campaign is already in lifecycle "${to}"`,
      });
    }
    if (TERMINAL_LIFECYCLES.includes(from)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A "${from}" campaign is terminal and cannot transition`,
      });
    }
    if (!LIFECYCLE_TRANSITIONS[from].includes(to)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Illegal campaign lifecycle transition: ${from} → ${to}`,
        publicContext: { allowed: LIFECYCLE_TRANSITIONS[from] },
      });
    }
  }
}
