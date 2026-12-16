import { clinicTimezoneOrDefault } from '../tenant/tenant-locale.defaults';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';

import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { Customer } from '../../entities/CRM/Customer';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { AppError } from '../../common/errors';
import { scrubFailureReason } from '../../common/utils/log-scrubber.util';
import { USAGE_METRIC } from '../entitlements/usage-metric';

import { NotificationLogService } from './notification-log.service';
import {
  CLAIMABLE_STATUSES,
  DELIVERY_STATUS,
  NOTIFICATION_CHANNEL,
  NOTIFICATION_STATUS,
  PROCESSING_STALE_MS,
  RECIPIENT_TYPE,
  REVIEW_REQUEST_TEMPLATE_TYPE,
} from './notification.constants';
import { TransientNotificationError } from './notification-dispatch.errors';
import { QueueService } from '../../queue/queue.service';
import { TenantRateLimiterService } from '../../queue/tenant-rate-limiter.service';
import { WhatsappExecutionService } from '../whatsapp/whatsapp-execution.service';
import { SendTemplateMessageDto } from '../whatsapp/dto/send-template-message.dto';
import { NotificationChannelFactory } from './channels/notification-channel.factory';
import { WhatsappTemplateService } from '../whatsapp/whatsapp-template.service';
import { NotificationVariableResolver } from './notification-variable-resolver.service';
import { interpretTemplateSend } from '../whatsapp/whatsapp-send-outcome';
import { SEND_REFUSAL_REASON } from '../whatsapp/whatsapp.constants';
import {
  parseRuleSourceRef,
  staleReason,
} from './rule-library/rule-source-ref';
import { leadMinutesFromReminderSourceRef } from './reminder-source-ref';
import { reminderSendTime } from './reminder-send-time';
import { resolveZone } from '../scheduling/timezone.util';
import { PatientPreferenceGate } from './patient-preference-gate.service';
import { RULE_KEY } from './rule-library/rule-library.catalog';
import { AppointmentStatus } from '../../entities/enums';
import { AppError as AppErr, ErrorCode } from '../../common/errors';
import { RecordLogInput } from './notification-log.service';
import {
  describeLinks,
  LINK_VARIABLE,
  LinkVariable,
  linksInText,
  linksInWhatsappTemplate,
  triggerOfRow,
} from './notification-link-policy';
import {
  LinkRefusal,
  PatientActionLinkVariablesService,
} from './patient-action-link-variables.service';

export type DispatchOutcome =
  | { status: 'sent'; providerRef: string }
  | { status: 'failed_permanent'; reason: string }
  | { status: 'rate_limited'; retryAfterMs: number }
  /** Fired before `scheduled_at` (a stale delayed job, a moved reminder): re-delay. */
  | { status: 'not_due'; retryAfterMs: number }
  /** The provider may have accepted it but never said so: parked, never resent. */
  | { status: 'uncertain'; reason: string }
  | { status: 'noop'; reason: string };

/** A message needs a link that cannot be issued (see `linkUnavailable`). */
class LinkRefused extends Error {
  constructor(
    readonly refusal: LinkRefusal,
    readonly needed: Set<LinkVariable>,
  ) {
    super(`link refused: ${refusal}`);
  }
}

/** Clock skew tolerated between the scheduler and a worker (and BullMQ timers). */
const DUE_SKEW_MS = 30_000;
/** A Settings reminder further than this from `start_at - lead` was not re-anchored. */
const REMINDER_DRIFT_MS = 60_000;

/** `review-request:{appointmentId}:{minutes}` → minutes; null for any other ref. */
function reviewDelayFromSourceRef(sourceRef?: string | null): number | null {
  if (!sourceRef?.startsWith('review-request:')) return null;
  const value = Number(sourceRef.split(':').pop());
  return Number.isFinite(value) ? value : null;
}

const NOTIF_RATE_PER_MIN = Number(process.env.NOTIF_RATE_PER_MIN ?? '120');
const LOG_RETENTION_DAYS = Number(process.env.NOTIF_LOG_RETENTION_DAYS ?? '90');

/**
 * Per-notification send seam.
 *
 *   1. CLAIM         — atomic `SCHEDULED/PENDING → PROCESSING` (tenant-scoped).
 *   2. RATE LIMIT    — per-tenant token bucket (RATE → defer, no attempt burned).
 *   3. SEND-PHASE    — atomic `send_attempted false→true` guard. If already true
 *                      (a prior attempt reached send), DO NOT re-send → prevents
 *                      the crash-after-accept duplicate (at-most-once).
 *   4. DELEGATE      — WhatsappExecutionService.sendTemplateMessage: per-tenant
 *                      account (resolver) + APPROVED template + recipient + quota.
 *   5. CLASSIFY      — SENT → store provider_ref; thrown (validation/quota/account)
 *                      → PERMANENT; returned-FAILED (provider send) → TRANSIENT
 *                      (re-SCHEDULE + throw → BullMQ retry; exhausted → DLQ).
 *
 * Idempotency floors: deterministic jobId, the CLAIM, the `send_attempted` guard,
 * and the UNIQUE `provider_ref`.
 */
@Injectable()
export class NotificationDispatchService {
  private readonly logger = new Logger('NotificationDispatchService');

  constructor(
    @InjectRepository(ScheduledNotification)
    private readonly scheduled: Repository<ScheduledNotification>,
    @InjectRepository(Customer)
    private readonly customers: Repository<Customer>,
    private readonly logs: NotificationLogService,
    private readonly queue: QueueService,
    private readonly rateLimiter: TenantRateLimiterService,
    private readonly whatsapp: WhatsappExecutionService,
    private readonly config: ConfigService,
    private readonly channelFactory: NotificationChannelFactory,
    // Optional + last: a dispatcher built without them (older direct
    // constructions) simply skips template-variable binding.
    @Optional()
    private readonly whatsappTemplates?: WhatsappTemplateService,
    @Optional()
    private readonly variableResolver?: NotificationVariableResolver,
    // Optional: issues cancel / reschedule links at send time. Without it a
    // template that needs a link is refused (LINK_UNAVAILABLE), never sent bare.
    @Optional()
    private readonly linkIssuer?: PatientActionLinkVariablesService,
    // Optional: spec 022 (T054) — the ZiyaraBooking patient's own reminder switch.
    @Optional()
    private readonly patientPrefs?: PatientPreferenceGate,
    // Optional: the clinic timezone for a Settings reminder's quiet hours
    // (gap 10). Without it the platform zone (Asia/Riyadh) is assumed.
    @Optional()
    @InjectRepository(Tenant)
    private readonly tenants?: Repository<Tenant>,
    // Optional: the clinic's own language (`tenant_settings.default_language`)
    // picks the WhatsApp template variant for a patient with no saved language
    // (gap 12). Without it the platform DEFAULT_LOCALE is used, as before.
    @Optional()
    @InjectRepository(TenantSetting)
    private readonly tenantSettings?: Repository<TenantSetting>,
  ) {}

