import {
  BillingCycle,
  CustomCycleUnit,
  SubscriptionStatus,
} from '../../entities/enums';
import {
  computeNextPeriodEnd,
  planMonthlyPriceSql,
} from './subscription-period.util';
import {
  effectiveSubscriptionStatus,
  endedForGood,
} from './subscription-status';

/**
 * CUSTOM billing cycles across the whole lifecycle, at the unit level: the
 * period a plan buys, and what the status (and therefore the access gate,
 * which reads `effectiveSubscriptionStatus`) says once that period is over.
 * The real-database version of these scenarios is
 * `test/custom-cycle-subscription.e2e-spec.ts`.
 */
const plan = (p: Record<string, unknown>) => p as never;
const custom = (value: number, unit: CustomCycleUnit = CustomCycleUnit.MONTH) =>
  plan({
    billing_cycle: BillingCycle.CUSTOM,
    custom_cycle_value: value,
    custom_cycle_unit: unit,
  });
const START = new Date('2026-11-18T09:30:00.000Z');
const DAY = 86_400_000;

describe('CUSTOM cycles — the period a plan buys', () => {
  it.each([
    [1, '2026-12-18T09:30:00.000Z'],
    [3, '2027-02-18T09:30:00.000Z'],
    [6, '2027-05-18T09:30:00.000Z'],
    [12, '2027-11-18T09:30:00.000Z'],
  ])('%i month(s) from 2026-11-18 ends on %s', (months, expected) => {
    expect(computeNextPeriodEnd(START, custom(months)).toISOString()).toBe(
      expected,
    );
  });

  it('CUSTOM 1 MONTH = MONTHLY and CUSTOM 12 MONTH = 1 YEAR = YEARLY (never confused with each other)', () => {
    const monthly = computeNextPeriodEnd(
      START,
      plan({ billing_cycle: BillingCycle.MONTHLY }),
    );
    const yearly = computeNextPeriodEnd(
      START,
      plan({ billing_cycle: BillingCycle.YEARLY }),
    );
    expect(computeNextPeriodEnd(START, custom(1))).toEqual(monthly);
    expect(computeNextPeriodEnd(START, custom(12))).toEqual(yearly);
    expect(
      computeNextPeriodEnd(START, custom(1, CustomCycleUnit.YEAR)),
    ).toEqual(yearly);
    // and a 6-month plan is neither
    const six = computeNextPeriodEnd(START, custom(6));
    expect(six).not.toEqual(monthly);
    expect(six).not.toEqual(yearly);
  });

  it('6 months from Aug 31 clamps to Feb 28 (no overflow into March)', () => {
    expect(
      computeNextPeriodEnd(
        new Date('2026-08-31T00:00:00.000Z'),
        custom(6),
      ).toISOString(),
    ).toBe('2027-02-28T00:00:00.000Z');
  });

  it('consecutive 6-month periods chain with no gap and no drift', () => {
    let start = START;
    for (let i = 0; i < 4; i++) start = computeNextPeriodEnd(start, custom(6));
    expect(start.toISOString()).toBe('2028-11-18T09:30:00.000Z');
  });

  it('does not mutate the start date it is given', () => {
    const s = new Date(START);
    computeNextPeriodEnd(s, custom(6));
    expect(s).toEqual(START);
  });
});

describe('CUSTOM cycles — expiry (the access gate reads this status)', () => {
  const GRACE = 14;
  const ends = computeNextPeriodEnd(START, custom(6)); // 2027-05-18
  const sub = (over: Record<string, unknown> = {}) => ({
    status: SubscriptionStatus.ACTIVE,
    ends_at: ends,
    auto_renew: true,
    grace_started_at: null,
    ...over,
  });

  it('ACTIVE throughout the 6 months', () => {
    expect(
      effectiveSubscriptionStatus(sub(), GRACE, new Date(ends.getTime() - 1)),
    ).toBe(SubscriptionStatus.ACTIVE);
  });

  it('PAST_DUE (grace) from the end date, even though the stored status still says ACTIVE', () => {
    expect(effectiveSubscriptionStatus(sub(), GRACE, ends)).toBe(
      SubscriptionStatus.PAST_DUE,
    );
  });

  it('GRACE_EXPIRED (locked) once the grace window has run out — no sweep needed', () => {
    const later = new Date(ends.getTime() + (GRACE + 1) * DAY);
    expect(effectiveSubscriptionStatus(sub(), GRACE, later)).toBe(
      SubscriptionStatus.GRACE_EXPIRED,
    );
  });

  it('a non-renewing 6-month subscription is CANCELLED exactly at its end date (no grace)', () => {
    const s = sub({ auto_renew: false });
    expect(endedForGood(s, ends)).toBe(true);
    expect(effectiveSubscriptionStatus(s, GRACE, ends)).toBe(
      SubscriptionStatus.CANCELLED,
    );
  });

  it('a sweep that ran late cannot stretch the grace window (counted from ends_at)', () => {
    const lateStamp = new Date(ends.getTime() + 10 * DAY);
    const later = new Date(ends.getTime() + (GRACE + 1) * DAY);
    expect(
      effectiveSubscriptionStatus(
        sub({
          status: SubscriptionStatus.PAST_DUE,
          grace_started_at: lateStamp,
        }),
        GRACE,
        later,
      ),
    ).toBe(SubscriptionStatus.GRACE_EXPIRED);
  });
});

describe('planMonthlyPriceSql — reporting never counts a CUSTOM plan as 0', () => {
  const sql = planMonthlyPriceSql('sp');

  it('normalises every cycle, CUSTOM included, against the given alias', () => {
    expect(sql).toContain("WHEN 'MONTHLY' THEN sp.price");
    expect(sql).toContain("WHEN 'YEARLY' THEN sp.price / 12");
    expect(sql).toContain("WHEN 'CUSTOM'");
    expect(sql).toContain('sp.custom_cycle_value');
    // CUSTOM is handled before the catch-all `ELSE 0` (which only an unknown cycle reaches)
    expect(sql.indexOf("WHEN 'CUSTOM'")).toBeLessThan(
      sql.lastIndexOf('ELSE 0'),
    );
  });

  it('guards against a zero duration (no division by zero)', () => {
    expect(sql).toContain('NULLIF(sp.custom_cycle_value, 0)');
  });
});
