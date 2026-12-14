import type { EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import type { SubscriptionInvoice } from '../../entities/SaaS-Core/SubscriptionInvoice';
import { BillingCycle, SubscriptionStatus } from '../../entities/enums';
import { toCents } from '../../common/utils/money.util';

import { computeNextPeriodEnd } from './subscription-period.util';

/**
 * Mid-cycle plan upgrade: proration with an immediate switch.
 *
 * The clinic pays only the price DIFFERENCE for the time that is left of the
 * period it has already paid for, the new plan applies as soon as that payment is
 * confirmed, and the period does NOT restart: `ends_at` (the renewal date) is
 * untouched, so the next renewal bills the new plan's full price from that date.
 *
 *   due = (newPrice - oldPrice) * remaining / periodLength
 *
 * `100 -> 200`, 15 of 30 days left => 50. Pure integer arithmetic on minor units
 * (BigInt for the product), half-up, so no float can drift into a charge.
 *
 * An upgrade is NOT prorated — it keeps the previous "pay the new plan's full
 * price, fresh period from the payment" behaviour — whenever the remainder of the
 * paid period is not a meaningful thing to continue:
 *   - the subscription is not ACTIVE (a plan trial, a lapsed/past-due one: there is
 *     no paid period left to credit);
 *   - the current plan costs nothing (nothing was paid for the period);
 *   - the period has already ended;
 *   - the two plans do not bill on the same cycle (the new plan's term cannot
 *     continue the old one's anchor) — Monthly -> Yearly is instead CREDITED
 *     with a fresh annual cycle (`quoteCycleChangeCredit` below);
 *   - the difference is not positive, or rounds to nothing.
 */

export interface UpgradeProration {
  /** What the clinic pays now: the difference for the remaining time, in minor units. */
  amountMinor: number;
  /** The new plan's price for the remaining time. */
  chargeMinor: number;
  /** The unused part of what was paid for the current plan, credited. */
  creditMinor: number;
  /** Milliseconds of the paid period still ahead of `now`. */
  remainingMs: number;
  /** Length of the whole paid period in milliseconds. */
  periodMs: number;
  /** The invoice covers `[now, periodEnd)`; `periodEnd` is the UNCHANGED renewal date. */
  periodStart: Date;
  periodEnd: Date;
}

export interface UpgradeProrationInput {
  status: SubscriptionStatus;
  starts_at: Date;
  ends_at: Date;
  plan: Pick<
    SubscriptionPlan,
    'price' | 'billing_cycle' | 'custom_cycle_value' | 'custom_cycle_unit'
  >;
}

/** Whether both plans bill on the same cycle (same length, so one rate comparison is meaningful). */
export function sameBillingCycle(
  a: Pick<
    SubscriptionPlan,
    'billing_cycle' | 'custom_cycle_value' | 'custom_cycle_unit'
  >,
  b: Pick<
    SubscriptionPlan,
    'billing_cycle' | 'custom_cycle_value' | 'custom_cycle_unit'
  >,
): boolean {
  if (a.billing_cycle !== b.billing_cycle) return false;
  // The duration columns only mean something for a CUSTOM cycle.
  if (a.billing_cycle !== BillingCycle.CUSTOM) return true;
  return (
    (a.custom_cycle_value ?? 1) === (b.custom_cycle_value ?? 1) &&
    a.custom_cycle_unit === b.custom_cycle_unit
  );
}

/** `numerator / denominator` rounded half-up, for non-negative integers (BigInt keeps it exact). */
function divideHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

/**
 * The prorated upgrade for `current` -> `newPlan` at `now`, or `null` when the
 * upgrade is not prorated (see the file header).
 */
export function quoteUpgradeProration(
  current: UpgradeProrationInput,
  newPlan: SubscriptionPlan,
  now: Date,
): UpgradeProration | null {
  if (current.status !== SubscriptionStatus.ACTIVE) return null;
  if (!sameBillingCycle(current.plan, newPlan)) return null;

  const oldMinor = toCents(current.plan.price);
  const newMinor = toCents(newPlan.price);
  if (!(oldMinor > 0) || !(newMinor > oldMinor)) return null;

  const startMs = current.starts_at.getTime();
  const endMs = current.ends_at.getTime();
  const periodMs = endMs - startMs;
  if (!(periodMs > 0)) return null;
  if (!(endMs > now.getTime())) return null;

  // A clock that reads at or before the period's start (skew between instances)
  // cannot owe more than the whole period: it is read as 1 ms into it. That also
  // keeps the invoice strictly shorter than a full cycle, which is what tells
  // settlement (`isProratedUpgradeInvoice`) it is the remainder of the running
  // period and not a fresh one.
  const at = new Date(Math.max(now.getTime(), startMs + 1));
  const remainingMs = endMs - at.getTime();
  if (!(remainingMs > 0)) return null;
  if (endMs >= computeNextPeriodEnd(at, newPlan).getTime()) return null;

  const period = BigInt(periodMs);
  const remaining = BigInt(remainingMs);
  const creditMinor = divideHalfUp(BigInt(oldMinor) * remaining, period);
  const chargeMinor = divideHalfUp(BigInt(newMinor) * remaining, period);
  // Rounded once, on the difference, so credit and charge never round apart.
  const amountMinor = divideHalfUp(
    BigInt(newMinor - oldMinor) * remaining,
    period,
  );
  if (!(amountMinor > 0)) return null;

  return {
    amountMinor,
    chargeMinor,
    creditMinor,
    remainingMs,
    periodMs,
    periodStart: at,
    periodEnd: current.ends_at,
  };
}

/**
 * Monthly -> Yearly upgrade: credit for the unused month, fresh annual cycle.
 *
 * The two plans do not share a cycle, so the running month cannot be continued.
 * Instead the unused part of what was paid for the current month is CREDITED
 * against the new annual price, and the annual cycle starts when the payment is
 * confirmed (`startFreshPeriod`), renewing 12 months later:
 *
 *   credit = oldPrice * remaining / periodLength
 *   due    = newPrice - credit
 *
 * Same integer/BigInt/half-up arithmetic as the same-cycle proration. Only the
 * strict MONTHLY -> YEARLY pair is credited; every other cycle change keeps the
 * previous full-price behaviour. `null` = no credit (not ACTIVE, free current
 * plan, period over, nothing to credit, or a credit that would swallow the whole
 * annual price).
 */
export interface CycleChangeCredit {
  /** What the clinic pays now: the annual price minus the credit, in minor units. */
  amountMinor: number;
  /** The new plan's full annual price. */
  chargeMinor: number;
  /** The unused part of the current month, credited. */
  creditMinor: number;
  remainingMs: number;
  periodMs: number;
  /** The quote instant. The invoice is issued for `[periodStart, periodStart + 1 year)`. */
  periodStart: Date;
  periodEnd: Date;
  /** The end of the monthly period the credit was valued against. */
  creditedPeriodEnd: Date;
}

/** The one cycle change that is credited rather than charged in full. */
export function isMonthlyToYearly(
  from: Pick<SubscriptionPlan, 'billing_cycle'>,
  to: Pick<SubscriptionPlan, 'billing_cycle'>,
): boolean {
  return (
    from.billing_cycle === BillingCycle.MONTHLY &&
    to.billing_cycle === BillingCycle.YEARLY
  );
}

export function quoteCycleChangeCredit(
  current: UpgradeProrationInput,
  newPlan: SubscriptionPlan,
  now: Date,
): CycleChangeCredit | null {
  if (current.status !== SubscriptionStatus.ACTIVE) return null;
  if (!isMonthlyToYearly(current.plan, newPlan)) return null;

  const oldMinor = toCents(current.plan.price);
  const newMinor = toCents(newPlan.price);
  if (!(oldMinor > 0) || !(newMinor > 0)) return null;

  const startMs = current.starts_at.getTime();
  const endMs = current.ends_at.getTime();
  const periodMs = endMs - startMs;
  if (!(periodMs > 0)) return null;
  if (!(endMs > now.getTime())) return null;

  // Same clamp as the same-cycle proration: a clock at or before the period's
  // start cannot credit more than the whole month.
  const at = new Date(Math.max(now.getTime(), startMs + 1));
  const remainingMs = endMs - at.getTime();
  if (!(remainingMs > 0)) return null;

  const creditMinor = divideHalfUp(
    BigInt(oldMinor) * BigInt(remainingMs),
    BigInt(periodMs),
  );
  if (!(creditMinor > 0)) return null;
  const amountMinor = newMinor - creditMinor;
  // A credit that covers the whole annual price would be a free year (a
  // mispriced plan): no credit, the previous full-price behaviour.
  if (!(amountMinor > 0)) return null;

  return {
    amountMinor,
    chargeMinor: newMinor,
    creditMinor,
    remainingMs,
    periodMs,
    periodStart: at,
    periodEnd: computeNextPeriodEnd(at, newPlan),
    creditedPeriodEnd: current.ends_at,
  };
}

/**
 * Whether an UPGRADE invoice is a credited Monthly -> Yearly quote. Derived from
 * what the invoice persists, no extra column: a full annual period (so not a
 * prorated remainder) for a YEARLY plan, billed BELOW that plan's price.
 */
export function isCreditedCycleChangeInvoice(
  invoice: { amount: string | number; period_start: Date; period_end: Date },
  plan: SubscriptionPlan,
): boolean {
  if (plan.billing_cycle !== BillingCycle.YEARLY) return false;
  if (
    invoice.period_end.getTime() !==
    computeNextPeriodEnd(invoice.period_start, plan).getTime()
  ) {
    return false;
  }
  return toCents(invoice.amount) < toCents(plan.price);
}

/**
 * Whether the credit a Monthly -> Yearly invoice was priced with is still backed
 * by the subscription as it is NOW: re-running the quote at the instant it was
 * issued (`period_start`) against the current subscription must give the exact
 * amount on the invoice. A renewal, a lapse or a plan change since the quote
 * changes the result, and so does a monthly period that is already over — the
 * credited time has then been used.
 */
export function creditedQuoteIsCurrent(
  invoice: { amount: string | number; period_start: Date },
  subscription: UpgradeProrationInput,
  plan: SubscriptionPlan,
  now: Date,
): boolean {
  if (!(subscription.ends_at.getTime() > now.getTime())) return false;
  const quote = quoteCycleChangeCredit(
    subscription,
    plan,
    invoice.period_start,
  );
  return quote !== null && quote.amountMinor === toCents(invoice.amount);
}

/**
 * Whether an UPGRADE invoice bills the REMAINDER of the running period (prorated)
 * rather than a fresh full cycle. Derived from what the invoice itself persists —
 * a fresh upgrade invoice always ends exactly one cycle of its plan after it
 * starts; a prorated one ends at the unchanged renewal date, strictly before that
 * (`quoteUpgradeProration` refuses to issue it otherwise). No extra column.
 */
export function isProratedUpgradeInvoice(
  invoice: { period_start: Date; period_end: Date },
  plan: SubscriptionPlan,
): boolean {
  return (
    invoice.period_end.getTime() <
    computeNextPeriodEnd(invoice.period_start, plan).getTime()
  );
}

/**
 * Whether a prorated upgrade invoice still belongs to the period the subscription
 * is in: ACTIVE, still on the `ends_at` the quote was priced against, and not yet
 * over. A payment for a quote that no longer holds must not be applied (the plan
 * would run for free on a period nobody priced) — it is booked and flagged.
 */
export function proratedQuoteIsCurrent(
  invoice: { period_end: Date },
  subscription: { status: SubscriptionStatus; ends_at: Date },
  now: Date,
): boolean {
  return (
    subscription.status === SubscriptionStatus.ACTIVE &&
    subscription.ends_at.getTime() === invoice.period_end.getTime() &&
    subscription.ends_at.getTime() > now.getTime()
  );
}

/** The `unappliedReason` of a captured payment whose prorated quote no longer holds. */
export const UPGRADE_QUOTE_STALE_REASON = 'upgrade_period_stale';

/** How long an unpaid prorated quote is handed back on a repeated request before it is re-priced. */
export const UPGRADE_QUOTE_REUSE_MS = 15 * 60_000;

/**
 * Refuses to START a payment for an UPGRADE invoice whose prorated quote no longer
 * holds (the subscription renewed, lapsed or moved on since it was issued), so no
 * money is taken that settlement would then have to leave unapplied. Anything else
 * (not an upgrade, not prorated, still current) passes. The clinic asks for the
 * upgrade again and gets a freshly priced quote.
 */
export async function assertProratedQuoteCurrent(
  manager: EntityManager,
  invoice: Pick<
    SubscriptionInvoice,
    | 'kind'
    | 'target_plan_id'
    | 'period_start'
    | 'period_end'
    | 'amount'
    | 'subscription_id'
  >,
  subscription: { status: SubscriptionStatus; ends_at: Date },
  now: Date = new Date(),
): Promise<void> {
  if (invoice.kind !== 'UPGRADE' || !invoice.target_plan_id) return;
  const plan = await manager
    .getRepository(SubscriptionPlan)
    .findOne({ where: { id: invoice.target_plan_id } });
  if (!plan) return;
  if (isProratedUpgradeInvoice(invoice, plan)) {
    if (proratedQuoteIsCurrent(invoice, subscription, now)) return;
  } else if (isCreditedCycleChangeInvoice(invoice, plan)) {
    // The credit is valued against the subscription's current plan and period:
    // read them (the callers load the subscription without its plan).
    const withPlan = await manager.getRepository(Subscription).findOne({
      where: { id: invoice.subscription_id },
      relations: { plan: true },
    });
    if (
      withPlan?.plan &&
      creditedQuoteIsCurrent(invoice, withPlan, plan, now)
    ) {
      return;
    }
  } else {
    return;
  }
  throw new AppError(ErrorCode.CONFLICT, {
    message:
      'This upgrade quote is out of date — request the upgrade again to get the current price',
    publicContext: { reason: UPGRADE_QUOTE_STALE_REASON },
  });
}