  async processScheduled(
    tenantId: string,
    id: string,
  ): Promise<DispatchOutcome> {
    // 1. CLAIM
    const claim = await this.scheduled
      .createQueryBuilder()
      .update(ScheduledNotification)
      .set({
        status: NOTIFICATION_STATUS.PROCESSING,
        attempts: () => 'attempts + 1',
        processing_at: () => 'now()',
      })
      .where('id = :id', { id })
      .andWhere('"tenantId" = :tenantId', { tenantId })
      .andWhere('status IN (:...claimable)', { claimable: CLAIMABLE_STATUSES })
      // Only a DUE row is claimable. A job can fire early — a delayed job that
      // could not be removed when the row was moved later (Redis hiccup, job
      // locked) still fires at the OLD time — and must not send ahead of time.
      .andWhere('scheduled_at <= :dueBy', {
        dueBy: new Date(Date.now() + DUE_SKEW_MS),
      })
      .execute();
    if ((claim.affected ?? 0) === 0) {
      const early = await this.notYetDue(tenantId, id);
      if (early) return early;
      return { status: 'noop', reason: 'already-claimed-or-terminal' };
    }

    const notification = await this.scheduled.findOne({
      where: { id, tenant: { id: tenantId } },
      // The rule tells which trigger produced the row: it decides whether the
      // message may carry a cancel / reschedule link.
      relations: { template: true, appointment: true, notification_rule: true },
    });
    if (!notification) return { status: 'noop', reason: 'vanished' };

    // A rule-scheduled row is re-checked against the appointment it was created
    // for: cancelled, completed early, marked no-show or moved since scheduling
    // means this message no longer applies. Skipped (CANCELLED), never sent.
    const ruleRef = parseRuleSourceRef(notification.source_ref);
    if (ruleRef) {
      const apptNow = notification.appointment ?? null;
      if (staleReason(ruleRef, apptNow)) {
        await this.scheduled.update(
          { id },
          {
            status: NOTIFICATION_STATUS.CANCELLED,
            processing_at: null,
            skip_reason: 'APPOINTMENT_CHANGED',
          },
        );
        return { status: 'noop', reason: 'appointment-changed' };
      }
    }

    // Settings -> Reminders rows are re-checked too: the cancel / re-anchor runs
    // in an in-process event listener, which a crash or an error can skip.
    const reminderCheck = await this.checkReminder(notification, tenantId);
    if (reminderCheck) return reminderCheck;

    // Settings audit 2026-12-11 (T-06): a Settings reminder or review request
    // obeys the clinic's CURRENT switch, not the one at scheduling time —
    // switching it (or that one lead time) off stops rows already queued.
    const settingCheck = await this.checkClinicSettingStillOn(
      notification,
      tenantId,
    );
    if (settingCheck) return settingCheck;

    // A deactivated message template is the clinic saying "stop sending this";
    // rows scheduled before it was switched off obey it too.
    if (notification.template && notification.template.is_active === false) {
      await this.scheduled.update(
        { id },
        {
          status: NOTIFICATION_STATUS.CANCELLED,
          processing_at: null,
          skip_reason: 'TEMPLATE_INACTIVE',
        },
      );
      return { status: 'noop', reason: 'template-inactive' };
    }

    const channel =
      notification.template?.channel ?? NOTIFICATION_CHANNEL.IN_APP;
    // Existence check — replaces the old hardcoded `channel !== WHATSAPP`.
    // Anything the factory has no registered provider for (IN_APP, PUSH) is
    // still an immediate permanent failure; WHATSAPP and EMAIL both resolve.
    try {
      this.channelFactory.resolve(channel);
    } catch {
      return this.permanent(
        tenantId,
        notification,
        channel,
        `no provider for channel "${channel}"`,
        {
          skipReason: 'NO_PROVIDER',
        },
      );
    }
    if (
      notification.recipient_type !== RECIPIENT_TYPE.CUSTOMER ||
      !notification.recipient_id
    ) {
      return this.permanent(
        tenantId,
        notification,
        channel,
        'notifications require a CUSTOMER recipient',
        {
          skipReason: 'INVALID_RECIPIENT',
        },
      );
    }

    // Review requests specifically must not go out for an appointment that is
    // no longer eligible by the time the delayed job fires (e.g. a correction
    // tool re-opens a COMPLETED appointment, or it was soft-deleted after
    // scheduling). Scoped to this one template type deliberately — other
    // notification kinds have no such requirement.
    if (notification.template?.type === REVIEW_REQUEST_TEMPLATE_TYPE) {
      const appt = notification.appointment;
      if (!appt || appt.status !== AppointmentStatus.COMPLETED) {
        return this.permanent(
          tenantId,
          notification,
          channel,
          'appointment no longer eligible for a review request',
          { skipReason: 'APPOINTMENT_CHANGED' },
        );
      }
    }

    const customer = await this.customers.findOne({
      where: { id: notification.recipient_id, tenant: { id: tenantId } },
    });
    if (!customer) {
      return this.permanent(
        tenantId,
        notification,
        channel,
        'recipient customer not found',
        {
          skipReason: 'RECIPIENT_NOT_FOUND',
        },
      );
    }

    // 2. CONSENT GATE — before channel selection (FR-G011), so a fallback can
    // never route around an opt-out. `WhatsappExecutionService` also checks
    // this for its own path (defense in depth); the EMAIL path has no
    // equivalent guard of its own, so this is now the ONLY gate for email.
    if (customer.opted_out_at) {
      return this.permanent(
        tenantId,
        notification,
        channel,
        'recipient has opted out',
        {
          skipReason: 'OPTED_OUT',
        },
      );
    }

    // Spec 022 (T054): a patient who turned appointment reminders off in their ZiyaraBooking
    // account does not get them from any clinic that holds a record linked to that account.
    if (
      this.patientPrefs &&
      this.isAppointmentReminder(notification) &&
      (await this.patientPrefs.declinesReminders(tenantId, customer.id))
    ) {
      return this.permanent(
        tenantId,
        notification,
        channel,
        'patient turned appointment reminders off',
        { skipReason: 'PATIENT_PREF' },
      );
    }

    // Spec 022 (T073): a service recall needs the patient's recall consent, re-read now because
    // the switch may have changed since the sweep scheduled it. An account that declined wins;
    // with no account preference the clinic's recorded consent (marketing opt-in) is what counts.
    if (
      this.patientPrefs &&
      notification.notification_rule?.rule_key === RULE_KEY.SERVICE_RECALL
    ) {
      const stance = await this.patientPrefs.recallConsent(
        tenantId,
        customer.id,
      );
      if (
        stance === 'DECLINED' ||
        (stance === 'NONE' && !customer.marketing_opt_in)
      ) {
        return this.permanent(
          tenantId,
          notification,
          channel,
          'no consent for service recalls',
          { skipReason: stance === 'DECLINED' ? 'PATIENT_PREF' : 'NO_CONSENT' },
        );
      }
    }

    // 3. CHANNEL SELECTION — WhatsApp-first, email fallback (FR-G010).
    let resolvedChannel = channel;
    let providerTemplateId: string | undefined;
    if (channel === NOTIFICATION_CHANNEL.WHATSAPP) {
      providerTemplateId = await this.resolveProviderTemplateId(
        tenantId,
        notification,
        customer,
      );
      if (!providerTemplateId || !this.hasReachableWhatsappIdentity(customer)) {
        resolvedChannel = NOTIFICATION_CHANNEL.EMAIL;
      }
    }
    const fellBackToEmail =
      channel === NOTIFICATION_CHANNEL.WHATSAPP &&
      resolvedChannel === NOTIFICATION_CHANNEL.EMAIL;
    if (
      resolvedChannel === NOTIFICATION_CHANNEL.EMAIL &&
      (!customer.email ||
        (fellBackToEmail && !this.hasEmailContent(notification)))
    ) {
      return this.permanent(
        tenantId,
        notification,
        channel,
        'no channel could reach this recipient (no WhatsApp identity/template and no email)',
        { skipReason: 'UNREACHABLE' },
      );
    }

    // 4. RATE LIMIT (per tenant).
    const decision = await this.rateLimiter.consume(tenantId, 'notifications', {
      ratePerMinute: NOTIF_RATE_PER_MIN,
    });
    if (!decision.allowed) {
      await this.scheduled.update(
        { id },
        { status: NOTIFICATION_STATUS.SCHEDULED, processing_at: null },
      );
      const retryAfterMs =
        decision.reason === 'RATE' ? decision.retryAfterMs : 60_000;
      return { status: 'rate_limited', retryAfterMs };
    }

    // 5. SEND-PHASE guard (at-most-once). Spans the WhatsApp attempt AND any
    // same-invocation email fallback below — both are still exactly one
    // guarded attempt, so a retry after either channel is contacted is
    // correctly treated as a possible duplicate.
    const enter = await this.scheduled.update(
      { id, send_attempted: false },
      { send_attempted: true },
    );
    if ((enter.affected ?? 0) === 0) {
      // A prior attempt already entered the send phase → may have sent. Do NOT
      // re-send; settle terminal and let the delivery webhook reflect reality.
      await this.scheduled.update(
        { id },
        {
          status: NOTIFICATION_STATUS.FAILED,
          processing_at: null,
          failure_reason: 'duplicate-send-prevented',
        },
      );
      return { status: 'noop', reason: 'duplicate-send-prevented' };
    }

    // 6. DELEGATE + 7. CLASSIFY.
    if (resolvedChannel === NOTIFICATION_CHANNEL.WHATSAPP) {
      return this.sendViaWhatsapp(
        tenantId,
        id,
        notification,
        customer,
        channel,
        providerTemplateId!,
      );
    }
    return this.sendViaEmail(tenantId, id, notification, customer, channel);
  }

