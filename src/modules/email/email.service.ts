import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';

import { QueueService } from '../../queue/queue.service';
import { EmailSendJob } from '../../queue/job-data.interface';
import { EmailDeliveryService } from './email-delivery.service';
import { EmailTemplateKey } from './email.templates';

/**
 * Idempotency key for a message that carries a one-time credential
 * (password-reset / set-password / email-verification token). The key becomes
 * the BullMQ job id — which QueueService logs and Redis stores as a key name —
 * and `email_logs.idempotency_key`, so it must never hold the raw token (the
 * token itself is only ever persisted as a SHA-256 hash). Hashing keeps it
 * exactly as deterministic: one token, one key.
 */
function tokenKey(prefix: string, rawToken: string): string {
  return `${prefix}:${createHash('sha256').update(rawToken).digest('hex')}`;
}

/**
 * Template variables for a credential email, minus the raw `token`. No
 * template reads `token` (the link already carries it), so keeping it only
 * duplicated the secret into Redis job data.
 */
function withoutToken<T extends { token?: string }>(p: T): Omit<T, 'token'> {
  const { token: _token, ...variables } = p;
  return variables;
}

export interface SendEmailInput {
  to: string | string[];
  template: EmailTemplateKey;
  variables?: Record<string, unknown>;
  locale?: string;
  tenantId?: string | null;
  /** Dedupe key — same key never sends twice. */
  idempotencyKey?: string;
  replyTo?: string;
}

