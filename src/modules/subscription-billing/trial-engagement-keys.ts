/**
 * Every idempotency / dedupe key the free-trial messaging pipeline uses, in one
 * place, so the WRITE side (`TrialEngagementService`), the in-app catalog and
 * any read model can never disagree on a key's exact format. Same role as
 * `free-access-notice-keys.ts`.
 *
 * Every key is derived from the LEDGER ROW ID (`trial_engagement_messages.id`),
 * which is itself unique per `(subscription_id, stage, sequence)`. So one
 * logical message maps to exactly one key per channel for ever: a redelivered
 * job, a retried channel or a second worker resolves to the same key and the
 * channel's own unique constraint turns it into a no-op.
 */

/** BullMQ / `outbox_jobs.dedupe_key` for the delivery job (also its jobId — `-` separators only). */
export function trialMessageOutboxKey(messageId: string): string {
  return `trial-msg-${messageId}`;
}

/** `in_app_notifications.dedupe_key` (unique per recipient). */
export function trialMessageNotificationDedupe(messageId: string): string {
  return `trial:msg:${messageId}`;
}

/** `email_logs.idempotency_key`. */
export function trialMessageEmailKey(messageId: string): string {
  return `trial-msg:${messageId}:email`;
}

const EMAIL_KEY_RE =
  /^trial-msg:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):email$/i;

/**
 * The inverse of {@link trialMessageEmailKey}: the ledger row an
 * `email_logs.idempotency_key` belongs to, or `null` for any other email. Lets
 * the email delivery path copy the provider's real outcome back onto the ledger
 * without knowing anything else about trial messages.
 */
export function parseTrialMessageEmailKey(
  idempotencyKey: string | null | undefined,
): string | null {
  const m = idempotencyKey ? EMAIL_KEY_RE.exec(idempotencyKey) : null;
  return m ? m[1].toLowerCase() : null;
}