  /**
   * WhatsApp send, delegating to `WhatsappExecutionService` so its atomic
   * quota reservation and its own opt-out check stay on the single send seam
   * (research.md R3's second trap). A PERMANENT failure here (not a
   * transient one) falls back to email — WITHIN this same guarded attempt —
   * rather than terminal-failing outright, when the recipient has an email.
   */
  private async sendViaWhatsapp(
    tenantId: string,
    id: string,
    notification: ScheduledNotification,
    customer: Customer,
    originalChannel: string,
    providerTemplateId: string,
  ): Promise<DispatchOutcome> {
    let res;
    try {
      // Placeholder values come from the template's own binding, resolved
      // against trusted rows — see NotificationVariableResolver. An approved
      // template with `{{1}}`/`{{2}}` and no value for one of them is refused
      // HERE, with the placeholder named, instead of reaching Meta.
      let variables = this.suppliedVariables(notification);
      if (this.whatsappTemplates && this.variableResolver) {
        const waTemplate = await this.whatsappTemplates.findOne(
          tenantId,
          providerTemplateId,
        );
        const links = await this.issueLinks(
          tenantId,
          notification,
          customer,
          linksInWhatsappTemplate(waTemplate),
        );
        // Thrown, not returned: handled first in the catch below, so it is
        // never mistaken for a provider error (and never routed to email).
        if (!links.ok) throw new LinkRefused(links.refusal, links.needed);
        variables = { ...variables, ...links.variables };
        const resolved = await this.variableResolver.resolve(
          tenantId,
          waTemplate,
          {
            customer,
            appointmentId: notification.appointment?.id,
            supplied: variables,
          },
        );
        if (resolved.unresolved.length > 0) {
          const names = resolved.unresolved
            .map(
              (u) => `{{${u.placeholder}}}${u.source ? ` (${u.source})` : ''}`,
            )
            .join(', ');
          throw new AppErr(ErrorCode.UNPROCESSABLE_ENTITY, {
            message: `Template variable(s) could not be resolved: ${names}`,
          });
        }
        variables = resolved.variables;
      }
      const sendDto: SendTemplateMessageDto = {
        customerId: notification.recipient_id,
        variables,
      };
      res = await this.whatsapp.sendTemplateMessage(
        tenantId,
        providerTemplateId,
        sendDto,
      );
    } catch (err) {
      if (err instanceof LinkRefused)
        return this.linkUnavailable(
          tenantId,
          notification,
          originalChannel,
          err.refusal,
          err.needed,
        );
      // Scrubbed once, here: `reason` is stored on the notification, written to the
      // delivery log and returned in the outcome (residency plan P7).
      const reason = scrubFailureReason(
        err instanceof AppError
          ? err.message
          : ((err as Error)?.message ?? 'send failed'),
      );
      // T053 (S3, FR-M009) — a quota-exhausted send is PERMANENT but must
      // NEVER fall back to email: doing so would let a clinic evade its
      // WhatsApp plan limit for free by having every over-quota message
      // silently re-routed to an unmetered channel. Recorded with its own
      // skip_reason rather than falling through to the generic
      // attemptedChannel path below (T053's own requirement — "record
      // QUOTA_EXHAUSTED").
      if (
        err instanceof AppError &&
        err.publicContext?.metric === USAGE_METRIC.WHATSAPP_MESSAGES
      ) {
        return this.permanent(tenantId, notification, originalChannel, reason, {
          skipReason: 'QUOTA_EXHAUSTED',
        });
      }
      // The send seam refused because this person must not be messaged (opted
      // out, no marketing consent) or the content is not allowed to leave. That
      // is a decision about the PATIENT or the CONTENT, not about the channel:
      // routing the same message to email would route around it.
      const refusal =
        err instanceof AppError
          ? (err.publicContext?.reason as string | undefined)
          : undefined;
      if (
        refusal === SEND_REFUSAL_REASON.OPTED_OUT ||
        refusal === SEND_REFUSAL_REASON.NO_MARKETING_CONSENT ||
        refusal === SEND_REFUSAL_REASON.CONTENT_POLICY
      ) {
        return this.permanent(tenantId, notification, originalChannel, reason, {
          skipReason: refusal,
        });
      }
      // Every other validation/account error is PERMANENT (no retry). Email is a
      // fallback only when there is an email to send: a template written for
      // WhatsApp alone has no email body, and an empty email helps nobody.
      if (customer.email && this.hasEmailContent(notification)) {
        return this.sendViaEmail(
          tenantId,
          id,
          notification,
          customer,
          originalChannel,
        );
      }
      return this.permanent(tenantId, notification, originalChannel, reason, {
        attemptedChannel: NOTIFICATION_CHANNEL.WHATSAPP,
      });
    }

    // The send seam already wrote this attempt's log row (recipient, provider
    // id, Meta's error): the dispatcher completes THAT row instead of adding a
    // second one for the same attempt (MSG-11).
    // One reading of the seam's result for every outbound caller (6.4).
    const outcome = interpretTemplateSend(res);
    const seamLogId = outcome.logId;

    if (outcome.kind === 'SENT') {
      return this.markSent(
        tenantId,
        notification,
        NOTIFICATION_CHANNEL.WHATSAPP,
        outcome.providerMessageId,
        seamLogId,
      );
    }

    // Timed out / reset AFTER the request may have reached Meta. Meta has no
    // idempotency key for messages, so an automatic retry (or an email "fallback")
    // could give the patient the same message twice. Parked as SEND_UNCERTAIN:
    // `send_attempted` stays true, nothing re-queues it, and staff can retry it
    // deliberately (audited) after checking.
    if (outcome.kind === 'UNCERTAIN') {
      const reason = scrubFailureReason(
        `META_OUTCOME_UNKNOWN: ${outcome.error ?? 'no response from WhatsApp'}`,
      );
      await this.scheduled.update(
        { id },
        {
          status: NOTIFICATION_STATUS.SEND_UNCERTAIN,
          processing_at: null,
          failure_reason: reason,
          channel: NOTIFICATION_CHANNEL.WHATSAPP,
        },
      );
      await this.recordAttempt(
        tenantId,
        notification,
        {
          channel: originalChannel,
          status: NOTIFICATION_STATUS.SEND_UNCERTAIN,
          errorMessage: reason,
        },
        seamLogId,
        { overrideStatus: true },
      );
      return { status: 'uncertain', reason };
    }

    // Returned FAILED = the provider refused or errored. Whether another attempt
    // can help depends on Meta's code: an invalid number or a paused template
    // fails identically every time (PERMANENT: stop, optionally email), while
    // throttling or a passing fault is worth a backoff retry.
    // No Meta code = transient here (bounded by the queue's attempts, then
    // the dead-letter queue) — this caller's own default.
    if (outcome.kind === 'FAILED' && outcome.retry === 'permanent') {
      const metaCode = outcome.metaCode;
      const permanentReason = scrubFailureReason(
        `META_PERMANENT${metaCode !== undefined ? ` ${metaCode}` : ''}: ${outcome.error ?? 'whatsapp provider refused the message'}`,
      );
      if (customer.email && this.hasEmailContent(notification)) {
        // The WhatsApp attempt keeps its own row (with Meta's reason); the
        // email attempt that follows gets its own.
        await this.recordAttempt(
          tenantId,
          notification,
          {
            channel: NOTIFICATION_CHANNEL.WHATSAPP,
            status: NOTIFICATION_STATUS.FAILED,
            errorMessage: permanentReason,
          },
          seamLogId,
          { overrideStatus: true },
        );
        return this.sendViaEmail(
          tenantId,
          id,
          notification,
          customer,
          originalChannel,
        );
      }
      return this.permanent(
        tenantId,
        notification,
        originalChannel,
        permanentReason,
        {
          attemptedChannel: NOTIFICATION_CHANNEL.WHATSAPP,
          seamLogId,
        },
      );
    }
    const reason = 'whatsapp provider send failed';
    await this.scheduled.update(
      { id },
      {
        status: NOTIFICATION_STATUS.SCHEDULED,
        processing_at: null,
        send_attempted: false,
        failure_reason: reason,
      },
    );
    // The seam's row already says FAILED with the provider's own error text,
    // which is more useful than this generic reason: it is kept as written.
    await this.recordAttempt(
      tenantId,
      notification,
      {
        channel: originalChannel,
        status: NOTIFICATION_STATUS.FAILED,
        errorMessage: reason,
      },
      seamLogId,
    );
    throw new TransientNotificationError(reason);
  }

