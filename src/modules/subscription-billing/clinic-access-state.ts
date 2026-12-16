import { SubscriptionStatus } from '../../entities/enums';

import { AccessSource, TenantAccessDecision } from '../entitlements/tenant-access-decision';
import type { PlanFitResourceKey } from './plan-fit.resources';

/**
 * What the clinic UI needs to know about platform access, as ONE named state
 * (subscription audit 2026-11-11, SUB-03). The client must never re-derive this
 * from `/subscriptions/current` + trial dates + billing mode: that is how a
 * lock screen ends up disagreeing with the guards.
 *
 *  - `not_approved`    the clinic itself is not in good standing (pending,
 *                      rejected, suspended, deactivated) — not a billing state.
 *  - `free_mode`       the platform is in FREE billing mode; nothing is gated.
 *  - `free_access`     a super-admin free-access grant is running.
 *  - `trial`           the clinic's own 14-day trial is running.
 *  - `active`          a paid subscription, current.
 *  - `grace`           a paid subscription past its end, still inside the grace
 *                      window: full access, a renewal is overdue.
 *  - `trial_ended`     the trial is over and nothing replaced it — LOCKED.
 *  - `lapsed`          a paid subscription ran out of grace — LOCKED (D2).
 *  - `no_subscription` locked for another billing reason (cancelled,
 *                      suspended, never subscribed with no trial window).
 */
export type ClinicAccessStateName =
  | 'not_approved'
  | 'free_mode'
  | 'free_access'
  | 'trial'
  | 'active'
  | 'grace'
  | 'trial_ended'
  | 'lapsed'
  | 'no_subscription';

export interface ClinicAccessState {
  state: ClinicAccessStateName;
  /** Whether the clinic may use the operational platform right now. */
  hasAccess: boolean;
  /** Where the answer came from (`AccessSource` string values). */
  source: AccessSource;
  /** When the current access ends (trial end, free-access end, period end). */
  expiresAt: string | null;
  /** The end of the clinic's trial window, running or spent. Null if none. */
  trialEndsAt: string | null;
  /** Set only in `grace`: when the full lock starts. */
  graceEndsAt: string | null;
}

/** What `GET /subscriptions/access-state` answers the clinic itself. */
export interface ClinicAccessStateView extends ClinicAccessState {
  /**
   * Set while a locked clinic is over the plan it chose: the pages it may open
   * to remove what is over, and nothing else. See
   * `AccessControlService.planReconciliation`.
   */
  reconciliation: {
    pendingPlanId: string;
    exceeded: PlanFitResourceKey[];
    allowedPaths: string[];
  } | null;
}

export interface ClinicAccessStateInput {
  decision: Pick<
    TenantAccessDecision,
    'allowed' | 'source' | 'lapsed' | 'tenantBlock' | 'expiresAt'
  >;
  /** The clinic's trial window (running or spent), null if it never had one. */
  trialWindow: { endsAt: Date } | null;
  /** Status of the newest subscription row, null if the clinic has none. */
  currentSubscriptionStatus: SubscriptionStatus | null;
  graceDays: number;
  now: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Pure: every read has already happened. */
export function deriveClinicAccessState(
  input: ClinicAccessStateInput,
): ClinicAccessState {
  const { decision, trialWindow, currentSubscriptionStatus, graceDays, now } =
    input;
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  const base = {
    source: decision.source,
    trialEndsAt: iso(trialWindow?.endsAt),
  };

  if (decision.tenantBlock) {
    return {
      ...base,
      state: 'not_approved',
      hasAccess: false,
      expiresAt: null,
      graceEndsAt: null,
    };
  }

  if (decision.allowed) {
    const expiresAt = iso(decision.expiresAt);
    switch (decision.source) {
      case AccessSource.PLATFORM_FREE_MODE:
        return {
          ...base,
          state: 'free_mode',
          hasAccess: true,
          expiresAt: null,
          graceEndsAt: null,
        };
      case AccessSource.ADMIN_FREE_ACCESS:
        return {
          ...base,
          state: 'free_access',
          hasAccess: true,
          expiresAt,
          graceEndsAt: null,
        };
      case AccessSource.TENANT_TRIAL:
        return {
          ...base,
          state: 'trial',
          hasAccess: true,
          expiresAt,
          graceEndsAt: null,
        };
      default: {
        // A usable subscription whose period is over is PAST_DUE: still full
        // access, inside the grace window, counted from `ends_at`.
        const endsAt = decision.expiresAt;
        if (endsAt && endsAt.getTime() < now.getTime()) {
          return {
            ...base,
            state: 'grace',
            hasAccess: true,
            expiresAt,
            graceEndsAt: new Date(endsAt.getTime() + graceDays * DAY_MS).toISOString(),
          };
        }
        return {
          ...base,
          state: 'active',
          hasAccess: true,
          expiresAt,
          graceEndsAt: null,
        };
      }
    }
  }

  // Denied from here on.
  const denied = { hasAccess: false, expiresAt: null, graceEndsAt: null };
  if (decision.lapsed) return { ...base, ...denied, state: 'lapsed' };

  // The trial is "what ended" only when nothing was bought since: no
  // subscription at all, or one whose first payment was never captured.
  const nothingBought =
    currentSubscriptionStatus === null ||
    currentSubscriptionStatus === SubscriptionStatus.PENDING_PAYMENT;
  if (trialWindow && trialWindow.endsAt.getTime() <= now.getTime() && nothingBought) {
    return { ...base, ...denied, state: 'trial_ended' };
  }
  return { ...base, ...denied, state: 'no_subscription' };
}
