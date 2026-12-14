import { BillingCycle, CustomCycleUnit, SubscriptionStatus } from '../../entities/enums';

import { computeNextPeriodEnd } from './subscription-period.util';
import {
  creditedQuoteIsCurrent,
  isCreditedCycleChangeInvoice,
  isProratedUpgradeInvoice,
  quoteCycleChangeCredit,
  proratedQuoteIsCurrent,
  quoteUpgradeProration,
  sameBillingCycle,
} from './upgrade-proration';

const DAY = 86_400_000;
const HOUR = 3_600_000;

const plan = (over: Record<string, unknown> = {}) =>
  ({
    id: 'p',
    price: '100.00',
    billing_cycle: BillingCycle.MONTHLY,
    custom_cycle_value: null,
    custom_cycle_unit: null,
    ...over,
  }) as any;

/** A 30-day custom (DAY) cycle: every period is exactly 30 × 24h, so the maths is checkable by hand. */
const thirtyDay = (price: string) =>
  plan({
    price,
    billing_cycle: BillingCycle.CUSTOM,
    custom_cycle_value: 30,
    custom_cycle_unit: CustomCycleUnit.DAY,
  });

const sub = (
  starts: Date,
  ends: Date,
  over: Record<string, unknown> = {},
) => ({
  status: SubscriptionStatus.ACTIVE,
  starts_at: starts,
  ends_at: ends,
  plan: thirtyDay('100.00'),
  ...over,
});

const START = new Date('2026-12-01T09:00:00.000Z');
const END = new Date(START.getTime() + 30 * DAY);

