import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { NotificationLog } from '../../entities/Notifications/NotificationLog';
import { WhatsappContact } from '../../entities/WhatsApp/WhatsappContact';
import { Customer } from '../../entities/CRM/Customer';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { WhatsappAccount } from '../../entities/WhatsApp/WhatsappAccount';
import { AppError, ErrorCode } from '../../common/errors';

import { QueueService } from '../../queue/queue.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WhatsappTemplateService } from './whatsapp-template.service';
import { WhatsappMessagingService } from './whatsapp-messaging.service';
import { WhatsappMessageRouter } from './routing/whatsapp-message.router';
import { SendTemplateMessageDto } from './dto/send-template-message.dto';
import { UsageService } from '../subscription-billing/usage.service';
import { USAGE_METRIC } from '../subscription-billing/usage-metric';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import {
  WHATSAPP_CHANNEL,
  WHATSAPP_DELIVERY_STATUS,
  WHATSAPP_RECIPIENT_TYPE,
  WHATSAPP_SENDING_STALE_MS,
<<<<<<< HEAD
} from './whatsapp.constants';
import { missingVariables } from './template-variables.util';
=======
  SEND_REFUSAL_REASON,
  WHATSAPP_CONNECTION_STATUS,
} from './whatsapp.constants';
import {
  missingVariables,
  orderedBodyParameters,
  templateParameterFormat,
  urlButtonParameters,
} from './template-variables.util';
import {
  assessTemplateContent,
  describeViolations,
  resolveContentPolicyMode,
} from './whatsapp-content-policy';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

interface ResolvedRecipient {
  to: string;
  recipientType: string;
  recipientId?: string;
  /** FND-024: set only when the recipient resolved to a known CRM customer who has opted out. */
  optedOutAt?: Date | null;
<<<<<<< HEAD
=======
  /**
   * Residency plan P5: the CRM customer's recorded marketing consent. Only a
   * customer recipient carries one; a contact or a raw number has NO consent
   * record, which the marketing gate below treats as "not consented".
   */
  marketingOptIn?: boolean;
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
}

const PG_UNIQUE_VIOLATION = '23505';

<<<<<<< HEAD
=======
/** Meta Graph `OAuthException`: token expired, revoked or invalidated. */
const META_INVALID_TOKEN_CODE = 190;

/**
 * Cloud API error codes that mean the TEMPLATE is the problem (not the
 * recipient): 132001 does not exist in this language, 132015 paused,
 * 132016 disabled.
 */
const TEMPLATE_STATE_ERROR_CODES = new Set([132001, 132015, 132016]);

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
/**
 * Orchestrates WhatsApp sends: validates the account (active) + template
 * (approved) + recipient, delegates delivery to the provider abstraction, and
 * records the outcome on `notification_logs` (channel = WHATSAPP) — the source
 * of truth for analytics (there is no dedicated WhatsApp message table).
 *
 * Tenant isolation: account/template/recipient are all loaded tenant-scoped; the
 * log row is stamped with the tenant.
 */
@Injectable()
export class WhatsappExecutionService {
  private readonly logger = new Logger('WhatsappExecutionService');

