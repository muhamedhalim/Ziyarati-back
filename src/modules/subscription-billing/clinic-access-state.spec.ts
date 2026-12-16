import { SubscriptionStatus } from '../../entities/enums';

import { deriveClinicAccessState } from './clinic-access-state';
import { AccessSource } from '../entitlements/tenant-access-decision';

const NOW = new Date('2026-11-11T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const derive = (
  decision: Parameters<typeof deriveClinicAccessState>[0]['decision'],
  extra: Partial<Parameters<typeof deriveClinicAccessState>[0]> = {},
) =>
  deriveClinicAccessState({
    decision,
    trialWindow: null,
    currentSubscriptionStatus: null,
    graceDays: 14,
    now: NOW,
    ...extra,
  });

describe('deriveClinicAccessState', () => {
  it('a clinic that is not in good standing is not_approved — not a billing state', () => {
    const s = derive({
      allowed: false,
      source: AccessSource.DENIED,
      tenantBlock: { approvalStatus: 'PENDING_VERIFICATION', isActive: true },
    });
    expect(s).toMatchObject({ state: 'not_approved', hasAccess: false });
  });

  it('platform FREE mode', () => {
    expect(
      derive({ allowed: true, source: AccessSource.PLATFORM_FREE_MODE }),
    ).toMatchObject({ state: 'free_mode', hasAccess: true, expiresAt: null });
  });

  it('an admin free-access grant carries its end', () => {
    expect(
      derive({
        allowed: true,
        source: AccessSource.ADMIN_FREE_ACCESS,
        expiresAt: at(5),
      }),
    ).toMatchObject({
      state: 'free_access',
      hasAccess: true,
      expiresAt: at(5).toISOString(),
    });
  });

  it('a running trial carries its end', () => {
    const s = derive(
      { allowed: true, source: AccessSource.TENANT_TRIAL, expiresAt: at(3) },
      { trialWindow: { endsAt: at(3) } },
    );
    expect(s).toMatchObject({
      state: 'trial',
      hasAccess: true,
      expiresAt: at(3).toISOString(),
      trialEndsAt: at(3).toISOString(),
    });
  });

  it('a current paid subscription is active', () => {
    expect(
      derive({
        allowed: true,
        source: AccessSource.ACTIVE_SUBSCRIPTION,
        expiresAt: at(20),
      }),
    ).toMatchObject({ state: 'active', graceEndsAt: null });
  });

  it('a paid subscription past its end but inside grace is grace — with the date the lock starts', () => {
    const s = derive({
      allowed: true,
      source: AccessSource.ACTIVE_SUBSCRIPTION,
      expiresAt: at(-2),
    });
    expect(s).toMatchObject({ state: 'grace', hasAccess: true });
    expect(s.graceEndsAt).toBe(at(12).toISOString()); // ended 2d ago + 14d
  });

  it('a lapsed paid subscription is lapsed — even though a trial window also ended', () => {
    expect(
      derive(
        { allowed: false, source: AccessSource.DENIED, lapsed: true },
        {
          trialWindow: { endsAt: at(-30) },
          currentSubscriptionStatus: SubscriptionStatus.GRACE_EXPIRED,
        },
      ),
    ).toMatchObject({ state: 'lapsed', hasAccess: false });
  });

  it('a spent trial with nothing bought is trial_ended', () => {
    expect(
      derive(
        { allowed: false, source: AccessSource.DENIED },
        { trialWindow: { endsAt: at(-1) } },
      ),
    ).toMatchObject({ state: 'trial_ended', hasAccess: false });
  });

  it('a spent trial and an unpaid first checkout is still trial_ended', () => {
    expect(
      derive(
        { allowed: false, source: AccessSource.DENIED },
        {
          trialWindow: { endsAt: at(-1) },
          currentSubscriptionStatus: SubscriptionStatus.PENDING_PAYMENT,
        },
      ),
    ).toMatchObject({ state: 'trial_ended' });
  });

  it('a cancelled subscription is no_subscription, not trial_ended', () => {
    expect(
      derive(
        { allowed: false, source: AccessSource.DENIED },
        {
          trialWindow: { endsAt: at(-30) },
          currentSubscriptionStatus: SubscriptionStatus.CANCELLED,
        },
      ),
    ).toMatchObject({ state: 'no_subscription', hasAccess: false });
  });

  it('a clinic that never had a window or a subscription is no_subscription', () => {
    expect(
      derive({ allowed: false, source: AccessSource.DENIED }),
    ).toMatchObject({ state: 'no_subscription' });
  });
});