describe('quoteUpgradeProration', () => {
  const silver = thirtyDay('200.00');

  it('mid-cycle: 100 -> 200 with 15 of 30 days left owes 50.00 and keeps the renewal date', () => {
    const now = new Date(START.getTime() + 15 * DAY);
    const q = quoteUpgradeProration(sub(START, END), silver, now)!;
    expect(q.amountMinor).toBe(5000);
    expect(q.creditMinor).toBe(5000); // unused half of the 100 already paid
    expect(q.chargeMinor).toBe(10000); // the new plan for the same half
    expect(q.periodEnd).toBe(END); // the renewal date is not moved
    expect(q.periodStart.getTime()).toBe(now.getTime());
    expect(q.remainingMs).toBe(15 * DAY);
  });

  it('one day before the period ends: pays 1/30 of the difference (3.33), never the full price', () => {
    const now = new Date(END.getTime() - DAY);
    const q = quoteUpgradeProration(sub(START, END), silver, now)!;
    expect(q.amountMinor).toBe(333); // 10000 / 30 = 333.33 -> 333
  });

  it('on the very first day: (almost) the whole difference, still not the full new price', () => {
    const now = new Date(START.getTime() + 1000);
    const q = quoteUpgradeProration(sub(START, END), silver, now)!;
    expect(q.amountMinor).toBe(10000); // 100.00 difference
    expect(q.amountMinor).toBeLessThan(20000);
    expect(q.periodEnd).toBe(END);
  });

  it('at the exact start instant the whole difference is owed and the period is preserved', () => {
    const q = quoteUpgradeProration(sub(START, END), silver, START)!;
    expect(q.amountMinor).toBe(10000);
    // read as 1 ms into the period, so it stays recognisably prorated
    expect(q.remainingMs).toBe(q.periodMs - 1);
    expect(
      isProratedUpgradeInvoice(
        { period_start: q.periodStart, period_end: q.periodEnd },
        silver,
      ),
    ).toBe(true);
  });

  it('a clock before the period began cannot owe more than the whole period', () => {
    const q = quoteUpgradeProration(
      sub(START, END),
      silver,
      new Date(START.getTime() - 3 * DAY),
    )!;
    expect(q.remainingMs).toBe(q.periodMs - 1);
    expect(q.amountMinor).toBe(10000);
  });

  it('rounds half-up on the DIFFERENCE, in whole minor units (no float drift)', () => {
    // 0.10 + 0.20 style prices that break float maths: 19.99 -> 29.99 over 1/3 of the period.
    const q = quoteUpgradeProration(
      sub(START, END, { plan: thirtyDay('19.99') }),
      thirtyDay('29.99'),
      new Date(START.getTime() + 20 * DAY),
    )!;
    // diff 1000 minor * 10/30 = 333.33 -> 333
    expect(q.amountMinor).toBe(333);
    expect(Number.isInteger(q.amountMinor)).toBe(true);
    // half exactly: 1 minor unit of difference over half the period = 0.5 -> 1
    const half = quoteUpgradeProration(
      sub(START, END, { plan: thirtyDay('100.00') }),
      thirtyDay('100.01'),
      new Date(START.getTime() + 15 * DAY),
    )!;
    expect(half.amountMinor).toBe(1);
  });

  it('calendar MONTHLY plans: a 28-day February period is measured against its own length', () => {
    const feb = new Date('2027-02-01T00:00:00.000Z');
    const mar = computeNextPeriodEnd(feb, plan());
    expect(mar.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    const now = new Date(feb.getTime() + 14 * DAY); // half of the 28 days
    const q = quoteUpgradeProration(
      sub(feb, mar, { plan: plan({ price: '100.00' }) }),
      plan({ price: '200.00' }),
      now,
    )!;
    expect(q.amountMinor).toBe(5000);
    expect(q.periodEnd).toBe(mar);
  });

  it('is time-zone independent: the same instant gives the same amount whatever offset it was written in', () => {
    // 2026-12-16 00:00 in Riyadh (UTC+3) == 2026-12-15T21:00Z
    const riyadhMidnight = new Date('2026-12-16T00:00:00+03:00');
    const utc = new Date('2026-12-15T21:00:00.000Z');
    expect(riyadhMidnight.getTime()).toBe(utc.getTime());
    const a = quoteUpgradeProration(sub(START, END), silver, riyadhMidnight)!;
    const b = quoteUpgradeProration(sub(START, END), silver, utc)!;
    expect(a.amountMinor).toBe(b.amountMinor);
    // a one-hour skew moves the amount by one hour's worth, never a day's
    const skewed = quoteUpgradeProration(
      sub(START, END),
      silver,
      new Date(utc.getTime() + HOUR),
    )!;
    expect(Math.abs(a.amountMinor - skewed.amountMinor)).toBeLessThanOrEqual(14);
  });

  describe('not prorated (null => the legacy full price + fresh period)', () => {
    const now = new Date(START.getTime() + 15 * DAY);
    it.each([
      ['TRIAL', SubscriptionStatus.TRIAL],
      ['PAST_DUE', SubscriptionStatus.PAST_DUE],
      ['GRACE_EXPIRED', SubscriptionStatus.GRACE_EXPIRED],
      ['PENDING_PAYMENT', SubscriptionStatus.PENDING_PAYMENT],
      ['SUSPENDED', SubscriptionStatus.SUSPENDED],
    ])('status %s', (_l, status) => {
      expect(
        quoteUpgradeProration(sub(START, END, { status }), silver, now),
      ).toBeNull();
    });

    it('the current plan is free (nothing was paid for this period)', () => {
      expect(
        quoteUpgradeProration(
          sub(START, END, { plan: thirtyDay('0.00') }),
          silver,
          now,
        ),
      ).toBeNull();
    });

    it('the period already ended', () => {
      expect(
        quoteUpgradeProration(
          sub(START, END),
          silver,
          new Date(END.getTime() + 1),
        ),
      ).toBeNull();
      expect(quoteUpgradeProration(sub(START, END), silver, END)).toBeNull();
    });

    it('the new plan is not dearer', () => {
      expect(
        quoteUpgradeProration(sub(START, END), thirtyDay('100.00'), now),
      ).toBeNull();
      expect(
        quoteUpgradeProration(sub(START, END), thirtyDay('50.00'), now),
      ).toBeNull();
    });

    it('a different billing cycle', () => {
      expect(
        quoteUpgradeProration(
          sub(START, END),
          plan({ price: '1000.00', billing_cycle: BillingCycle.YEARLY }),
          now,
        ),
      ).toBeNull();
    });

    it('a degenerate period (end not after start)', () => {
      expect(quoteUpgradeProration(sub(END, START), silver, now)).toBeNull();
    });

    it('the difference rounds to nothing (seconds left on a tiny price gap)', () => {
      expect(
        quoteUpgradeProration(
          sub(START, END, { plan: thirtyDay('100.00') }),
          thirtyDay('100.01'),
          new Date(END.getTime() - 1000),
        ),
      ).toBeNull();
    });
  });
});

describe('sameBillingCycle', () => {
  it('compares CUSTOM length and unit, ignores them for MONTHLY/YEARLY', () => {
    expect(sameBillingCycle(plan(), plan())).toBe(true);
    expect(
      sameBillingCycle(plan(), plan({ billing_cycle: BillingCycle.YEARLY })),
    ).toBe(false);
    expect(sameBillingCycle(thirtyDay('1'), thirtyDay('2'))).toBe(true);
    expect(
      sameBillingCycle(
        thirtyDay('1'),
        plan({
          billing_cycle: BillingCycle.CUSTOM,
          custom_cycle_value: 3,
          custom_cycle_unit: CustomCycleUnit.MONTH,
        }),
      ),
    ).toBe(false);
  });
});

describe('isProratedUpgradeInvoice', () => {
  const silver = thirtyDay('200.00');
  it('a prorated invoice ends before one full cycle from its start; a fresh one ends exactly one cycle after', () => {
    const start = new Date(START.getTime() + 15 * DAY);
    expect(
      isProratedUpgradeInvoice({ period_start: start, period_end: END }, silver),
    ).toBe(true);
    expect(
      isProratedUpgradeInvoice(
        { period_start: start, period_end: computeNextPeriodEnd(start, silver) },
        silver,
      ),
    ).toBe(false);
  });

  it('what quoteUpgradeProration issues is always recognised as prorated', () => {
    for (const dayOffset of [0.001, 1, 7, 15, 29, 29.99]) {
      const now = new Date(START.getTime() + dayOffset * DAY);
      const q = quoteUpgradeProration(sub(START, END), silver, now);
      if (!q) continue;
      expect(
        isProratedUpgradeInvoice(
          { period_start: q.periodStart, period_end: q.periodEnd },
          silver,
        ),
      ).toBe(true);
    }
  });
});

describe('proratedQuoteIsCurrent', () => {
  const inv = { period_end: END };
  const now = new Date(START.getTime() + 15 * DAY);
  it('holds only for an ACTIVE subscription still on the quoted ends_at and not yet over', () => {
    expect(
      proratedQuoteIsCurrent(
        inv,
        { status: SubscriptionStatus.ACTIVE, ends_at: END },
        now,
      ),
    ).toBe(true);
  });
  it.each([
    ['renewed (ends_at moved)', { status: SubscriptionStatus.ACTIVE, ends_at: new Date(END.getTime() + 30 * DAY) }],
    ['past due', { status: SubscriptionStatus.PAST_DUE, ends_at: END }],
    ['cancelled', { status: SubscriptionStatus.CANCELLED, ends_at: END }],
  ])('does not hold once %s', (_l, subscription) => {
    expect(proratedQuoteIsCurrent(inv, subscription as any, now)).toBe(false);
  });
  it('does not hold once the period is over', () => {
    expect(
      proratedQuoteIsCurrent(
        inv,
        { status: SubscriptionStatus.ACTIVE, ends_at: END },
        new Date(END.getTime() + 1),
      ),
    ).toBe(false);
  });
});

describe('quoteCycleChangeCredit (Monthly -> Yearly)', () => {
  // A real MONTHLY period: Dec 1 09:00 -> Jan 1 09:00 = 31 days.
  const M_START = new Date('2026-12-01T09:00:00.000Z');
  const M_END = new Date('2027-01-01T09:00:00.000Z');
  const monthly = plan({ price: '100.00', billing_cycle: BillingCycle.MONTHLY });
  const yearly = plan({ id: 'y', price: '1000.00', billing_cycle: BillingCycle.YEARLY });
  const msub = (over: Record<string, unknown> = {}) =>
    sub(M_START, M_END, { plan: monthly, ...over });
  const at = (days: number) => new Date(M_START.getTime() + days * DAY);

  it('credits the unused month and starts a fresh annual period at the quote instant', () => {
    // 31-day month, 15.5 days used => 15.5 of 31 left = half the month
    const now = new Date(M_START.getTime() + 15.5 * DAY);
    const q = quoteCycleChangeCredit(msub(), yearly, now)!;
    expect(q.creditMinor).toBe(5000);
    expect(q.chargeMinor).toBe(100000);
    expect(q.amountMinor).toBe(95000);
    expect(q.periodStart.getTime()).toBe(now.getTime());
    expect(q.periodEnd.toISOString()).toBe('2027-12-16T21:00:00.000Z');
    expect(q.periodEnd.getTime()).toBe(computeNextPeriodEnd(now, yearly).getTime());
    expect(q.creditedPeriodEnd).toBe(M_END);
  });

  it('one day before the month ends: a 1/31 credit', () => {
    const q = quoteCycleChangeCredit(msub(), yearly, at(30))!;
    expect(q.creditMinor).toBe(323); // 10000 / 31 = 322.58 -> 323
    expect(q.amountMinor).toBe(100000 - 323);
  });

  it('first instant of the month: (almost) the whole month is credited', () => {
    const q = quoteCycleChangeCredit(msub(), yearly, M_START)!;
    expect(q.creditMinor).toBe(10000);
    expect(q.amountMinor).toBe(90000);
    expect(q.periodStart.getTime()).toBe(M_START.getTime() + 1);
  });

  it('half-up rounding on the credit, integer minor units', () => {
    const odd = plan({ price: '99.99', billing_cycle: BillingCycle.MONTHLY });
    const q = quoteCycleChangeCredit(msub({ plan: odd }), yearly, at(10))!;
    // 9999 * 21/31 = 6773.516... -> 6774
    expect(q.creditMinor).toBe(6774);
    expect(Number.isInteger(q.amountMinor)).toBe(true);
    expect(q.amountMinor).toBe(100000 - 6774);
  });

  it('time zones do not matter: the same instant written in +03:00 gives the same credit', () => {
    const utc = quoteCycleChangeCredit(msub(), yearly, new Date('2026-12-10T21:00:00Z'))!;
    const riyadh = quoteCycleChangeCredit(msub(), yearly, new Date('2026-12-11T00:00:00+03:00'))!;
    expect(riyadh).toEqual(utc);
  });

  it.each([
    ['not ACTIVE (trial)', msub({ status: SubscriptionStatus.TRIAL }), yearly, at(5)],
    ['past due', msub({ status: SubscriptionStatus.PAST_DUE }), yearly, at(5)],
    ['free current plan', msub({ plan: plan({ price: '0.00' }) }), yearly, at(5)],
    ['month already over', msub(), yearly, new Date(M_END.getTime() + 1)],
    ['monthly -> monthly (handled by proration)', msub(), plan({ price: '200.00' }), at(5)],
    ['yearly -> monthly', msub({ plan: yearly }), plan({ price: '2000.00' }), at(5)],
    ['monthly -> custom', msub(), thirtyDay('900.00'), at(5)],
    ['credit swallows the annual price', msub({ plan: plan({ price: '2000.00' }) }), yearly, at(1)],
  ])('no credit: %s', (_label, current, target, now) => {
    expect(quoteCycleChangeCredit(current as any, target, now as Date)).toBeNull();
  });

  describe('isCreditedCycleChangeInvoice / creditedQuoteIsCurrent', () => {
    const now = at(10);
    const q = quoteCycleChangeCredit(msub(), yearly, now)!;
    const inv = {
      amount: (q.amountMinor / 100).toFixed(2),
      period_start: q.periodStart,
      period_end: q.periodEnd,
    };

    it('recognises the credited invoice from what it persists', () => {
      expect(isCreditedCycleChangeInvoice(inv, yearly)).toBe(true);
      expect(isProratedUpgradeInvoice(inv, yearly)).toBe(false);
      // a full-price annual quote is not credited
      expect(isCreditedCycleChangeInvoice({ ...inv, amount: '1000.00' }, yearly)).toBe(false);
      // a monthly target is never a credited invoice
      expect(isCreditedCycleChangeInvoice(inv, monthly)).toBe(false);
    });

    it('holds while the same month is running, even when paid later in it', () => {
      expect(creditedQuoteIsCurrent(inv, msub(), yearly, now)).toBe(true);
      expect(creditedQuoteIsCurrent(inv, msub(), yearly, at(20))).toBe(true);
    });

    it('is stale once the month ran out, renewed, lapsed, or the plan changed', () => {
      expect(creditedQuoteIsCurrent(inv, msub(), yearly, M_END)).toBe(false);
      const renewed = sub(M_END, new Date('2027-02-01T09:00:00.000Z'), { plan: monthly });
      expect(creditedQuoteIsCurrent(inv, renewed, yearly, at(20))).toBe(false);
      expect(
        creditedQuoteIsCurrent(inv, msub({ status: SubscriptionStatus.PAST_DUE }), yearly, at(20)),
      ).toBe(false);
      expect(
        creditedQuoteIsCurrent(inv, msub({ plan: plan({ price: '150.00' }) }), yearly, at(20)),
      ).toBe(false);
    });
  });
});