/**
 * The ONLY email entry point for the whole application. Business code calls a
 * typed method here (or `send`) and never touches a provider. Emails are queued
 * (retry + idempotency + rate limit via BullMQ) and delivered by the worker; set
 * `EMAIL_SYNC=true` to deliver inline (e.g. API-only deployments with no worker).
 *
 * Sending is BEST-EFFORT: a queue/delivery failure is logged and swallowed so it
 * can never break the business operation that triggered it (e.g. password reset).
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly syncMode: boolean;

  constructor(
    private readonly queue: QueueService,
    private readonly delivery: EmailDeliveryService,
    config: ConfigService,
  ) {
    this.syncMode = config.get<string>('EMAIL_SYNC') === 'true';
  }

  /** Generic send — queue (default) or inline (sync mode). Never throws. */
  async send(input: SendEmailInput): Promise<void> {
    await this.dispatch(input);
  }

  /**
   * The body of `send`, reporting whether the email was actually handed to the
   * queue (or delivered inline). `send` discards the answer — best-effort is
   * its contract — but a caller that records per-message state (the trial
   * messaging ledger) must not mark an email "queued" when the enqueue
   * silently failed. Never throws.
   */
  private async dispatch(input: SendEmailInput): Promise<boolean> {
    const job: EmailSendJob = {
      tenantId: input.tenantId ?? null,
      to: input.to,
      template: input.template,
      variables: input.variables,
      locale: input.locale,
      // A deterministic fallback (gap-closure pass — see
      // docs/CACHING_QUEUES_AUDIT.md §0.8.11 / original audit H5) so EVERY
      // send is protected by EmailDeliveryService's atomic claim, not just the
      // ones whose caller happened to supply an idempotencyKey. Several
      // senders below (`sendSubscriptionNotification`, `sendDoctorNotification`,
      // `sendPatientNotification`, `sendSecurityAlert`) never did.
      idempotencyKey:
        input.idempotencyKey ?? this.fallbackIdempotencyKey(input),
      replyTo: input.replyTo,
    };
    try {
      if (this.syncMode) await this.delivery.deliver(job);
      else await this.queue.enqueueEmail(job);
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to dispatch email "${input.template}" (tenant=${input.tenantId ?? '-'}, key=${job.idempotencyKey}): ${(err as Error)?.message}`,
      );
      return false;
    }
  }

  // ── Typed business helpers (thin wrappers over `send`) ───────────────────

  sendWelcome(p: {
    to: string;
    name?: string;
    clinicName?: string;
    tenantId?: string;
    userId: string;
    /** Recipient's locale (e.g. `User.preferred_locale`) — honored per FR-H014; falls back to `DEFAULT_LOCALE` when unset. */
    locale?: string;
  }) {
    // Keyed on the new user's own row id (L4 — docs/CACHING_QUEUES_AUDIT.md),
    // not on `to`+`tenantId` alone: those two are durable-forever attributes,
    // so a permanent idempotency claim on them would mean an account deleted
    // and recreated with the same email/tenant can never get a second welcome
    // email. `userId` is fresh per signup, matching this codebase's existing
    // pattern of keying on the actual business event (`verify:{token}`,
    // `appt-confirm:{appointmentId}`) rather than a caller-supplied attribute.
    return this.send({
      to: p.to,
      template: 'welcome',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: `welcome:${p.userId}`,
    });
  }

  sendVerification(p: {
    to: string;
    name?: string;
    verifyUrl: string;
    tenantId?: string;
    token?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'email_verification',
<<<<<<< HEAD
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.token ? `verify:${p.token}` : undefined,
=======
      variables: withoutToken(p),
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.token ? tokenKey('verify', p.token) : undefined,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  }

  sendPasswordReset(p: {
    to: string;
    name?: string;
    resetUrl: string;
    tenantId?: string;
    token?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'password_reset',
<<<<<<< HEAD
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.token ? `reset:${p.token}` : undefined,
=======
      variables: withoutToken(p),
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.token ? tokenKey('reset', p.token) : undefined,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  }

  sendAppointmentConfirmation(p: {
    to: string;
    name?: string;
    service?: string;
    dateTime: string;
    clinicName?: string;
    detailsUrl?: string;
    appointmentId?: string;
    tenantId?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'appointment_confirmation',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.appointmentId
        ? `appt-confirm:${p.appointmentId}`
        : undefined,
    });
  }

  sendAppointmentReminder(p: {
    to: string;
    name?: string;
    service?: string;
    dateTime: string;
    clinicName?: string;
    detailsUrl?: string;
    appointmentId?: string;
    when?: string;
    tenantId?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'appointment_reminder',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.appointmentId
        ? `appt-remind:${p.appointmentId}:${p.when ?? ''}`
        : undefined,
    });
  }

  sendInvoice(p: {
    to: string;
    name?: string;
    invoiceNumber?: string;
    amount: string;
    planName?: string;
    invoiceUrl?: string;
    tenantId?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'subscription_invoice',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.invoiceNumber
        ? `invoice:${p.invoiceNumber}`
        : undefined,
    });
  }

  sendPaymentFailed(p: {
    to: string;
    name?: string;
    amount: string;
    reason?: string;
    tenantId?: string;
    paymentId?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'payment_failed',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.paymentId ? `pay-failed:${p.paymentId}` : undefined,
    });
  }

<<<<<<< HEAD
  sendTrialEnding(p: {
    to: string;
    name?: string;
    daysLeft?: number;
    tenantId?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'trial_ending',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.tenantId
        ? `trial-end:${p.tenantId}:${p.daysLeft ?? ''}`
        : undefined,
=======
  /**
   * One free-trial message (`stage`: WELCOME | FOLLOW_UP | FINAL — see the
   * `trial_engagement` template). Returns whether the email was handed to the
   * queue, so `TrialEngagementService` can record an honest per-channel status
   * (a failed enqueue is retried by its job; the stable `idempotencyKey` makes
   * the retry safe). `daysRemaining`, `progressPercent` and `endsOn` are
   * computed server-side by the trial schedule module; this only carries them.
   */
  sendTrialEngagement(p: {
    to: string;
    name?: string;
    stage: 'WELCOME' | 'FOLLOW_UP' | 'FINAL';
    clinicName?: string;
    daysRemaining: number;
    durationDays: number;
    progressPercent: number;
    /** `YYYY-MM-DD`, in the clinic's time zone. */
    endsOn: string;
    tenantId?: string;
    idempotencyKey: string;
    locale?: string;
  }): Promise<boolean> {
    return this.dispatch({
      to: p.to,
      template: 'trial_engagement',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.idempotencyKey,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  }

  sendInvitation(p: {
    to: string;
    name?: string;
    inviterName?: string;
    clinicName?: string;
    role?: string;
    invitationUrl: string;
    tenantId?: string;
    token?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'staff_invitation',
<<<<<<< HEAD
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.token ? `invite:${p.token}` : undefined,
=======
      variables: withoutToken(p),
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.token ? tokenKey('invite', p.token) : undefined,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  }

  /**
   * Delivers a system-generated temporary password directly (as opposed to
   * `sendInvitation`'s set-password link) — used right after
   * `StaffService.createWithNewUser` provisions an account whose temporary
   * password is also shown once in the admin UI. Keyed on the new user's own
   * row id (mirrors `sendWelcome`) so a recreated account can be re-notified.
   */
  sendStaffCredentials(p: {
    to: string;
    name?: string;
    role?: string;
    clinicName?: string;
    temporaryPassword: string;
    loginUrl: string;
    tenantId?: string;
    userId: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'staff_credentials',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: `staff-credentials:${p.userId}`,
    });
  }

  sendSubscriptionNotification(p: {
    to: string;
    name?: string;
    event:
      | 'activated'
      | 'renewed'
      | 'cancelled'
      // FND-031 — the three grace-lifecycle notification points.
      | 'expiring_soon'
      | 'entered_grace'
      | 'grace_ending_soon';
    planName?: string;
    nextRenewal?: string;
    endsAt?: string;
    graceEndsAt?: string;
    tenantId?: string;
    idempotencyKey?: string;
    locale?: string;
  }) {
    const template = (
      {
        activated: 'subscription_activated',
        renewed: 'subscription_renewed',
        cancelled: 'subscription_cancelled',
        expiring_soon: 'subscription_expiring_soon',
        entered_grace: 'subscription_entered_grace',
        grace_ending_soon: 'subscription_grace_ending_soon',
      } as const
    )[p.event];
    return this.send({
      to: p.to,
      template,
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.idempotencyKey,
    });
  }

<<<<<<< HEAD
  sendDoctorNotification(p: {
    to: string;
    name?: string;
    title?: string;
    message: string;
    actionUrl?: string;
    actionLabel?: string;
    tenantId?: string;
    idempotencyKey?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'doctor_notification',
=======
  /**
   * Free-access lifecycle mail (start + 48h expiry warning). Idempotency is
   * always caller-supplied — see `free-access-notice-keys.ts` — because the
   * caller (`FreeAccessNoticeService`) already computed the exact business
   * key and a generic fallback would defeat the point of a stable key that
   * survives a retried job.
   */
  sendFreeAccessNotification(p: {
    to: string;
    name?: string;
    event: 'started' | 'expiring';
    clinicName?: string;
    durationDays?: string;
    endsAt?: string;
    daysRemaining?: string;
    tenantId?: string;
    idempotencyKey: string;
    locale?: string;
  }) {
    const template = (
      {
        started: 'free_access_started',
        expiring: 'free_access_expiring',
      } as const
    )[p.event];
    return this.send({
      to: p.to,
      template,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.idempotencyKey,
    });
  }

<<<<<<< HEAD
  sendPatientNotification(p: {
=======
  sendDoctorNotification(p: {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    to: string;
    name?: string;
    title?: string;
    message: string;
    actionUrl?: string;
    actionLabel?: string;
    tenantId?: string;
    idempotencyKey?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
<<<<<<< HEAD
      template: 'patient_notification',
=======
      template: 'doctor_notification',
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.idempotencyKey,
    });
  }

<<<<<<< HEAD
=======
  sendPatientNotification(p: {
    to: string;
    name?: string;
    title?: string;
    message: string;
    actionUrl?: string;
    actionLabel?: string;
    tenantId?: string;
    idempotencyKey?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'patient_notification',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.idempotencyKey,
    });
  }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  sendSecurityAlert(p: {
    to: string;
    name?: string;
    message: string;
    actionUrl?: string;
    tenantId?: string;
    idempotencyKey?: string;
    locale?: string;
  }) {
    return this.send({
      to: p.to,
      template: 'security_alert',
      variables: p,
      tenantId: p.tenantId,
      locale: p.locale,
      idempotencyKey: p.idempotencyKey,
    });
  }

  /**
   * LAST-RESORT fallback (gap-closure pass — see docs/CACHING_QUEUES_AUDIT.md
   * §0.8.4) for a caller that supplies no `idempotencyKey` of its own — hashes
   * template + recipient + tenant + the FULL variables payload, not just
   * template+recipient, so two calls with genuinely DIFFERENT content still
   * get different keys.
   *
   * This is NOT a substitute for a real business-process key. A content hash
   * dedupes by WHAT THE MESSAGE SAYS, not by WHY it was sent — two DIFFERENT
   * legitimate notifications (e.g. two separate monthly usage-report runs
   * whose digest totals happen to be byte-identical, such as a quiet tenant
   * with zero activity two months running) would collide and the second,
   * genuinely-new send would be silently dropped. Callers that have a natural
   * business identifier — an event id, request id, schedule-run timestamp —
   * MUST pass their own `idempotencyKey` built from THAT (see
   * `UsageReportService.deliver`, which keys on `scheduleId + claimedAt`, not
   * on the rendered digest text). This fallback only exists for callers with
   * no such identifier at all, so at least an EXACT redelivery still collapses
   * instead of double-sending.
   */
  private fallbackIdempotencyKey(input: SendEmailInput): string {
    const recipient = Array.isArray(input.to)
      ? [...input.to].sort().join(',')
      : input.to;
    const payload = `${input.template}:${recipient}:${input.tenantId ?? ''}:${JSON.stringify(input.variables ?? {})}`;
    return `auto:${createHash('sha256').update(payload).digest('hex')}`;
  }
}
