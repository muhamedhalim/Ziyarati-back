import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { BillingCycle, CustomCycleUnit } from '../../entities/enums';

/**
 * Spec 014 (Clinic Platform Completion) — T080 (US5, FR-B003). Extracted
 * from `SubscriptionService`'s own (previously private) `computeEnds` —
 * MONTHLY/YEARLY/CUSTOM cycle arithmetic, unchanged, so `RenewalService`'s
 * period-N+1 boundary and `SubscriptionService`'s trial→paid/plan-change
 * boundary are computed by the exact same rule. Two independent
 * implementations of "add one billing cycle" is exactly how periods end up
 * with a gap or an overlap between them.
 *
 * UTC month/year arithmetic (`setUTCMonth`/`setUTCFullYear`) rather than
 * fixed-day-count math, so a monthly cycle starting on the 31st correctly
 * rolls to the last day of a shorter month instead of drifting.
 */
/**
 * FIN-009 — add whole months in UTC, CLAMPING to the last day of the target
 * month. `setUTCMonth(+1)` on Jan 31 overflows to Mar 3, which silently
 * lengthened the period (and the doc comment above promised the clamp).
 * Mutates and returns `date`.
 */
function addUtcMonthsClamped(date: Date, months: number): Date {
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
  ).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

export function computeNextPeriodEnd(
  start: Date,
  plan: SubscriptionPlan,
): Date {
  const end = new Date(start);
  switch (plan.billing_cycle) {
    case BillingCycle.YEARLY:
      addUtcMonthsClamped(end, 12);
      break;
    case BillingCycle.CUSTOM: {
      // Both columns are required together at the DTO level; a plan with
      // billing_cycle CUSTOM but no duration is malformed data, not a
      // normal case — fall back to monthly rather than a no-op end date.
      const value = plan.custom_cycle_value ?? 1;
      switch (plan.custom_cycle_unit) {
        case CustomCycleUnit.DAY:
          end.setUTCDate(end.getUTCDate() + value);
          break;
        case CustomCycleUnit.YEAR:
          addUtcMonthsClamped(end, 12 * value);
          break;
        case CustomCycleUnit.MONTH:
        default:
          addUtcMonthsClamped(end, value);
          break;
      }
      break;
    }
    case BillingCycle.MONTHLY:
    default:
      addUtcMonthsClamped(end, 1);
      break;
  }
  return end;
}

/**
 * SQL for a plan's price per MONTH, for reporting (MRR, "contracted monthly
 * value"). Same cycle rules as `computeNextPeriodEnd`: MONTHLY = 1 month,
 * YEARLY = 12, CUSTOM = `custom_cycle_value` of `custom_cycle_unit` (a day is
 * 1/30.4375 of a month — 365.25 / 12). A CUSTOM plan without a duration is
 * treated as monthly, exactly like the period arithmetic above.
 *
 * Every report used to `CASE billing_cycle WHEN 'MONTHLY' … WHEN 'YEARLY' …
 * ELSE 0`, so a 3- or 6-month plan added NOTHING to MRR. `alias` is the
 * `subscription_plans` table alias in the caller's query (a trusted literal).
 */
export function planMonthlyPriceSql(alias: string): string {
  const value = `NULLIF(${alias}.custom_cycle_value, 0)`;
  return `(CASE ${alias}.billing_cycle
    WHEN 'MONTHLY' THEN ${alias}.price
    WHEN 'YEARLY' THEN ${alias}.price / 12
    WHEN 'CUSTOM' THEN CASE ${alias}.custom_cycle_unit
      WHEN 'YEAR' THEN ${alias}.price / (12 * COALESCE(${value}, 1))
      WHEN 'DAY' THEN ${alias}.price * 30.4375 / COALESCE(${value}, 30.4375)
      ELSE ${alias}.price / COALESCE(${value}, 1)
    END
    ELSE 0
  END)`;
}