  constructor(
    @InjectRepository(NotificationLog)
    private readonly logs: Repository<NotificationLog>,
    @InjectRepository(WhatsappContact)
    private readonly contacts: Repository<WhatsappContact>,
    @InjectRepository(Customer)
    private readonly customers: Repository<Customer>,
    private readonly router: WhatsappMessageRouter,
    private readonly templates: WhatsappTemplateService,
    private readonly messaging: WhatsappMessagingService,
    private readonly queue: QueueService,
    private readonly usage: UsageService,
    private readonly ctx: TenantContextService,
    private readonly subscriptions: SubscriptionService,
<<<<<<< HEAD
  ) {}

=======
    // Optional so direct-construction tests keep working; Nest injects it.
    @Optional() private readonly config?: ConfigService,
    // Optional + last so direct-construction tests keep working; Nest injects it.
    @Optional()
    @InjectRepository(WhatsappAccount)
    private readonly accountsRepo?: Repository<WhatsappAccount>,
  ) {}

  /** No-op stand-in when the repository was not injected (direct constructions). */
  private get accounts(): Pick<Repository<WhatsappAccount>, 'update'> {
    return (
      this.accountsRepo ?? {
        update: () =>
          Promise.resolve({ affected: 0, raw: [], generatedMaps: [] }),
      }
    );
  }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  /**
   * Sends a template message immediately and records the outcome.
   *
   * `claim` (gap-closure pass — see docs/CACHING_QUEUES_AUDIT.md §0.8.11,
   * recovery hardened further in §0.8.5): when supplied — ONLY the
   * queued/scheduled path does this — this method first atomically claims the
   * given `NotificationLog` row (-> SENDING) before doing anything else. If
   * the claim affects zero rows, the row is currently claimed by a genuinely
   * in-flight send, so this call returns immediately without sending anything
   * a second time. On completion the SAME row is updated in place (not a
   * second `recordLog` insert, which is what happened before this fix).
   *
   * RECOVERY (§0.8.5): the claim accepts a row in EITHER QUEUED (never
   * claimed) or STALE SENDING (claimed more than `WHATSAPP_SENDING_STALE_MS`
   * ago — the worker that claimed it crashed before ever writing SENT/FAILED).
   * Before this fix the claim only matched `status = QUEUED`, so a worker
   * crash mid-send left the row stuck in SENDING FOREVER: BullMQ's own
   * stalled-job detection still redelivers that exact job (same jobId, same
   * payload) to another worker, but the redelivered call's claim attempt was
   * always rejected as "already claimed" — the message was simply never sent
   * and never retried, silently.
   *
   * RECONCILIATION (gap-closure pass — see docs/CACHING_QUEUES_AUDIT.md
   * §0.11): a STALE reclaim (as opposed to a fresh QUEUED claim) can mean the
   * PRIOR attempt already got a successful response from Meta — a real
   * `provider_ref` was persisted — and crashed only during the FINAL status
   * write. Resending in that case would deliver the message to the customer
   * TWICE. This is now checked explicitly: if the reclaimed row already
   * carries a `provider_ref`, the provider is never called again — the row is
   * reconciled to SENT using the `provider_ref` already on file instead. The
   * one window this cannot close: a crash strictly BETWEEN the provider
   * accepting the message and OUR immediate `provider_ref` write below — that
   * remains a genuine, unavoidable at-least-once gap (no transactional
   * coordination with Meta is possible), and is documented here rather than
   * silently assumed away.
   */
  async sendTemplateMessage(
    tenantId: string,
    templateId: string,
    dto: SendTemplateMessageDto,
    claim?: { logId: string },
  ) {
    let priorProviderRef: string | null | undefined;
    if (claim) {
      const claimResult = await this.claimQueuedLog(tenantId, claim.logId);
      if (!claimResult.claimed) {
<<<<<<< HEAD
        this.logger.warn(`whatsapp send job for log ${claim.logId} was already claimed/handled — skipping duplicate delivery`);
=======
        this.logger.warn(
          `whatsapp send job for log ${claim.logId} was already claimed/handled — skipping duplicate delivery`,
        );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        return {
          status: WHATSAPP_DELIVERY_STATUS.SENDING,
          providerMessageId: undefined,
          error: undefined,
          recipient: undefined,
          logId: claim.logId,
          duplicate: true,
        };
      }
      priorProviderRef = claimResult.priorProviderRef;
    }

    // FND-031: also enforced at the route level (SubscriptionAccessGuard, for
    // the HTTP path) — repeated here so a QUEUED/worker-triggered call into
    // this same seam is covered too (background paths never go through a
    // guard). Placed after the reconciliation early-return above (RECLAIMING
    // an already-sent message is not a NEW send) but before resolving
    // account/template/recipient (fail fast on a genuinely new send).
    await this.subscriptions.assertBillableActionAllowed(tenantId);

    const account = await this.router.resolveForSend(tenantId, {
      accountId: dto.accountId,
      branchId: dto.branchId,
    });
    // The sender's WABA is passed so a template can never go out through a
    // number on a different WhatsApp Business Account than the one it lives on.
    const template = await this.templates.getSendableTemplate(
      tenantId,
      templateId,
      account.wabaId,
    );
    const recipient = await this.resolveRecipient(tenantId, dto);

    if (claim && priorProviderRef) {
      // See RECONCILIATION above: the row we just reclaimed already has a
      // provider_ref from a prior attempt that crashed before finalizing —
      // treat it as already delivered rather than risk a real duplicate send.
      this.logger.warn(
        `whatsapp send job for log ${claim.logId} was reclaimed from a stale SENDING row that ALREADY has ` +
          `provider_ref=${priorProviderRef} — a prior attempt reached the provider before crashing. Reconciling ` +
          'to SENT WITHOUT resending, to avoid a guaranteed duplicate delivery.',
      );
<<<<<<< HEAD
      const log = await this.updateClaimedLog(claim.logId, template.id, recipient, WHATSAPP_DELIVERY_STATUS.SENT, {
        sentAt: new Date(),
        providerRef: priorProviderRef,
      });
=======
      const log = await this.updateClaimedLog(
        claim.logId,
        template.id,
        recipient,
        WHATSAPP_DELIVERY_STATUS.SENT,
        {
          sentAt: new Date(),
          providerRef: priorProviderRef,
        },
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      return {
        status: WHATSAPP_DELIVERY_STATUS.SENT,
        providerMessageId: priorProviderRef,
        error: undefined,
<<<<<<< HEAD
        recipient: { type: recipient.recipientType, id: recipient.recipientId, to: recipient.to },
=======
        recipient: {
          type: recipient.recipientType,
          id: recipient.recipientId,
          to: recipient.to,
        },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        logId: log.id,
        reconciled: true,
      };
    }

    // FND-021: refuse a send that is missing a placeholder the template's
    // BODY component actually declares, BEFORE the provider call. Same
    // shared seam as the opt-out check below — the scheduled/automation path
    // already supplies every required variable (it is the reference
    // implementation), so this passes harmlessly there; it is the manual
    // Send dialog that previously had no variable input at all.
    const missing = missingVariables(template.components, dto.variables);
    if (missing.length > 0) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Missing required template variable(s): ${missing.join(', ')}`,
        publicContext: { missing },
      });
    }

    // FND-024: refuse a send to a customer who has opted out, BEFORE the
    // provider call — this is the single send seam (immediate,
    // scheduled-via-worker, and campaign sends via
    // WhatsappCampaignDeliveryProvider all reuse it), so this one check
    // covers the ad-hoc/direct path (which had NO consent check at all) and
    // backstops the campaign path (which already gates earlier, at
    // CampaignDispatchService.checkConsent, for its own SKIPPED bookkeeping).
    // An opt-out that arrives after a job was enqueued is honored here, at
    // dispatch time, not just at enqueue time.
    if (recipient.optedOutAt) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'This customer has opted out of WhatsApp messages',
<<<<<<< HEAD
      });
    }

=======
        // Machine-readable, so a caller can refuse to reroute (e.g. to email).
        publicContext: { reason: SEND_REFUSAL_REASON.OPTED_OUT },
      });
    }

    // Residency plan P5 — consent for MARKETING-category templates. The campaign
    // path already gates on `marketing_opt_in` before it gets here; this is the
    // same rule at the single send seam, so the ad-hoc, notification and
    // workflow paths cannot send marketing content to someone who never agreed.
    // UTILITY / AUTHENTICATION templates (appointment notices, codes) are not
    // marketing and are unaffected. Recording WHEN/WHERE/under which wording a
    // consent was given is not modelled yet (only the boolean exists).
    if (
      this.flag('WHATSAPP_ENFORCE_MARKETING_OPT_IN', true) &&
      String(template.category ?? '').toUpperCase() === 'MARKETING' &&
      recipient.marketingOptIn !== true
    ) {
      await this.refuse(
        claim,
        template.id,
        recipient,
        'This recipient has not given marketing consent for WhatsApp',
        { reason: SEND_REFUSAL_REASON.NO_MARKETING_CONSENT },
      );
    }

    // Residency plan P5 — what may leave over WhatsApp at all. Reports the
    // category and variable NAME, never the value. See whatsapp-content-policy.ts.
    const policyMode = resolveContentPolicyMode(
      this.config?.get('WHATSAPP_CONTENT_POLICY', 'enforce'),
    );
    if (policyMode !== 'off') {
      const violations = assessTemplateContent(
        template.components,
        dto.variables,
      );
      if (violations.length > 0) {
        const reason = describeViolations(violations);
        if (policyMode === 'enforce') {
          this.logger.warn(
            `Blocked WhatsApp template send (tenant=${tenantId}, template=${template.id}): ${reason}`,
          );
          await this.refuse(
            claim,
            template.id,
            recipient,
            `Blocked by the WhatsApp content policy: ${reason}`,
            {
              reason: SEND_REFUSAL_REASON.CONTENT_POLICY,
              violations: violations.map((v) => ({
                category: v.category,
                variable: v.variable,
              })),
            },
          );
        }
        this.logger.warn(
          `[monitor] WhatsApp content policy would block this send (tenant=${tenantId}, template=${template.id}): ${reason}`,
        );
      }
    }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    // Quota: WhatsApp messages are usage-limited. This is the single send seam
    // (immediate, scheduled-via-worker, and campaign sends all reuse it), so the
    // check/meter here covers every path — including background jobs. No-op under
    // free mode / override; throws 422 when the monthly message cap is reached.
    //
    // FND-034: reserved ATOMICALLY before the provider call (closing the
    // check-then-act race — see UsageService.incrementIfWithinLimit), then
    // released (decremented back) below if the send doesn't actually succeed.
    // A DB transaction can't wrap the provider call (external HTTP, and
    // holding a transaction open across a slow network call would be its own
    // bug), so release-on-failure is explicit here rather than a rollback.
    const admission = await this.usage.incrementIfWithinLimit(
      tenantId,
      USAGE_METRIC.WHATSAPP_MESSAGES,
      1,
    );
    if (!admission.applied) {
<<<<<<< HEAD
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
=======
      throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        message: `Usage limit reached for ${USAGE_METRIC.WHATSAPP_MESSAGES} (${admission.used}/${admission.limit})`,
        publicContext: {
          metric: USAGE_METRIC.WHATSAPP_MESSAGES,
          used: admission.used,
          limit: admission.limit,
          requested: 1,
        },
      });
    }

    let result;
    try {
      result = await this.messaging.send({
        tenantId,
        accountId: account.id,
        mode: account.mode,
        phoneNumberId: account.phoneNumberId,
        to: recipient.to,
        templateId: template.id,
        templateName: template.name,
        language: template.language,
        variables: dto.variables,
        // Parameters are built from the TEMPLATE's own placeholder list, in
        // Meta's order — never from the caller's map iteration order.
        templateParameters: orderedBodyParameters(template.components),
        parameterFormat: templateParameterFormat(template.components),
        buttonParameters: urlButtonParameters(template.components).map((p) => ({
          index: p.index,
          text: String(dto.variables?.[p.key] ?? ''),
        })),
      });
    } catch (err) {
      // cid lets this be traced back to the originating HTTP request or queue
      // job — this send path is shared by immediate, scheduled and campaign
      // sends, so a bare message alone can't be correlated to any of them.
      this.logger.error(
        `[cid=${this.ctx.getCorrelationId() ?? '-'}] WhatsApp provider threw during send (account=${account.id})`,
        err as Error,
      );
      result = {
        success: false,
        error: (err as Error)?.message ?? 'provider error',
      };
    }

    const status = result.success
      ? WHATSAPP_DELIVERY_STATUS.SENT
      : WHATSAPP_DELIVERY_STATUS.FAILED;

<<<<<<< HEAD
    // Only successful sends actually cost quota (unchanged, pre-existing
    // behavior) — a failure releases the reservation taken above.
    if (!result.success) {
      await this.usage.release(tenantId, USAGE_METRIC.WHATSAPP_MESSAGES, 1);
    }

=======
    // Meta refused because of the TEMPLATE's own state (paused / disabled /
    // not found in that language). Our mirror is evidently behind — a webhook
    // was late or missed. Re-read the real verdict so the next attempt (and the
    // UI) stop treating it as sendable. Best effort and read-only: it can only
    // pull our state toward Meta's, never invent one.
    if (
      !result.success &&
      result.errorCode &&
      TEMPLATE_STATE_ERROR_CODES.has(result.errorCode)
    ) {
      void this.templates
        .refresh(tenantId, template.id)
        .catch((err: unknown) => {
          this.logger.warn(
            `Template ${template.id} refresh after Meta error ${result.errorCode} failed: ${(err as Error)?.message}`,
          );
        });
    }

    // Meta error 190 = the access token is expired / revoked / invalidated. Every
    // further send would fail the same way, so the account is marked EXPIRED: the
    // resolver then stops offering it and the clinic sees "reauthorize" instead
    // of a stream of failed messages. Only moves a CONNECTED account.
    if (!result.success && result.errorCode === META_INVALID_TOKEN_CODE) {
      await this.accounts
        .update(
          {
            id: account.id,
            tenant: { id: tenantId },
            connection_status: WHATSAPP_CONNECTION_STATUS.CONNECTED,
          },
          { connection_status: WHATSAPP_CONNECTION_STATUS.EXPIRED },
        )
        .then(() =>
          this.logger.warn(
            `WhatsApp account ${account.id} marked EXPIRED after Meta error 190 (tenant=${tenantId})`,
          ),
        )
        .catch((err: unknown) =>
          this.logger.warn(
            `Could not mark account ${account.id} expired: ${(err as Error)?.message}`,
          ),
        );
    }

    // Only successful sends actually cost quota (unchanged, pre-existing
    // behavior) — a failure releases the reservation taken above.
    if (!result.success) {
      await this.usage.release(tenantId, USAGE_METRIC.WHATSAPP_MESSAGES, 1);
    }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    // provider_ref is written REGARDLESS of what happens after this point —
    // narrows (does not eliminate — see RECONCILIATION above) the crash
    // window in which Meta has accepted the message but we have no durable
    // record of it, and is what a stale reclaim checks on its next attempt.
    const log = claim
<<<<<<< HEAD
      ? await this.updateClaimedLog(claim.logId, template.id, recipient, status, {
          error: result.success ? undefined : result.error,
          sentAt: result.success ? new Date() : undefined,
          providerRef: result.success ? result.providerMessageId : undefined,
        })
=======
      ? await this.updateClaimedLog(
          claim.logId,
          template.id,
          recipient,
          status,
          {
            error: result.success ? undefined : result.error,
            sentAt: result.success ? new Date() : undefined,
            providerRef: result.success ? result.providerMessageId : undefined,
          },
        )
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      : await this.recordLog(tenantId, template.id, recipient, status, {
          error: result.success ? undefined : result.error,
          sentAt: result.success ? new Date() : undefined,
          providerRef: result.success ? result.providerMessageId : undefined,
        });

    return {
      status,
      providerMessageId: result.success ? result.providerMessageId : undefined,
      // Surfaced (not just logged) so callers can classify the failure —
      // CampaignDispatchService needs the provider's text to decide
      // TRANSIENT (retry) vs PERMANENT (don't). Safe to expose: provider error
      // strings carry no credentials.
      error: result.success ? undefined : result.error,
      // Meta's numeric code (no text, nothing sensitive) so a caller can tell a
      // failure that will repeat from one worth retrying — see
      // notifications/meta-error-classification.ts.
      errorCode: result.success ? undefined : result.errorCode,
      // Possibly delivered: the caller must not resend on its own.
      ambiguous: result.success ? undefined : result.ambiguous === true,
      recipient: {
        type: recipient.recipientType,
        id: recipient.recipientId,
        to: recipient.to,
      },
      logId: log.id,
    };
  }

  /**
   * Atomic claim to SENDING. Matches a row that is either QUEUED (fresh) or a
   * STALE SENDING (claimed more than `WHATSAPP_SENDING_STALE_MS` ago, or with
   * no `claimed_at` at all — a row from before this column existed): both are
   * legitimate to (re)claim. A row genuinely SENDING within the stale window
   * is NOT matched, so a real in-flight send can never be claimed twice.
   * Returns `claimed: false` if the row is currently in-flight, already
   * SENT/FAILED, or doesn't exist.
   *
   * `priorProviderRef` (best-effort read, taken before the claim UPDATE — the
   * UPDATE's WHERE clause remains the actual atomicity guard, this is purely
   * informational) lets the caller detect a stale-SENDING reclaim whose prior
   * attempt already reached the provider — see the RECONCILIATION docstring
   * on `sendTemplateMessage`.
   */
  private async claimQueuedLog(
    tenantId: string,
    logId: string,
  ): Promise<{ claimed: boolean; priorProviderRef?: string | null }> {
<<<<<<< HEAD
    const existing = await this.logs.findOne({ where: { id: logId, tenant: { id: tenantId } } });
=======
    const existing = await this.logs.findOne({
      where: { id: logId, tenant: { id: tenantId } },
    });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    const staleCutoff = new Date(Date.now() - WHATSAPP_SENDING_STALE_MS);
    const result = await this.logs
      .createQueryBuilder()
      .update(NotificationLog)
<<<<<<< HEAD
      .set({ status: WHATSAPP_DELIVERY_STATUS.SENDING, claimed_at: () => 'NOW()' })
=======
      .set({
        status: WHATSAPP_DELIVERY_STATUS.SENDING,
        claimed_at: () => 'NOW()',
      })
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      .where(
        'id = :logId AND "tenantId" = :tenantId AND (status = :queued OR (status = :sending AND (claimed_at IS NULL OR claimed_at < :staleCutoff)))',
        {
          logId,
          tenantId,
          queued: WHATSAPP_DELIVERY_STATUS.QUEUED,
          sending: WHATSAPP_DELIVERY_STATUS.SENDING,
          staleCutoff,
        },
      )
      .execute();
    const claimed = (result.affected ?? 0) > 0;
<<<<<<< HEAD
    return { claimed, priorProviderRef: claimed ? existing?.provider_ref : undefined };
=======
    return {
      claimed,
      priorProviderRef: claimed ? existing?.provider_ref : undefined,
    };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  }

  /**
   * Claim-or-detect-duplicate for a business-keyed send that has NO
   * pre-existing `NotificationLog` row of its own — e.g. the workflow
   * engine's WHATSAPP action, which sends a free-form SESSION message via
   * `WhatsappMessagingService.sendSession` directly and has no
   * QUEUED/SENDING lifecycle to claim (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.11). Inserts a SENDING row keyed by
   * `sourceRef`; the column's partial-unique index (migration
   * `WorkflowActionSourceRef1730016000000`) makes a second insert for the
   * SAME `sourceRef` fail with 23505 instead of silently succeeding — that is
   * the actual atomicity guarantee, not the insert-then-check pattern this
   * method's code happens to read like.
   */
  async claimBySourceRef(
    tenantId: string,
    channel: string,
    sourceRef: string,
  ): Promise<{ claimed: boolean; log: NotificationLog }> {
    try {
      const log = await this.logs.save(
        this.logs.create({
          tenant: { id: tenantId } as Tenant,
          channel,
          status: WHATSAPP_DELIVERY_STATUS.SENDING,
          source_ref: sourceRef,
          claimed_at: new Date(),
        }),
      );
      return { claimed: true, log };
    } catch (err) {
      if ((err as { code?: string })?.code === PG_UNIQUE_VIOLATION) {
        const existing = await this.logs.findOneBy({ source_ref: sourceRef });
        if (existing) return { claimed: false, log: existing };
      }
      throw err;
    }
  }

  /** Finalizes a row claimed via `claimBySourceRef` — same row, no second insert. */
  async finalizeBySourceRef(
    logId: string,
    status: string,
    opts: { providerRef?: string; error?: string; sentAt?: Date },
  ): Promise<void> {
    await this.logs.update(
      { id: logId },
<<<<<<< HEAD
      { status, provider_ref: opts.providerRef, error_message: opts.error, sent_at: opts.sentAt },
=======
      {
        status,
        provider_ref: opts.providerRef,
        error_message: opts.error,
        sent_at: opts.sentAt,
      },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    );
  }

  /**
   * Queues a template message for future send (status QUEUED). Queue-ready seam:
   * a BullMQ delayed job would carry the send params; here we validate and
   * record the QUEUED log so it is auditable.
   */
  async scheduleMessage(
    tenantId: string,
    templateId: string,
    dto: SendTemplateMessageDto,
  ) {
    if (!dto.scheduledAt) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'scheduledAt is required to schedule a message',
      });
    }
    // Validate routing + template + recipient up front so scheduling fails fast
    // (the actual account is re-resolved by the worker at send time).
    const scheduledAccount = await this.router.resolveForSend(tenantId, {
      accountId: dto.accountId,
      branchId: dto.branchId,
    });
    await this.templates.getSendableTemplate(
      tenantId,
      templateId,
      scheduledAccount.wabaId,
    );
    const recipient = await this.resolveRecipient(tenantId, dto);

    const log = await this.recordLog(
      tenantId,
      templateId,
      recipient,
      WHATSAPP_DELIVERY_STATUS.QUEUED,
      {},
    );

    // Produce a DELAYED send job; the whatsapp worker performs the actual send
    // (reusing sendTemplateMessage) at scheduledAt. `logId` + a deterministic
    // jobId (gap-closure pass — see docs/CACHING_QUEUES_AUDIT.md §0.8.11) are
    // what let the worker claim this exact row atomically — this queue
    // previously had NEITHER a jobId NOR any DB-level dedupe.
    const delay = Math.max(0, new Date(dto.scheduledAt).getTime() - Date.now());
    await this.queue.enqueueWhatsappSend(
      {
        tenantId,
        templateId,
        logId: log.id,
        payload: {
          accountId: dto.accountId,
          branchId: dto.branchId,
          contactId: dto.contactId,
          customerId: dto.customerId,
          toWaId: dto.toWaId,
          variables: dto.variables,
        },
      },
      { delay, jobId: `whatsapp-send-${log.id}` },
    );

    return {
      status: WHATSAPP_DELIVERY_STATUS.QUEUED,
      scheduledAt: dto.scheduledAt,
      logId: log.id,
    };
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  private flag(name: string, fallback: boolean): boolean {
    const raw = this.config?.get(name);
    if (raw === undefined || raw === null || raw === '') return fallback;
    return String(raw).toLowerCase() !== 'false';
  }

  /**
   * Refuses a send on policy grounds. When the send was claimed (the queued
   * path) the claimed log row is finalised as FAILED first, so a refusal does
   * not strand it in SENDING until the stale-reclaim window; the redelivered
   * job then finds the row handled and skips instead of re-evaluating.
   */
  private async refuse(
    claim: { logId: string } | undefined,
    templateId: string,
    recipient: ResolvedRecipient,
    message: string,
    publicContext?: Record<string, unknown>,
  ): Promise<never> {
    if (claim) {
      await this.updateClaimedLog(
        claim.logId,
        templateId,
        recipient,
        WHATSAPP_DELIVERY_STATUS.FAILED,
        { error: message },
      );
    }
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
      message,
      publicContext,
    });
  }

  private async resolveRecipient(
    tenantId: string,
    dto: SendTemplateMessageDto,
  ): Promise<ResolvedRecipient> {
    if (dto.contactId) {
      const contact = await this.contacts.findOne({
        where: { id: dto.contactId, tenant: { id: tenantId } },
        // The patient this number belongs to carries the consent, so a send by
        // contact is held to the same opt-out / marketing rules as a send by customer.
        relations: { customer: true },
      });
      if (!contact) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Contact not found',
        });
      }
      if (!contact.wa_id) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'Contact has no WhatsApp id',
        });
      }
      return {
        to: contact.wa_id,
        recipientType: WHATSAPP_RECIPIENT_TYPE.CONTACT,
        recipientId: contact.id,
        optedOutAt: contact.customer?.opted_out_at,
        marketingOptIn: contact.customer
          ? contact.customer.marketing_opt_in === true
          : undefined,
      };
    }

    if (dto.customerId) {
      const customer = await this.customers.findOne({
        where: { id: dto.customerId, tenant: { id: tenantId } },
      });
      if (!customer) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Customer not found',
        });
      }
      return {
        to: customer.phone,
        recipientType: WHATSAPP_RECIPIENT_TYPE.CUSTOMER,
        recipientId: customer.id,
        optedOutAt: customer.opted_out_at,
<<<<<<< HEAD
=======
        marketingOptIn: customer.marketing_opt_in === true,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      };
    }

    if (dto.toWaId) {
      return { to: dto.toWaId, recipientType: WHATSAPP_RECIPIENT_TYPE.RAW };
    }

    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: 'Provide one recipient: contactId, customerId, or toWaId',
    });
  }

  private recordLog(
    tenantId: string,
    templateId: string,
    recipient: ResolvedRecipient,
    status: string,
    opts: { error?: string; sentAt?: Date; providerRef?: string },
  ): Promise<NotificationLog> {
    const log = this.logs.create({
      tenant: { id: tenantId } as Tenant,
      template_id: templateId,
      recipient_type: recipient.recipientType,
      recipient_id: recipient.recipientId,
      channel: WHATSAPP_CHANNEL,
      status,
      error_message: opts.error,
      sent_at: opts.sentAt,
      provider_ref: opts.providerRef,
    });
    return this.logs.save(log);
  }

  /**
   * Updates the SAME log row a queued send already claimed, in place, instead
   * of `recordLog`'s INSERT (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.8.11). Before this fix, a queued send
   * produced TWO rows: the QUEUED one from `scheduleMessage` and a second,
   * separate one the worker created fresh — this collapses back to one.
   */
  private async updateClaimedLog(
    logId: string,
    templateId: string,
    recipient: ResolvedRecipient,
    status: string,
    opts: { error?: string; sentAt?: Date; providerRef?: string },
  ): Promise<NotificationLog> {
    await this.logs.update(
      { id: logId },
      {
        template_id: templateId,
        recipient_type: recipient.recipientType,
        recipient_id: recipient.recipientId,
        status,
        error_message: opts.error,
        sent_at: opts.sentAt,
        provider_ref: opts.providerRef,
      },
    );
    const updated = await this.logs.findOneBy({ id: logId });
<<<<<<< HEAD
    if (!updated) throw new AppError(ErrorCode.NOT_FOUND, { message: 'Claimed notification log vanished mid-send' });
=======
    if (!updated)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Claimed notification log vanished mid-send',
      });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    return updated;
  }
}