  /** EMAIL send via the channel factory — used both as the direct EMAIL
   * channel and as the WhatsApp fallback path. */
  private async sendViaEmail(
    tenantId: string,
    id: string,
    notification: ScheduledNotification,
    customer: Customer,
    originalChannel: string,
  ): Promise<DispatchOutcome> {
    const provider = this.channelFactory.resolve(NOTIFICATION_CHANNEL.EMAIL);
    const locale =
      customer.preferred_locale ?? this.config.get<string>('DEFAULT_LOCALE');
    const content = {
      ar: notification.template?.content_ar,
      en: notification.template?.content_en,
    };
    // Placeholders (`{{patient_name}}`, `{cancelUrl}`, …) are filled from the
    // same trusted rows the WhatsApp path uses. They used to go out verbatim —
    // the patient read "{{customerName}}" and never got the cancel link. A
    // placeholder that cannot be filled blocks the email: a blank is never sent.
    if (this.variableResolver) {
      // Links are issued for the body the provider will actually send.
      const chosenRaw =
        (locale === 'en' ? content.en : content.ar) ?? content.en ?? content.ar;
      const links = await this.issueLinks(
        tenantId,
        notification,
        customer,
        linksInText(chosenRaw),
      );
      if (!links.ok)
        return this.linkUnavailable(
          tenantId,
          notification,
          originalChannel,
          links.refusal,
          links.needed,
        );
      const supplied = {
        ...this.suppliedVariables(notification),
        ...links.variables,
      };
      const render = (text: string | undefined, lang: string) =>
        text
          ? this.variableResolver!.renderText(tenantId, text, {
              customer,
              appointmentId: notification.appointment?.id,
              supplied,
              language: lang,
            })
          : Promise.resolve(undefined);
      const [ar, en] = await Promise.all([
        render(content.ar, 'ar'),
        render(content.en, 'en'),
      ]);
      // The same body the email provider will pick (see EmailChannelProvider).
      const chosen = (locale === 'en' ? en : ar) ?? en ?? ar;
      if (chosen && chosen.unresolved.length > 0) {
        return this.permanent(
          tenantId,
          notification,
          originalChannel,
          `Email placeholder(s) could not be filled: ${chosen.unresolved
            .map((n) => `{{${n}}}`)
            .join(', ')}`,
          { skipReason: 'UNRESOLVED_VARIABLE' },
        );
      }
      content.ar = ar?.text;
      content.en = en?.text;
    }
    const result = await provider.send({
      tenantId,
      channel: NOTIFICATION_CHANNEL.EMAIL,
      recipientType: notification.recipient_type,
      recipientId: notification.recipient_id,
      recipientEmail: customer.email ?? undefined,
      templateId: notification.template?.id,
      appointmentId: notification.appointment?.id,
      contentAr: content.ar,
      contentEn: content.en,
      locale,
    });

    if (result.success && result.providerRef) {
      return this.markSent(
        tenantId,
        notification,
        NOTIFICATION_CHANNEL.EMAIL,
        result.providerRef,
      );
    }

    if (result.transient) {
      // Also becomes the TransientNotificationError message, i.e. the queue's failedReason.
      const reason = scrubFailureReason(
        result.error ?? 'email provider send failed',
      );
      await this.scheduled.update(
        { id },
        {
          status: NOTIFICATION_STATUS.SCHEDULED,
          processing_at: null,
          send_attempted: false,
          failure_reason: reason,
        },
      );
      await this.recordAttempt(tenantId, notification, {
        channel: NOTIFICATION_CHANNEL.EMAIL,
        status: NOTIFICATION_STATUS.FAILED,
        errorMessage: reason,
      });
      throw new TransientNotificationError(reason);
    }

    return this.permanent(
      tenantId,
      notification,
      originalChannel,
      result.error ?? 'email provider send failed',
      { attemptedChannel: NOTIFICATION_CHANNEL.EMAIL },
    );
  }

