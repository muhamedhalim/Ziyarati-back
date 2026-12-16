import { Injectable } from '@nestjs/common';

import { WorkflowActionSpec } from '../../entities/Workflows/Workflow';
import { EmailService } from '../email/email.service';
import { EmailTemplateKey } from '../email/email.templates';
import { WhatsappMessagingService } from '../whatsapp/whatsapp-messaging.service';
import { WhatsappMessageRouter } from '../whatsapp/routing/whatsapp-message.router';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import {
  WHATSAPP_CHANNEL,
  WHATSAPP_DELIVERY_STATUS,
} from '../whatsapp/whatsapp.constants';
import { missingVariables } from '../whatsapp/template-variables.util';
import { interpretTemplateSend } from '../whatsapp/whatsapp-send-outcome';
import {
  WHATSAPP_SERVICE_WINDOW_HOURS,
  WhatsappServiceWindowService,
} from '../whatsapp/whatsapp-service-window.service';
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

/** Who / how one WHATSAPP action is addressed — resolved once, used by both paths. */
interface WhatsappRoute {
  tenantId: string;
  recipientType: string;
  phone: string;
  /** Only for a CUSTOMER recipient: the seam then applies the patient's consent. */
  customerId?: string;
  branchId?: string;
  idempotencyKey: string;
  dryRun: boolean;
}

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
 *   WHATSAPP → an approved template through WhatsappExecutionService
 *              (`type: template`), or free text through
 *              WhatsappMessagingService.sendSession inside the 24-hour window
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
    private readonly whatsappTemplates: WhatsappTemplateService,
    private readonly recipients: WorkflowRecipientResolver,
    private readonly serviceWindow: WhatsappServiceWindowService,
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
   * (EMAIL, which already has a content-addressed log) or a database unique
   * constraint (WHATSAPP, which does not).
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
    dryRun: boolean,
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
  }

  // ── WHATSAPP ──────────────────────────────────────────────────────────────

  /**
   * A workflow message is business-INITIATED. Two shapes (audit R1):
   *
   *  - `templateId` → a real TEMPLATE message through
   *    `WhatsappExecutionService.sendTemplateMessage`, the single send seam
   *    (approved status, the template's own WABA picks the number, variables,
   *    opt-out, marketing consent, content policy, quota). Never rendered to
   *    free text: Meta only delivers free text inside the 24-hour window.
   *  - `text` → a free-form SESSION message, sent only while the patient's
   *    24-hour customer service window on that number is open
   *    (`WhatsappServiceWindowService`); otherwise SKIPPED with the reason.
   *
   * Idempotency: both paths claim a `notification_logs` row keyed by the
   * action's business key (`claimBySourceRef`, unique `source_ref` — migration
   * `WorkflowActionSourceRef1730016000000`), so a retried action never sends
   * twice. The template path claims it QUEUED and lets the send seam's atomic
   * QUEUED -> SENDING claim be the at-most-once guard.
   */
  private async whatsapp_(
    tenantId: string,
    recipientType: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
    idempotencyKey: string,
    dryRun: boolean,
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

    const templateId = this.str(cfg.templateId);
    // A config error is reported as one before any consent decision: an action
    // with neither text nor template is broken for every recipient.
    if (!templateId && !this.str(cfg.text)) {
      return {
        status: 'FAILED',
        detail: 'WHATSAPP action requires `text` or an approved `templateId`',
      };
    }

    // A patient who said STOP (or unsubscribed, or asked to be erased) must not
    // receive a business-initiated message. Checked BEFORE the dry-run return
    // and BEFORE any claim, so a dry run reports the same decision and nothing
    // is left dangling. A STAFF recipient carries no opt-out.
    if (
      recipientType === WORKFLOW_RECIPIENT_TYPE.CUSTOMER &&
      contact.optedOutAt
    ) {
      return {
        status: 'SKIPPED',
        detail: `${dryRun ? '[dry run] ' : ''}WhatsApp not sent: the patient has opted out of messages`,
      };
    }

    const route = {
      tenantId,
      recipientType,
      phone: contact.phone,
      customerId:
        recipientType === WORKFLOW_RECIPIENT_TYPE.CUSTOMER
          ? this.str(context.customerId)
          : undefined,
      branchId: this.str(context.branchId),
      idempotencyKey,
      dryRun,
    };
    return templateId
      ? this.whatsappTemplate_(route, templateId, cfg, context)
      : this.whatsappText_(route, cfg, context);
  }

  /** The TEMPLATE path: `type: template` through the single send seam. */
  private async whatsappTemplate_(
    route: WhatsappRoute,
    templateId: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<ActionOutcome> {
    const { tenantId, recipientType, idempotencyKey, dryRun } = route;
    // Throws NOT_FOUND / UNPROCESSABLE_ENTITY (not approved) — caught by
    // `execute()` and turned into a FAILED outcome. The WABA rule runs inside
    // the send seam once the number is chosen from the template's WABA.
    const template = await this.whatsappTemplates.getSendableTemplate(
      tenantId,
      templateId,
    );
    const variables = await this.templateVariables(tenantId, cfg, context);
    const missing = missingVariables(template.components, variables);
    if (missing.length) {
      return {
        status: 'FAILED',
        detail: `WhatsApp template is missing variable(s): ${missing.join(', ')}`,
      };
    }
    if (dryRun) {
      return {
        status: 'SUCCEEDED',
        detail: `[dry run] WhatsApp template "${template.name}" (${template.language}) would be sent to ${recipientType.toLowerCase()}`,
      };
    }

    const claim = await this.whatsappExecution.claimBySourceRef(
      tenantId,
      WHATSAPP_CHANNEL,
      idempotencyKey,
      WHATSAPP_DELIVERY_STATUS.QUEUED,
    );
    // A row still QUEUED (a crash before the send, or a definite transient
    // refusal that re-queued it) is handed to the seam again: its own atomic
    // claim decides whether this attempt may send. Anything else is final.
    if (
      !claim.claimed &&
      claim.log.status !== WHATSAPP_DELIVERY_STATUS.QUEUED
    ) {
      return this.priorOutcome(claim.log.status, idempotencyKey);
    }

    let res: Awaited<
      ReturnType<WhatsappExecutionService['sendTemplateMessage']>
    >;
    try {
      res = await this.whatsappExecution.sendTemplateMessage(
        tenantId,
        templateId,
        {
          // By customer, so the seam applies the patient's own consent and
          // phone; a staff member is addressed by number.
          customerId: route.customerId,
          toWaId: route.customerId ? undefined : route.phone,
          branchId: route.branchId,
          variables,
        },
        { logId: claim.log.id },
      );
    } catch (err) {
      const detail =
        (err as Error)?.message ?? 'WhatsApp template send was refused';
      await this.whatsappExecution.failUnsentClaim(
        tenantId,
        claim.log.id,
        detail,
      );
      return { status: 'FAILED', detail };
    }

    // One reading of the seam's result for every outbound caller (6.4).
    const outcome = interpretTemplateSend(res);
    switch (outcome.kind) {
      case 'DUPLICATE':
        return {
          status: 'SUCCEEDED',
          detail: `whatsapp template already in flight for this action (dedup via ${idempotencyKey})`,
        };
      case 'SENT':
        return {
          status: 'SUCCEEDED',
          detail: `whatsapp template "${template.name}" sent to ${recipientType.toLowerCase()} (${outcome.providerMessageId})`,
        };
      case 'UNCERTAIN':
        return {
          status: 'FAILED',
          detail: `whatsapp outcome unknown (may have been delivered) - not re-sent: ${outcome.error ?? 'no response'}`,
        };
      case 'FAILED':
        return {
          status: 'FAILED',
          detail: outcome.error ?? 'whatsapp template send failed',
        };
    }
  }

  /** The free-text path: a session message, only inside the 24-hour window. */
  private async whatsappText_(
    route: WhatsappRoute,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<ActionOutcome> {
    const { tenantId, recipientType, idempotencyKey, dryRun } = route;
    let text = this.str(cfg.text);
    if (!text) {
      return {
        status: 'FAILED',
        detail: 'WHATSAPP action requires `text` or an approved `templateId`',
      };
    }
    if (hasWorkflowPlaceholder(text)) {
      text = renderWorkflowMessage(
        text,
        await this.recipients.placeholderValues(tenantId, context),
      );
    }

    // The action can only send from this tenant's own connected number — there
    // is no shared platform number to fall back to.
    let account;
    try {
      account = await this.whatsappRouter.resolveForSend(tenantId, {
        branchId: route.branchId,
      });
    } catch (err) {
      return {
        status: 'FAILED',
        detail: (err as Error)?.message ?? 'no usable WhatsApp account',
      };
    }

    // Meta delivers free text only within 24 h of the patient's last message to
    // THIS number. Outside it the clinic must use an approved template.
    const windowOpen = await this.serviceWindow.isOpen(
      tenantId,
      account.id,
      route.customerId,
    );
    if (!windowOpen) {
      return {
        status: 'SKIPPED',
        detail:
          `${dryRun ? '[dry run] ' : ''}WhatsApp text not sent: the ${recipientType.toLowerCase()} has not messaged this number in the last ${WHATSAPP_SERVICE_WINDOW_HOURS} hours, ` +
          'and WhatsApp only delivers free text inside that window. Use an approved template for this action.',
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
      return this.priorOutcome(claim.log?.status, idempotencyKey);
    }

    const res = await this.whatsappMessaging.sendSession({
      tenantId,
      accountId: account.id,
      phoneNumberId: account.phoneNumberId,
      mode: account.mode,
      to: route.phone,
      text,
    });
    // provider_ref is written REGARDLESS of outcome — narrows (does not
    // eliminate; see WhatsappExecutionService.sendTemplateMessage's
    // RECONCILIATION docstring) the gap between the provider accepting the
    // message and us durably recording that fact.
    await this.whatsappExecution.finalizeBySourceRef(
      claim.log.id,
      res.success
        ? WHATSAPP_DELIVERY_STATUS.SENT
        : res.ambiguous === true
          ? WHATSAPP_DELIVERY_STATUS.UNCERTAIN
          : WHATSAPP_DELIVERY_STATUS.FAILED,
      {
        providerRef: res.providerMessageId,
        error: res.success ? undefined : res.error,
        sentAt: res.success ? new Date() : undefined,
      },
    );
    return res.success
      ? {
          status: 'SUCCEEDED',
          detail: `whatsapp sent to ${recipientType.toLowerCase()} (${res.providerMessageId ?? 'ok'})`,
        }
      : {
          status: 'FAILED',
          detail:
            res.ambiguous === true
              ? `whatsapp outcome unknown (may have been delivered) - not re-sent: ${res.error ?? 'no response'}`
              : (res.error ?? 'whatsapp send failed'),
        };
  }

  /**
   * IDM-14: what an earlier attempt of THIS action really ended as. It is never
   * re-sent, but a failed / unknown attempt must not read as "sent".
   */
  private priorOutcome(
    prior: string | undefined,
    idempotencyKey: string,
  ): ActionOutcome {
    if (prior === WHATSAPP_DELIVERY_STATUS.UNCERTAIN) {
      return {
        status: 'FAILED',
        detail: `whatsapp outcome unknown for this action - not re-sent (dedup via ${idempotencyKey})`,
      };
    }
    if (prior === WHATSAPP_DELIVERY_STATUS.FAILED) {
      return {
        status: 'FAILED',
        detail: `whatsapp failed on the first attempt of this action - not re-sent (dedup via ${idempotencyKey})`,
      };
    }
    return {
      status: 'SUCCEEDED',
      detail: `whatsapp already sent for this action (dedup via ${idempotencyKey})`,
    };
  }

  /**
   * The action's template variables. A value may use the workflow placeholders
   * ({{customer_name}}, ...): they are filled from the run's patient and clinic,
   * the same values free-text messages use, and only looked up when present.
   */
  private async templateVariables(
    tenantId: string,
    cfg: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<Record<string, string>> {
    const raw = Object.entries(this.obj(cfg.variables) ?? {}).map(
      ([k, v]) => [k, v == null ? '' : String(v)] as const,
    );
    if (!raw.some(([, v]) => hasWorkflowPlaceholder(v))) {
      return Object.fromEntries(raw);
    }
    const values = await this.recipients.placeholderValues(tenantId, context);
    return Object.fromEntries(
      raw.map(([k, v]) => [
        k,
        hasWorkflowPlaceholder(v) ? renderWorkflowMessage(v, values) : v,
      ]),
    );
  }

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
