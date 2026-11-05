import type { ConfigService } from '@nestjs/config';

import { SubscriptionStatus } from '../../entities/enums';

/** Default length of the PAST_DUE grace window, in days. */
export const DEFAULT_SUBSCRIPTION_GRACE_DAYS = 14;

const DAY_MS = 86_400_000;

/**
 * The one place `SUBSCRIPTION_GRACE_DAYS` is read. Access gating, the
 * subscription view, the renewal job, the transition sweeper and the platform
 * dashboard all call this, so the window can never differ between them.
 */
export function resolveGraceDays(config: Pick<ConfigService, 'get'>): number {
  return config.get<number>(
    'SUBSCRIPTION_GRACE_DAYS',
    DEFAULT_SUBSCRIPTION_GRACE_DAYS,
  );
}

/** When a PAST_DUE subscription's grace window ends. */
export function graceEndsAtOf(graceStartedAt: Date, graceDays: number): Date {
  return new Date(graceStartedAt.getTime() + graceDays * DAY_MS);
}

/**
 * When a subscription's grace window STARTED: the instant its paid term ended
 * (`ends_at`), never later. The background sweep stamps `grace_started_at` when
 * it happens to run, which can be a day after `ends_at` — or much later if the
 * worker was down — and a window measured from that stamp would stretch by the
 * sweep's lag. `LEAST(grace_started_at, ends_at)` is the same rule in SQL
 * (`effectiveStatusSql`).
 */
export function graceStartOf(subscription: {
  ends_at: Date;
  grace_started_at?: Date | null;
}): Date {
  const stamped = subscription.grace_started_at;
  return stamped && stamped < subscription.ends_at
    ? stamped
    : subscription.ends_at;
}

/**
 * A subscription that ends for good at `ends_at` instead of falling into the
 * grace window: a legacy plan TRIAL, and any subscription whose auto-renew is
 * off (cancelled at period end). Only an explicit `auto_renew === false` counts,
 * so a caller that does not carry the flag keeps the old (renewing) reading.
 * Grace exists to give a clinic whose renewal payment failed time to pay — a
 * clinic that chose to leave, or whose trial simply ran out, has nothing to pay.
 */
export function endsWithoutRenewal(subscription: {
  status: SubscriptionStatus;
  auto_renew?: boolean | null;
}): boolean {
  return (
    subscription.status === SubscriptionStatus.TRIAL ||
    subscription.auto_renew === false
  );
}

/**
 * Whether a subscription's term is over AND it does not renew — so it is closed
 * for good (CANCELLED) at `ends_at`, with no grace window. The ONE statement of
 * that rule: the live derivation below, the sweep that writes it to the column
 * (`SubscriptionLifecycleService.endNonRenewing`) and the subscription service's
 * "close it now" all describe the same set of rows.
 */
export function endedForGood(
  subscription: {
    status: SubscriptionStatus;
    ends_at: Date;
    auto_renew?: boolean | null;
  },
  now: Date = new Date(),
): boolean {
  switch (subscription.status) {
    case SubscriptionStatus.TRIAL:
    case SubscriptionStatus.ACTIVE:
    case SubscriptionStatus.PAST_DUE:
    case SubscriptionStatus.GRACE_EXPIRED:
      return subscription.ends_at <= now && endsWithoutRenewal(subscription);
    default:
      return false;
  }
}

/**
 * The status a subscription effectively has right now, derived live from the
 * stored `status` column so it never races the background transition sweep:
 *  - a row that has `endedForGood` (a trial, or auto-renew off, at or past
 *    `ends_at`) reads as CANCELLED — including one the sweep had already moved to
 *    PAST_DUE / GRACE_EXPIRED before this rule existed;
 *  - any other ACTIVE/TRIAL row at or past `ends_at` reads as PAST_DUE, and as
 *    GRACE_EXPIRED once the grace window — counted from `ends_at` — has elapsed;
 *  - PAST_DUE reads as GRACE_EXPIRED on the same clock.
 * CANCELLED, SUSPENDED and PENDING_PAYMENT (dates provisional until paid) pass
 * through unchanged.
 */
export function effectiveSubscriptionStatus(
  subscription: {
    status: SubscriptionStatus;
    ends_at: Date;
    auto_renew?: boolean | null;
    grace_started_at?: Date | null;
  },
  graceDays: number,
  now: Date = new Date(),
): SubscriptionStatus {
  switch (subscription.status) {
    case SubscriptionStatus.CANCELLED:
    case SubscriptionStatus.SUSPENDED:
    case SubscriptionStatus.PENDING_PAYMENT:
      return subscription.status;
  }
  if (endedForGood(subscription, now)) return SubscriptionStatus.CANCELLED;
  if (subscription.status === SubscriptionStatus.GRACE_EXPIRED) {
    return SubscriptionStatus.GRACE_EXPIRED;
  }
  if (
    subscription.status !== SubscriptionStatus.PAST_DUE &&
    subscription.ends_at > now
  ) {
    return subscription.status;
  }
  return graceEndsAtOf(graceStartOf(subscription), graceDays) < now
    ? SubscriptionStatus.GRACE_EXPIRED
    : SubscriptionStatus.PAST_DUE;
}