  /** The notification template carries a real email body (either language). */
  private hasEmailContent(notification: ScheduledNotification): boolean {
    const t = notification.template;
    return !!(t?.content_ar?.trim() || t?.content_en?.trim());
  }

  /** Loose validity check mirroring `MetaWhatsAppCloudProvider.normalizeMsisdn`'s
   *  own threshold — the dispatcher decides WHETHER to attempt WhatsApp at
   *  all before calling the send seam, so it needs the same notion of
   *  "reachable" without duplicating the provider's normalization logic. */
  private hasReachableWhatsappIdentity(customer: Customer): boolean {
    return (customer.phone ?? '').replace(/[^\d]/g, '').length >= 8;
  }

  /** DLQ reconcile: terminal FAILED so the sweep stops re-queuing it. */
  async markDeadLettered(
    tenantId: string,
    id: string,
    rawReason: string,
  ): Promise<void> {
    const reason = scrubFailureReason(rawReason);
    const res = await this.scheduled
      .createQueryBuilder()
      .update(ScheduledNotification)
      .set({
        status: NOTIFICATION_STATUS.FAILED,
        processing_at: null,
        failure_reason: reason,
      })
      .where('id = :id', { id })
      .andWhere('"tenantId" = :tenantId', { tenantId })
      .andWhere('status IN (:...notTerminal)', {
        notTerminal: [
          NOTIFICATION_STATUS.PROCESSING,
          NOTIFICATION_STATUS.SCHEDULED,
        ],
      })
      .execute();
    if ((res.affected ?? 0) > 0) {
      await this.logs.record(tenantId, {
        status: NOTIFICATION_STATUS.FAILED,
        errorMessage: `dead-lettered: ${reason}`,
        scheduledNotificationId: id,
      });
    }
  }

