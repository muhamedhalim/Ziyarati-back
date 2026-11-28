/**
 * Resend policy (spec 020, task T082; research R-08, R-33; V2.7 §6.4, §6.7). Pure: it decides, it never sends.
 *
 * After an unknown outcome the SAME bytes and ids are resent, a bounded number of times. A new message is
 * never generated for an unknown outcome. The path depends on what the message is:
 *
 *   eligibility, status check  resend ... then STALLED (never polled, never status-checked)
 *   prior authorization, claim resend ... then focused poll, then status check, then STALLED
 *   communication, notice      resend ... then focused poll, then STALLED (a status check only when T084 confirms)
 *
 * UNKNOWN today (NPHIES answers pending): whether an exact resend of a `transient-error` is reprocessed (T083,
 * OQ-PLN-09), the maximum resend age (T084, OQ-PLN-11) and the status-check scope for communications and notices
 * (OQ-PLN-12). Until then a `transient-error` is never resent automatically, no age limit is enforced and no
 * status check is used for communications or notices. The bounds below are configuration, not NPHIES limits.
 */

export type MessageKind =
  | 'ELIGIBILITY'
  | 'STATUS_CHECK'
  | 'PRIOR_AUTH'
  | 'CLAIM'
  | 'COMMUNICATION'
  | 'PAYMENT_NOTICE'
  | 'OTHER';

export interface ResendConfig {
  /** Exact resends before moving to the next step. `NPHIES_RESEND_MAX`; the NPHIES limit is UNKNOWN (T147). */
  maxResends: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  /** Set only by T084 once NPHIES confirms the maximum resend age. Null = no age limit enforced. */
  maxResendAgeSeconds: number | null;
  /** Set only by T084. False until NPHIES confirms a status check exists for these kinds. */
  statusCheckForCommunications: boolean;
}

export const DEFAULT_RESEND_CONFIG: ResendConfig = {
  maxResends: 3,
  baseBackoffMs: 30_000,
  maxBackoffMs: 15 * 60_000,
  maxResendAgeSeconds: null,
  statusCheckForCommunications: false,
};

export interface ResendProgress {
  resendsDone: number;
  focusedPollDone: boolean;
  statusCheckDone: boolean;
  /** Seconds since the message was created, recorded at every resend (R-33). */
  messageAgeSeconds: number;
}

export type UnknownDecision =
  | { action: 'RESEND'; delayMs: number; messageAgeSeconds: number }
  | { action: 'FOCUSED_POLL' }
  | { action: 'STATUS_CHECK' }
  | {
      action: 'STALLED';
      reason:
        | 'RESEND_BOUND_EXHAUSTED'
        | 'RESEND_AGE_EXCEEDED'
        | 'RECOVERY_STEPS_EXHAUSTED';
    };

/** Exponential backoff for the nth resend (1-based), capped. Deterministic: jitter is added by the queue. */
export function resendDelayMs(n: number, cfg: ResendConfig): number {
  return Math.min(
    cfg.baseBackoffMs * 2 ** Math.max(0, n - 1),
    cfg.maxBackoffMs,
  );
}

function pollable(kind: MessageKind): boolean {
  return (
    kind === 'PRIOR_AUTH' ||
    kind === 'CLAIM' ||
    kind === 'COMMUNICATION' ||
    kind === 'PAYMENT_NOTICE'
  );
}

function statusCheckable(kind: MessageKind, cfg: ResendConfig): boolean {
  if (kind === 'PRIOR_AUTH' || kind === 'CLAIM') return true;
  if (kind === 'COMMUNICATION' || kind === 'PAYMENT_NOTICE')
    return cfg.statusCheckForCommunications;
  return false;
}

export function decideAfterUnknown(
  kind: MessageKind,
  progress: ResendProgress,
  cfg: ResendConfig = DEFAULT_RESEND_CONFIG,
): UnknownDecision {
  if (progress.resendsDone < cfg.maxResends) {
    if (
      cfg.maxResendAgeSeconds !== null &&
      progress.messageAgeSeconds > cfg.maxResendAgeSeconds
    ) {
      return { action: 'STALLED', reason: 'RESEND_AGE_EXCEEDED' };
    }
    return {
      action: 'RESEND',
      delayMs: resendDelayMs(progress.resendsDone + 1, cfg),
      messageAgeSeconds: progress.messageAgeSeconds,
    };
  }
  if (!pollable(kind) && !statusCheckable(kind, cfg)) {
    return { action: 'STALLED', reason: 'RESEND_BOUND_EXHAUSTED' };
  }
  if (pollable(kind) && !progress.focusedPollDone)
    return { action: 'FOCUSED_POLL' };
  if (statusCheckable(kind, cfg) && !progress.statusCheckDone)
    return { action: 'STATUS_CHECK' };
  return { action: 'STALLED', reason: 'RECOVERY_STEPS_EXHAUSTED' };
}

/** `transient-error` is recorded as an error and never resent automatically (T083 is blocked, OQ-PLN-09). */
export function decideAfterTransientError(): { action: 'NO_AUTOMATIC_RESEND' } {
  return { action: 'NO_AUTOMATIC_RESEND' };
}

/** Maps an event code to the policy kind. An unknown event is `OTHER` (resend, then STALLED). */
export function kindOfEvent(eventCode: string): MessageKind {
  switch (eventCode) {
    case 'eligibility-request':
      return 'ELIGIBILITY';
    case 'status-check':
      return 'STATUS_CHECK';
    case 'priorauth-request':
    case 'authorization-request':
      return 'PRIOR_AUTH';
    case 'claim-request':
    case 'claim':
      return 'CLAIM';
    case 'communication':
      return 'COMMUNICATION';
    case 'payment-notice':
      return 'PAYMENT_NOTICE';
    default:
      return 'OTHER';
  }
}
