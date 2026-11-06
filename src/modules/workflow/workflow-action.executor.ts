import { Injectable } from '@nestjs/common';

import { WorkflowActionSpec } from '../../entities/Workflows/Workflow';
import { EmailService } from '../email/email.service';
import { EmailTemplateKey } from '../email/email.templates';
import { WhatsappMessagingService } from '../whatsapp/whatsapp-messaging.service';
import { WhatsappMessageRouter } from '../whatsapp/routing/whatsapp-message.router';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
<<<<<<< HEAD
import { WHATSAPP_CHANNEL, WHATSAPP_DELIVERY_STATUS } from '../whatsapp/whatsapp.constants';
import type {
  WhatsappReplyButton,
  WhatsappListSection,
} from '../whatsapp/providers/whatsapp-message.provider.interface';
import { AiOrchestratorService } from '../ai-orchestrator/ai-orchestrator.service';
import { AI_CHANNEL } from '../ai-orchestrator/ai-channel.constants';
import { WORKFLOW_ACTION_TYPE } from './workflow.constants';
=======
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import {
  WHATSAPP_CHANNEL,
  WHATSAPP_DELIVERY_STATUS,
} from '../whatsapp/whatsapp.constants';
import {
  missingVariables,
  renderTemplateBody,
} from '../whatsapp/template-variables.util';
import {
  WORKFLOW_ACTION_TYPE,
  WORKFLOW_RECIPIENT_TYPE,
  WORKFLOW_RECIPIENT_TYPES,
} from './workflow.constants';
import { WorkflowRecipientResolver } from './workflow-recipient.resolver';
import {
  hasWorkflowPlaceholder,
  renderWorkflowMessage,
} from './workflow-message-placeholders';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

export interface ActionOutcome {
  /**
   * `SKIPPED` = a deliberate, expected non-send (e.g. the patient opted out). It
   * is recorded on the run like any result but is NOT a failure: the processor
   * neither retries it nor marks the run FAILED.
   */
  status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
  detail?: string;
}

/**
 * Executes ONE workflow action by delegating to the EXISTING domain services —
 * the engine adds no business logic of its own:
 *   EMAIL    → EmailService (queued, idempotent, template-rendered)
 *   WHATSAPP → WhatsappMessagingService.sendSession (Cloud API session msg),
 *              optionally sourcing its text from an approved WhatsappTemplate
 *
 * Both action types resolve their recipient the SAME way, via
 * `WorkflowRecipientResolver` — `recipientType` (CUSTOMER | STAFF) plus the
 * run's `context.customerId`/`context.staffId`, never a raw address typed
 * into the builder.
 *
 * `dryRun` (the manual "Test Run" button) performs every real step EXCEPT
 * the actual provider send — recipient resolution, template lookup/
 * rendering, and content-completeness validation all still run for real, so
 * a dry run genuinely proves the action would work, without ever contacting
 * WhatsApp/Email. Its outcome detail is deliberately non-PII (recipient
 * TYPE, not the resolved address).
 *
 * Never throws for expected failures — returns a typed outcome the processor
 * records on the run (so a failed action retries at the queue, and the audit
 * trail stays complete).
 */
@Injectable()
export class WorkflowActionExecutor {

  constructor(
    private readonly email: EmailService,
    private readonly whatsappMessaging: WhatsappMessagingService,
    private readonly whatsappRouter: WhatsappMessageRouter,
    private readonly whatsappExecution: WhatsappExecutionService,
<<<<<<< HEAD
    private readonly notifications: NotificationSchedulerService,
    private readonly orchestrator: AiOrchestratorService,
=======
    private readonly whatsappTemplates: WhatsappTemplateService,
    private readonly recipients: WorkflowRecipientResolver,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  ) {}