  /**
   * Maintenance sweep: reclaim stale PROCESSING, re-enqueue due rows, purge
   * old logs.
   *
   * FND-013/AD-03: stale-PROCESSING rows split into two disjoint groups by
   * `send_attempted`. A row that never reached the send-phase guard
   * (`send_attempted=false`) is safe to resume automatically — it's exactly
   * as if it had never been claimed. A row that DID reach the guard
   * (`send_attempted=true`) may have already sent; resetting it to SCHEDULED
   * would let the worker re-claim it, hit the guard, and cycle forever as
   * `duplicate-send-prevented` with no operator-visible way out — the
   * defect this fix closes. Such rows are routed to SEND_UNCERTAIN instead,
   * a distinct terminal state an operator can inspect and, if the provider
   * console confirms no send occurred, force via the audited retry() override.
   */
  async reapAndRequeue(batch = 1000): Promise<{
    reclaimed: number;
    strandedForReview: number;
    requeued: number;
    purgedLogs: number;
  }> {
    const staleBefore = new Date(Date.now() - PROCESSING_STALE_MS);
    const reclaim = await this.scheduled
      .createQueryBuilder()
      .update(ScheduledNotification)
      .set({ status: NOTIFICATION_STATUS.SCHEDULED, processing_at: null })
      .where('status = :proc', { proc: NOTIFICATION_STATUS.PROCESSING })
      .andWhere('processing_at < :staleBefore', { staleBefore })
      .andWhere('send_attempted = :attempted', { attempted: false })
      .execute();

    const strand = await this.scheduled
      .createQueryBuilder()
      .update(ScheduledNotification)
      .set({
        status: NOTIFICATION_STATUS.SEND_UNCERTAIN,
        processing_at: null,
        failure_reason:
          'stale-processing-after-send-attempt: verify with the provider before retrying',
      })
      .where('status = :proc', { proc: NOTIFICATION_STATUS.PROCESSING })
      .andWhere('processing_at < :staleBefore', { staleBefore })
      .andWhere('send_attempted = :attempted', { attempted: true })
      .execute();

    const due = await this.scheduled
      .createQueryBuilder('n')
      .select('n.id', 'id')
      .addSelect('n."tenantId"', 'tenantId')
      .where('n.status = :sched', { sched: NOTIFICATION_STATUS.SCHEDULED })
      .andWhere('n.scheduled_at <= now()')
      .orderBy('n.scheduled_at', 'ASC')
      .limit(batch)
      .getRawMany<{ id: string; tenantId: string }>();
    if (due.length > 0) {
      await this.queue.enqueueNotificationDispatchBulk(
        due
          .filter((r) => r.tenantId)
          .map((r) => ({ tenantId: r.tenantId, notificationId: r.id })),
      );
    }

    const purgedLogs = await this.logs.purgeOlderThan(LOG_RETENTION_DAYS, 5000);
    return {
      reclaimed: reclaim.affected ?? 0,
      strandedForReview: strand.affected ?? 0,
      requeued: due.length,
      purgedLogs,
    };
  }

  // ──────────────────────────── helpers ──────────────────────────── //

  /**
   * The claim matched nothing. If the row is still waiting and simply not due
   * yet, report how long to wait (the processor re-delays the job) instead of
   * calling it handled.
   */
  private async notYetDue(
    tenantId: string,
    id: string,
  ): Promise<DispatchOutcome | null> {
    const row = await this.scheduled.findOne({
      where: { id, tenant: { id: tenantId } },
      select: { id: true, status: true, scheduled_at: true },
    });
    if (
      !row ||
      !CLAIMABLE_STATUSES.includes(row.status as never) ||
      !row.scheduled_at
    )
      return null;
    const waitMs = new Date(row.scheduled_at).getTime() - Date.now();
    return waitMs > DUE_SKEW_MS
      ? { status: 'not_due', retryAfterMs: waitMs }
      : null;
  }

  /**
   * A Settings -> Reminders row (`appointment-reminder:{id}:{lead}`) is re-read
   * against its appointment, like rule rows are (`staleReason`):
   *  - appointment gone / cancelled / no-show / completed -> CANCELLED;
   *  - moved and nobody re-anchored the row -> re-anchored to the new
   *    `start_at - lead` (quiet hours applied, gap 10) if that is still ahead
   *    (re-delayed), else CANCELLED (never a late reminder, FR-M005).
   *  A row at the raw `start_at - lead` is also accepted: it was scheduled
   *  before quiet hours existed and is left to go out as planned.
   * `null` = fine to send.
   */
  /** A Settings -> Reminders row, or the rule library's 24-hour reminder. */
  private isAppointmentReminder(notification: ScheduledNotification): boolean {
    return (
      leadMinutesFromReminderSourceRef(notification.source_ref) !== null ||
      notification.notification_rule?.rule_key === RULE_KEY.REMINDER_24H
    );
  }

