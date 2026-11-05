import { SubscriptionStatus as S } from '../../entities/enums';
import {
  DEFAULT_SUBSCRIPTION_GRACE_DAYS,
  effectiveSubscriptionStatus,
  endsWithoutRenewal,
  graceEndsAtOf,
  graceStartOf,
  resolveGraceDays,
} from './subscription-status';

const NOW = new Date('2026-10-25T12:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

describe('effectiveSubscriptionStatus', () => {
  const sub = (
    status: S,
    ends: Date,
    grace?: Date | null,
    autoRenew?: boolean,
  ) => ({
    status,
    ends_at: ends,
    grace_started_at: grace ?? null,
    ...(autoRenew === undefined ? {} : { auto_renew: autoRenew }),
  });

  it.each([
    [S.CANCELLED, days(-30)],
    [S.SUSPENDED, days(-30)],
    [S.GRACE_EXPIRED, days(-30)],
    [S.PENDING_PAYMENT, days(-30)],
    [S.PENDING_PAYMENT, days(30)],
  ])('%s passes through unchanged regardless of dates', (status, ends) => {
    expect(effectiveSubscriptionStatus(sub(status, ends), 14, NOW)).toBe(status);
  });

  it.each([S.ACTIVE, S.TRIAL])('%s before ends_at stays unchanged', (status) => {
    expect(effectiveSubscriptionStatus(sub(status, days(1)), 14, NOW)).toBe(status);
  });

  it('a renewing ACTIVE row past ends_at reads as PAST_DUE', () => {
    expect(effectiveSubscriptionStatus(sub(S.ACTIVE, days(-1)), 14, NOW)).toBe(S.PAST_DUE);
    expect(effectiveSubscriptionStatus(sub(S.ACTIVE, days(-1), null, true), 14, NOW)).toBe(S.PAST_DUE);
  });

  it('PAST_DUE inside the grace window stays PAST_DUE', () => {
    expect(effectiveSubscriptionStatus(sub(S.PAST_DUE, days(-10), days(-9)), 14, NOW)).toBe(S.PAST_DUE);
  });

  it('PAST_DUE whose grace window (from ends_at) has elapsed reads as GRACE_EXPIRED', () => {
    expect(effectiveSubscriptionStatus(sub(S.PAST_DUE, days(-30), days(-15)), 14, NOW)).toBe(S.GRACE_EXPIRED);
  });

  it('PAST_DUE exactly at the grace boundary is not yet expired', () => {
    expect(effectiveSubscriptionStatus(sub(S.PAST_DUE, days(-14), days(-14)), 14, NOW)).toBe(S.PAST_DUE);
  });

  it('honours a different grace length', () => {
    const s = sub(S.PAST_DUE, days(-5), days(-5));
    expect(effectiveSubscriptionStatus(s, 3, NOW)).toBe(S.GRACE_EXPIRED);
    expect(effectiveSubscriptionStatus(s, 7, NOW)).toBe(S.PAST_DUE);
  });

  describe('grace is measured from ends_at (BAO-07)', () => {
    it('a late sweep stamp does not stretch the window', () => {
      // Term ended 20 days ago, but the sweep only stamped grace 2 days ago.
      const s = sub(S.PAST_DUE, days(-20), days(-2));
      expect(effectiveSubscriptionStatus(s, 14, NOW)).toBe(S.GRACE_EXPIRED);
    });

    it('PAST_DUE with no stamp at all still counts from ends_at', () => {
      expect(effectiveSubscriptionStatus(sub(S.PAST_DUE, days(-90)), 14, NOW)).toBe(S.GRACE_EXPIRED);
      expect(effectiveSubscriptionStatus(sub(S.PAST_DUE, days(-3)), 14, NOW)).toBe(S.PAST_DUE);
    });

    it('an unswept ACTIVE row reaches GRACE_EXPIRED on its own, with the sweep down', () => {
      expect(effectiveSubscriptionStatus(sub(S.ACTIVE, days(-14), null, true), 14, NOW)).toBe(S.PAST_DUE);
      expect(
        effectiveSubscriptionStatus(sub(S.ACTIVE, new Date(NOW.getTime() - 14 * 86_400_000 - 1), null, true), 14, NOW),
      ).toBe(S.GRACE_EXPIRED);
    });

    it('a stamp EARLIER than ends_at (never expected) cannot shorten the window below it', () => {
      const s = sub(S.PAST_DUE, days(-1), days(-30));
      expect(graceStartOf(s).getTime()).toBe(days(-30).getTime());
      expect(effectiveSubscriptionStatus(s, 14, NOW)).toBe(S.GRACE_EXPIRED);
    });
  });

  describe('non-renewing subscriptions end at ends_at (BAO-02)', () => {
    it.each([S.ACTIVE, S.PAST_DUE, S.GRACE_EXPIRED])(
      '%s with auto-renew off, past ends_at → CANCELLED',
      (status) => {
        expect(effectiveSubscriptionStatus(sub(status, days(-1), days(-1), false), 14, NOW)).toBe(S.CANCELLED);
      },
    );

    it('a TRIAL row past ends_at → CANCELLED, whatever its auto-renew flag', () => {
      expect(effectiveSubscriptionStatus(sub(S.TRIAL, days(-1)), 14, NOW)).toBe(S.CANCELLED);
      expect(effectiveSubscriptionStatus(sub(S.TRIAL, days(-1), null, true), 14, NOW)).toBe(S.CANCELLED);
    });

    it('ends exactly AT ends_at, not a sweep later', () => {
      const endsAt = new Date(NOW.getTime());
      expect(effectiveSubscriptionStatus(sub(S.ACTIVE, endsAt, null, false), 14, new Date(NOW.getTime() - 1))).toBe(S.ACTIVE);
      expect(effectiveSubscriptionStatus(sub(S.ACTIVE, endsAt, null, false), 14, NOW)).toBe(S.CANCELLED);
    });

    it('still ACTIVE for the whole paid period', () => {
      expect(effectiveSubscriptionStatus(sub(S.ACTIVE, days(5), null, false), 14, NOW)).toBe(S.ACTIVE);
      expect(effectiveSubscriptionStatus(sub(S.TRIAL, days(5)), 14, NOW)).toBe(S.TRIAL);
    });

    it('a row without the flag keeps the renewing reading', () => {
      expect(effectiveSubscriptionStatus(sub(S.ACTIVE, days(-1)), 14, NOW)).toBe(S.PAST_DUE);
      expect(effectiveSubscriptionStatus({ status: S.ACTIVE, ends_at: days(-1), auto_renew: null }, 14, NOW)).toBe(S.PAST_DUE);
    });

    it('endsWithoutRenewal', () => {
      expect(endsWithoutRenewal({ status: S.TRIAL })).toBe(true);
      expect(endsWithoutRenewal({ status: S.ACTIVE, auto_renew: false })).toBe(true);
      expect(endsWithoutRenewal({ status: S.ACTIVE, auto_renew: true })).toBe(false);
      expect(endsWithoutRenewal({ status: S.ACTIVE })).toBe(false);
    });
  });
});

describe('grace helpers', () => {
  it('resolveGraceDays reads the setting and defaults to 14', () => {
    const get = jest.fn((_k: string, d?: number) => d);
    expect(resolveGraceDays({ get } as never)).toBe(DEFAULT_SUBSCRIPTION_GRACE_DAYS);
    expect(get).toHaveBeenCalledWith('SUBSCRIPTION_GRACE_DAYS', 14);
    expect(resolveGraceDays({ get: () => 30 } as never)).toBe(30);
  });

  it('graceEndsAtOf adds whole days', () => {
    expect(graceEndsAtOf(NOW, 14).getTime()).toBe(days(14).getTime());
  });
});