  /**
   * `actionIndex` (gap-closure pass — see docs/CACHING_QUEUES_AUDIT.md §0.11)
   * feeds a per-action BUSINESS idempotency key (`workflow-action:{runId}:
   * {actionIndex}`), used below by whichever type-specific handler has a way
   * to use it. This exists because `WorkflowService.claimAction`'s atomic
   * claim only prevents CONCURRENT double-execution; it cannot prevent a
   * crash AFTER the side effect below already ran and BEFORE the claim's
   * result is recorded (see that method's docstring) from being reclaimed
   * later and re-executed. Each handler closes that specific residual window
   * using whatever mechanism fits its own operation type — a business key
<<<<<<< HEAD
   * (EMAIL/AI, which already have content-addressed logs) or a database
   * unique constraint (WHATSAPP/NOTIFICATION, which do not).
=======
   * (EMAIL, which already has a content-addressed log) or a database unique
   * constraint (WHATSAPP, which does not).
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   */
  async execute(
    tenantId: string,
    runId: string,
    actionIndex: number,
    action: WorkflowActionSpec,
    context: Record<string, unknown>,
    dryRun = false,
  ): Promise<ActionOutcome> {
    const cfg = action.config ?? {};
    const idempotencyKey = `workflow-action:${runId}:${actionIndex}`;
<<<<<<< HEAD
    try {
      switch (action.type) {
        case WORKFLOW_ACTION_TYPE.EMAIL:
          return await this.email_(tenantId, cfg, context, idempotencyKey);
        case WORKFLOW_ACTION_TYPE.WHATSAPP:
          return await this.whatsapp_(tenantId, cfg, context, idempotencyKey);
        case WORKFLOW_ACTION_TYPE.NOTIFICATION:
          return await this.notification_(tenantId, cfg, context, idempotencyKey);
        case WORKFLOW_ACTION_TYPE.WEBHOOK:
          return await this.webhook_(tenantId, runId, cfg, context, idempotencyKey);
        case WORKFLOW_ACTION_TYPE.AI:
          return await this.ai_(tenantId, cfg, idempotencyKey);
=======
    const recipientType = this.str(action.recipientType);
    if (!recipientType || !WORKFLOW_RECIPIENT_TYPES.includes(recipientType)) {
      return {
        status: 'FAILED',
        detail: 'Action requires a valid recipientType ("CUSTOMER" or "STAFF")',
      };
    }
    try {
      switch (action.type) {
        case WORKFLOW_ACTION_TYPE.EMAIL:
          return await this.email_(
            tenantId,
            recipientType,
            cfg,
            context,
            idempotencyKey,
            dryRun,
          );
        case WORKFLOW_ACTION_TYPE.WHATSAPP:
          return await this.whatsapp_(
            tenantId,
            recipientType,
            cfg,
            context,
            idempotencyKey,
            dryRun,
          );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        default:
          return {
            status: 'FAILED',
            detail: `Unknown action type "${action.type}"`,
          };
      }
    } catch (err) {
      return {
        status: 'FAILED',
        detail: (err as Error)?.message ?? 'action error',
      };
    }
  }

  // ── EMAIL ───────────────────────────────────────────────────────────────

  private async email_(
    tenantId: string,
    recipientType: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
    idempotencyKey: string,
<<<<<<< HEAD
=======
    dryRun: boolean,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  ): Promise<ActionOutcome> {
    const contact = await this.recipients.resolve(
      tenantId,
      recipientType,
      context,
    );
    if (!contact?.email) {
      return {
        status: 'FAILED',
        detail: `Could not resolve an email address for recipientType "${recipientType}"`,
      };
    }
    const template = (this.str(cfg.templateKey) ??
      'generic') as EmailTemplateKey;

    if (dryRun) {
      return {
        status: 'SUCCEEDED',
        detail: `[dry run] EMAIL ("${template}") would be sent to ${recipientType.toLowerCase()}`,
      };
    }

    const variables: Record<string, unknown> = {
      ...(this.obj(cfg.variables) ?? {}),
      ...(this.str(cfg.subject) ? { subject: this.str(cfg.subject) } : {}),
      ...(this.str(cfg.body)
        ? { body: this.str(cfg.body), message: this.str(cfg.body) }
        : {}),
      context,
    };
    // Business key, NOT the content-hash fallback — a stale-reclaimed retry of
    // THIS action must dedupe on being the SAME action, even if `context`
    // (and therefore the rendered content) has since drifted.
<<<<<<< HEAD
    await this.email.send({ to, template, variables, tenantId, idempotencyKey });
    return { status: 'SUCCEEDED', detail: `email "${template}" queued to ${Array.isArray(to) ? to.length + ' recipients' : to}` };
=======
    await this.email.send({
      to: contact.email,
      template,
      variables,
      tenantId,
      idempotencyKey,
    });
    return {
      status: 'SUCCEEDED',
      detail: `email "${template}" queued to ${recipientType.toLowerCase()}`,
    };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  }

  // ── WHATSAPP ──────────────────────────────────────────────────────────────

  /**
   * Unlike EMAIL (which reuses `email_logs`' own content-addressed claim),
   * `sendSession` has NO persistence or idempotency of its own (see
   * `WhatsappMessagingService` — "holds no persistence"). A stale-reclaimed
   * retry of this action would otherwise send the WhatsApp message a second
   * time with NOTHING stopping it. `WhatsappExecutionService.claimBySourceRef`
<<<<<<< HEAD
   * gives it the same DB-unique-constraint floor NOTIFICATION gets below —
=======
   * gives it the same DB-unique-constraint floor NOTIFICATION used to get —
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
   * see migration `WorkflowActionSourceRef1730016000000`.
   */
  private async whatsapp_(
    tenantId: string,
    recipientType: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
    idempotencyKey: string,
<<<<<<< HEAD
=======
    dryRun: boolean,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  ): Promise<ActionOutcome> {
    const contact = await this.recipients.resolve(
      tenantId,
      recipientType,
      context,
    );
    if (!contact?.phone) {
      return {
        status: 'FAILED',
        detail: `Could not resolve a WhatsApp number for recipientType "${recipientType}"`,
      };
    }
    const to = contact.phone;

    let text = this.str(cfg.text);
    const templateId = this.str(cfg.templateId);
    if (templateId) {
      // Throws NOT_FOUND / UNPROCESSABLE_ENTITY (not-approved) — caught by
      // `execute()`'s try/catch and turned into a FAILED outcome, same as
      // every other expected failure here.
      const template = await this.whatsappTemplates.getSendableTemplate(
        tenantId,
        templateId,
      );
      const variables = this.obj(cfg.variables);
      const missing = missingVariables(template.components, variables);
      if (missing.length) {
        return {
          status: 'FAILED',
          detail: `WhatsApp template is missing variable(s): ${missing.join(', ')}`,
        };
      }
      text = renderTemplateBody(template.components, variables);
    }
    if (!text) {
      return {
        status: 'FAILED',
        detail: 'WHATSAPP action requires `text` or an approved `templateId`',
      };
    }
    // Plain-text messages may address the patient/clinic by placeholder. An
    // approved template's text has already been fully rendered above.
    if (!templateId && hasWorkflowPlaceholder(text)) {
      text = renderWorkflowMessage(
        text,
        await this.recipients.placeholderValues(tenantId, context),
      );
    }

    // A workflow message is business-INITIATED, so a patient who said STOP (or
    // unsubscribed, or asked to be erased) must not receive it. Checked BEFORE the
    // dry-run return and BEFORE the claim: a dry run reports the same decision,
    // and nothing is claimed, so no log row is left dangling in SENDING.
    // `sendSession` itself cannot enforce this — it is also the reply channel for
    // a patient's own message and only sees a phone number, never a customer.
    // A STAFF recipient carries no opt-out and is never blocked here.
    if (
      recipientType === WORKFLOW_RECIPIENT_TYPE.CUSTOMER &&
      contact.optedOutAt
    ) {
      return {
        status: 'SKIPPED',
        detail: `${dryRun ? '[dry run] ' : ''}WhatsApp not sent: the patient has opted out of messages`,
      };
    }

    if (dryRun) {
      return {
        status: 'SUCCEEDED',
        detail: `[dry run] WHATSAPP would be sent to ${recipientType.toLowerCase()}`,
      };
    }

    const claim = await this.whatsappExecution.claimBySourceRef(
      tenantId,
      WHATSAPP_CHANNEL,
      idempotencyKey,
    );
    if (!claim.claimed) {
      return {
        status: 'SUCCEEDED',
        detail: `whatsapp already sent for this action (dedup via ${idempotencyKey})`,
      };
    }

    const claim = await this.whatsappExecution.claimBySourceRef(tenantId, WHATSAPP_CHANNEL, idempotencyKey);
    if (!claim.claimed) {
      return { status: 'SUCCEEDED', detail: `whatsapp already sent for this action (dedup via ${idempotencyKey})` };
    }

    // The action can only send from this tenant's own connected number — there
    // is no shared platform number to fall back to, so an unresolvable account
    // is a failed action, not a silent downgrade.
    let account;
    try {
      account = await this.whatsappRouter.resolveForSend(tenantId, {});
    } catch (err) {
      const detail = (err as Error)?.message ?? 'no usable WhatsApp account';
<<<<<<< HEAD
      await this.whatsappExecution.finalizeBySourceRef(claim.log.id, WHATSAPP_DELIVERY_STATUS.FAILED, { error: detail });
=======
      await this.whatsappExecution.finalizeBySourceRef(
        claim.log.id,
        WHATSAPP_DELIVERY_STATUS.FAILED,
        { error: detail },
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      return { status: 'FAILED', detail };
    }

    const res = await this.whatsappMessaging.sendSession({
      tenantId,
      accountId: account.id,
      phoneNumberId: account.phoneNumberId,
      mode: account.mode,
      to,
      text,
    });
    // provider_ref is written REGARDLESS of outcome — narrows (does not
    // eliminate; see WhatsappExecutionService.sendTemplateMessage's
    // RECONCILIATION docstring for the same residual crash window here) the
    // gap between the provider accepting the message and us durably
    // recording that fact.
    await this.whatsappExecution.finalizeBySourceRef(
      claim.log.id,
<<<<<<< HEAD
      res.success ? WHATSAPP_DELIVERY_STATUS.SENT : WHATSAPP_DELIVERY_STATUS.FAILED,
      { providerRef: res.providerMessageId, error: res.success ? undefined : res.error, sentAt: res.success ? new Date() : undefined },
=======
      res.success
        ? WHATSAPP_DELIVERY_STATUS.SENT
        : WHATSAPP_DELIVERY_STATUS.FAILED,
      {
        providerRef: res.providerMessageId,
        error: res.success ? undefined : res.error,
        sentAt: res.success ? new Date() : undefined,
      },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    );
    return res.success
      ? {
          status: 'SUCCEEDED',
          detail: `whatsapp sent to ${recipientType.toLowerCase()} (${res.providerMessageId ?? 'ok'})`,
        }
      : { status: 'FAILED', detail: res.error ?? 'whatsapp send failed' };
  }

<<<<<<< HEAD
  // ── NOTIFICATION ────────────────────────────────────────────────────────

  private async notification_(
    tenantId: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<ActionOutcome> {
    const templateId = this.str(cfg.templateId);
    if (!templateId) return { status: 'FAILED', detail: 'NOTIFICATION action requires `templateId`' };
    const recipientId = this.str(cfg.recipientId) ?? this.str(context.customerId) ?? this.str(context.tenantId) ?? tenantId;
    const recipientType = this.str(cfg.recipientType) ?? (this.str(context.customerId) ? RECIPIENT_TYPE.CUSTOMER : RECIPIENT_TYPE.TENANT);
    // sourceRef: a stale-reclaimed retry of this SAME action must not create a
    // SECOND ScheduledNotification row (which would be dispatched
    // independently) — see NotificationSchedulerService.schedule's docstring.
    const scheduled = await this.notifications.schedule(
      tenantId,
      {
        templateId,
        appointmentId: this.str(context.appointmentId),
        recipientType,
        recipientId,
        scheduledAt: new Date().toISOString(),
      },
      idempotencyKey,
    );
    return { status: 'SUCCEEDED', detail: `notification scheduled (${scheduled.id})` };
  }

  // ── WEBHOOK ───────────────────────────────────────────────────────────────

  /**
   * AT-LEAST-ONCE BY DESIGN (gap-closure pass — see
   * docs/CACHING_QUEUES_AUDIT.md §0.11): unlike the other action types, this
   * engine does not control the receiving endpoint, so it cannot GUARANTEE
   * the receiver only acts on this once — the previous version did not even
   * give the receiver the tools to try. `idempotencyKey` here is STABLE
   * (derived from `runId`/`actionIndex`, not wall-clock) and sent both as a
   * body field and a header, following the same pattern payment providers use
   * (e.g. Stripe's `Idempotency-Key`): a receiver that wants exactly-once
   * handling can dedupe on it; one that doesn't is no worse off than before.
   * `sentAt` is kept alongside it for observability, but is NOT the
   * identifier — it changes on every retry and must never be used for dedupe.
   */
  private async webhook_(
    tenantId: string,
    runId: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<ActionOutcome> {
    const url = this.str(cfg.url);
    if (!url || !/^https?:\/\//i.test(url)) return { status: 'FAILED', detail: 'WEBHOOK action requires a valid http(s) `url`' };
    const body = JSON.stringify({ tenantId, runId, context, idempotencyKey, sentAt: new Date().toISOString() });
    const secret = this.str(cfg.secret);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Workflow-Idempotency-Key': idempotencyKey,
    };
    if (secret) headers['X-Workflow-Signature'] = createHmac('sha256', secret).update(body).digest('hex');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.webhookTimeoutMs);
    try {
      const res = await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
      return res.ok
        ? { status: 'SUCCEEDED', detail: `webhook ${res.status}` }
        : { status: 'FAILED', detail: `webhook HTTP ${res.status}` };
    } catch (err) {
      const message = (err as Error)?.name === 'AbortError' ? 'webhook timeout' : (err as Error)?.message;
      return { status: 'FAILED', detail: message ?? 'webhook error' };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── AI ──────────────────────────────────────────────────────────────────

  private async ai_(tenantId: string, cfg: Record<string, unknown>, idempotencyKey: string): Promise<ActionOutcome> {
    const prompt = this.str(cfg.prompt);
    if (!prompt) return { status: 'FAILED', detail: 'AI action requires `prompt`' };
    const result = await this.orchestrator.handle(tenantId, {
      channel: AI_CHANNEL.API,
      content: prompt,
      agentId: this.str(cfg.agentId),
      idempotencyKey,
    });
    return { status: 'SUCCEEDED', detail: `ai replied (conv ${result.aiConversationId})` };
  }

=======
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  // ── helpers ───────────────────────────────────────────────────────────────

  private str(v: unknown): string | undefined {
    return typeof v === 'string' && v.trim() ? v : undefined;
  }

  private obj(v: unknown): Record<string, unknown> | undefined {
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  }
}