  /**
   * A Settings -> Reminders row (`appointment-reminder:{id}:{lead}`) or a
   * post-visit review request (`review-request:{id}:{minutes}`) is sent only
   * while the clinic still has that setting on for that lead/delay
   * (`reminders_enabled` + `reminder_lead_minutes`, or
   * `review_request_delay_minutes`). Otherwise CANCELLED with
   * `SETTING_DISABLED`, never sent. `null` = fine to send (also when the
   * settings cannot be read — the row behaves as it always did).
   */
  private async checkClinicSettingStillOn(
    notification: ScheduledNotification,
    tenantId: string,
  ): Promise<DispatchOutcome | null> {
    const lead = leadMinutesFromReminderSourceRef(notification.source_ref);
    const reviewDelay = reviewDelayFromSourceRef(notification.source_ref);
    if ((lead === null && reviewDelay === null) || !this.tenantSettings) {
      return null;
    }
    let settings: TenantSetting | null;
    try {
      settings = await this.tenantSettings.findOne({
        where: { tenant: { id: tenantId } },
        select: {
          id: true,
          reminders_enabled: true,
          reminder_lead_minutes: true,
          review_request_delay_minutes: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `could not read clinic settings for scheduled notification ${notification.id} — sending as scheduled: ${(err as Error)?.message}`,
      );
      return null;
    }
    const stillOn =
      lead !== null
        ? !!settings?.reminders_enabled &&
          (settings.reminder_lead_minutes ?? []).includes(lead)
        : (settings?.review_request_delay_minutes ?? []).includes(
            reviewDelay as number,
          );
    if (stillOn) return null;
    await this.scheduled.update(
      { id: notification.id },
      {
        status: NOTIFICATION_STATUS.CANCELLED,
        processing_at: null,
        skip_reason: 'SETTING_DISABLED',
      },
    );
    return { status: 'noop', reason: 'setting-disabled' };
  }

  private async checkReminder(
    notification: ScheduledNotification,
    tenantId: string,
  ): Promise<DispatchOutcome | null> {
    const lead = leadMinutesFromReminderSourceRef(notification.source_ref);
    if (lead === null) return null;
    const appt = notification.appointment;
    const cancel = async (): Promise<DispatchOutcome> => {
      await this.scheduled.update(
        { id: notification.id },
        {
          status: NOTIFICATION_STATUS.CANCELLED,
          processing_at: null,
          skip_reason: 'APPOINTMENT_CHANGED',
        },
      );
      return { status: 'noop', reason: 'appointment-changed' };
    };
    const status = appt?.status as string | undefined;
    if (
      !appt ||
      status === AppointmentStatus.CANCELLED ||
      status === AppointmentStatus.NO_SHOW ||
      status === AppointmentStatus.COMPLETED
    ) {
      return cancel();
    }
    const startAt = new Date(appt.start_at);
    const rowAt = new Date(notification.scheduled_at).getTime();
    const raw = startAt.getTime() - lead * 60_000;
    if (Math.abs(raw - rowAt) <= REMINDER_DRIFT_MS) return null;
    const tz = await this.reminderTimezone(tenantId);
    const expected = reminderSendTime(startAt, lead, tz).getTime();
    if (Math.abs(expected - rowAt) <= REMINDER_DRIFT_MS) return null;
    const waitMs = expected - Date.now();
    if (waitMs <= DUE_SKEW_MS) return cancel();
    await this.scheduled.update(
      { id: notification.id },
      {
        scheduled_at: new Date(expected),
        status: NOTIFICATION_STATUS.SCHEDULED,
        processing_at: null,
      },
    );
    return { status: 'not_due', retryAfterMs: waitMs };
  }

  /** The clinic timezone for quiet hours; never throws (platform zone). */
  private async reminderTimezone(tenantId?: string | null): Promise<string> {
    if (!tenantId || !this.tenants) return resolveZone();
    try {
      const tenant = await this.tenants.findOne({
        where: { id: tenantId },
        select: { id: true, default_timezone: true },
      });
      return clinicTimezoneOrDefault(tenant?.default_timezone);
    } catch {
      return resolveZone();
    }
  }

  /**
   * T157/LG-8 — connects WhatsApp template LANGUAGE selection to the
   * recipient's locale CHOICE (FR-H015), using the existing template
   * language field (M-10's `provider_template_id_ar`, validated at
   * write-time in NotificationTemplateService to actually be an Arabic
   * WhatsappTemplate). Falls back to `provider_template_id` (the
   * pre-existing default) whenever the customer has no recorded preference,
   * prefers a language with no linked variant, or the customer has no
   * recorded preference — so a missing preference never blocks a send that
   * would otherwise have gone through. `customer` is loaded ONCE by the
   * caller (also needed for the consent gate and channel fallback), not
   * re-queried here.
   *
   * WhatsApp journey audit, gap 12 — a patient with no saved language gets
   * the CLINIC's language (`tenant_settings.default_language`, the same
   * setting that already picks its invoice and email language), not the
   * platform-wide DEFAULT_LOCALE: an Arabic clinic's unknown patients used to
   * get the English variant. Order: patient → clinic → platform.
   */
  private async resolveProviderTemplateId(
    tenantId: string,
    notification: ScheduledNotification,
    customer: Customer,
  ): Promise<string | undefined> {
    const template = notification.template;
    if (template?.provider_template_id_ar) {
      const locale =
        customer.preferred_locale ??
        (await this.clinicLanguage(tenantId)) ??
        this.config.get<string>('DEFAULT_LOCALE');
      if (locale === 'ar') return template.provider_template_id_ar;
    }
    return template?.provider_template_id ?? undefined;
  }

  /** `ar` / `en` from the clinic's settings, or undefined; never throws. */
  private async clinicLanguage(tenantId: string): Promise<string | undefined> {
    if (!this.tenantSettings) return undefined;
    try {
      const settings = await this.tenantSettings.findOne({
        where: { tenant: { id: tenantId } },
        select: { id: true, default_language: true },
      });
      const lang = settings?.default_language?.trim().toLowerCase();
      return lang === 'ar' || lang === 'en' ? lang : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * `channel` here is the channel that ACTUALLY carried the send (T015) —
   * may differ from the template's configured channel after a fallback
   * (T014), so this is what both the ScheduledNotification row and the log
   * record. This is the one place `channel` means "used", not "requested".
   */
  private async markSent(
    tenantId: string,
    notification: ScheduledNotification,
    channel: string,
    providerRef: string,
    seamLogId?: string,
  ): Promise<DispatchOutcome> {
    try {
      await this.scheduled.update(
        { id: notification.id },
        {
          status: NOTIFICATION_STATUS.SENT,
          delivery_status: DELIVERY_STATUS.ACCEPTED,
          provider_ref: providerRef,
          sent_at: new Date(),
          processing_at: null,
          failure_reason: null,
          channel,
          skip_reason: null,
        },
      );
    } catch (err) {
      this.logger.warn(
        `provider_ref collision for notification=${notification.id} (reconciling): ${(err as Error)?.message}`,
      );
      await this.scheduled.update(
        { id: notification.id, status: NOTIFICATION_STATUS.PROCESSING },
        {
          status: NOTIFICATION_STATUS.SENT,
          delivery_status: DELIVERY_STATUS.ACCEPTED,
          sent_at: new Date(),
          processing_at: null,
          channel,
        },
      );
    }
    await this.recordAttempt(
      tenantId,
      notification,
      {
        channel,
        status: NOTIFICATION_STATUS.SENT,
        providerRef,
        sentAt: new Date(),
      },
      seamLogId,
    );
    return { status: 'sent', providerRef };
  }

  /**
   * `channel` is the ORIGINAL requested channel (for the log — "what this
   * notification was for"). `attemptedChannel` is set only when a provider
   * genuinely attempted and failed (writes `channel` on the row); when
   * omitted, NO channel was ever tried and `skipReason` — a bounded,
   * non-secret label, never the raw `reason` text — is written instead
   * (T015).
   */
  private async permanent(
    tenantId: string,
    notification: ScheduledNotification,
    channel: string,
    reason: string,
    opts: {
      attemptedChannel?: string;
      skipReason?: string;
      /** The send seam's row for this attempt, completed instead of duplicated. */
      seamLogId?: string;
    } = {},
  ): Promise<DispatchOutcome> {
    await this.scheduled.update(
      { id: notification.id },
      {
        status: NOTIFICATION_STATUS.FAILED,
        processing_at: null,
        failure_reason: reason,
        channel: opts.attemptedChannel ?? null,
        skip_reason: opts.attemptedChannel
          ? null
          : (opts.skipReason ?? 'UNKNOWN'),
      },
    );
    await this.recordAttempt(
      tenantId,
      notification,
      { channel, status: NOTIFICATION_STATUS.FAILED, errorMessage: reason },
      opts.seamLogId,
      { overrideStatus: true },
    );
    return { status: 'failed_permanent', reason };
  }

  /**
   * ONE `notification_logs` row per delivery attempt (MSG-11). A WhatsApp
   * attempt is written by the send seam (`WhatsappExecutionService`), which
   * alone knows the recipient address, Meta's message id and Meta's error; the
   * dispatcher used to add a second row for the same attempt, so the Logs tab
   * and every count over it showed each WhatsApp message twice. Now:
   *  - `seamLogId` given -> that row is completed with the notification it
   *    belongs to (and, with `overrideStatus`, the dispatcher's final verdict:
   *    SEND_UNCERTAIN / permanent FAILED with Meta's code);
   *  - no seam row (email, or a refusal before any provider call) -> one row
   *    is inserted here.
   * Every row carries `scheduled_notification_id`, so all attempts of one
   * message (retries, the WhatsApp try and its email fallback) read as its
   * history. Nothing the seam alone knows (provider id, recipient) is
   * overwritten; if the seam row cannot be found, a row is inserted instead,
   * so no attempt is ever left unlogged.
   */
  private async recordAttempt(
    tenantId: string,
    notification: ScheduledNotification,
    entry: Omit<RecordLogInput, 'scheduledNotificationId'>,
    seamLogId?: string,
    opts: { overrideStatus?: boolean } = {},
  ): Promise<void> {
    const link = {
      scheduledNotificationId: notification.id,
      notificationTemplateId: notification.template?.id,
    };
    if (seamLogId) {
      const attached = await this.logs.completeAttempt(tenantId, seamLogId, {
        ...link,
        ...(opts.overrideStatus
          ? { status: entry.status, errorMessage: entry.errorMessage }
          : {}),
      });
      if (attached) return;
    }
    await this.logs.record(tenantId, {
      templateId: notification.template?.id,
      recipientType: notification.recipient_type,
      recipientId: notification.recipient_id,
      ...entry,
      ...link,
    });
  }

  /**
   * Template defaults + the row's own values, WITHOUT any cancel / reschedule
   * link stored on the row: rows scheduled before links moved to send time
   * still hold one, possibly expired or invalidated since. Links come only
   * from `issueLinks`.
   */
  private suppliedVariables(
    notification: ScheduledNotification,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {
      ...(notification.template?.variables ?? {}),
      ...(notification.variables ?? {}),
    };
    delete out[LINK_VARIABLE.CANCEL];
    delete out[LINK_VARIABLE.RESCHEDULE];
    // Spec 022 (T064): a review link is only ever the one issued for THIS send.
    delete out[LINK_VARIABLE.REVIEW];
    return out;
  }

  /** Fresh links for exactly what the message uses; see notification-link-policy.ts. */
  private async issueLinks(
    tenantId: string,
    notification: ScheduledNotification,
    customer: Customer,
    needed: Set<LinkVariable>,
  ): Promise<
    | { ok: true; variables: Record<string, string> }
    | { ok: false; refusal: LinkRefusal; needed: Set<LinkVariable> }
  > {
    if (needed.size === 0) return { ok: true, variables: {} };
    if (!this.linkIssuer) return { ok: false, refusal: 'ISSUE_FAILED', needed };
    const res = await this.linkIssuer.issueForMessage(tenantId, {
      trigger: triggerOfRow(notification),
      appointmentId: notification.appointment?.id,
      recipientCustomerId: customer.id,
      needed,
    });
    return res.ok ? res : { ...res, needed };
  }

  /**
   * The message needs a link that cannot be given. Never sent without it: a
   * "tap here to cancel" with no working link misleads the patient. A failure
   * to WRITE the link (database) is transient and retried; every other reason
   * (wrong trigger, no / someone else's / finished appointment) is permanent.
   */
  private async linkUnavailable(
    tenantId: string,
    notification: ScheduledNotification,
    channel: string,
    refusal: LinkRefusal,
    needed: Set<LinkVariable>,
  ): Promise<DispatchOutcome> {
    const reason = `LINK_UNAVAILABLE (${refusal}): the message needs a ${describeLinks(needed)}`;
    if (refusal === 'ISSUE_FAILED' && this.linkIssuer) {
      await this.scheduled.update(
        { id: notification.id },
        {
          status: NOTIFICATION_STATUS.SCHEDULED,
          processing_at: null,
          send_attempted: false,
          failure_reason: reason,
        },
      );
      await this.recordAttempt(tenantId, notification, {
        channel,
        status: NOTIFICATION_STATUS.FAILED,
        errorMessage: reason,
      });
      throw new TransientNotificationError(reason);
    }
    return this.permanent(tenantId, notification, channel, reason, {
      skipReason: 'LINK_UNAVAILABLE',
    });
  }
}
