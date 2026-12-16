import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';

import { AccessControlService } from './access-control.service';
import { BillingModeService } from './billing-mode.service';
import { FreeAccessOverrideService } from './free-access-override.service';
import { FeatureFlagService, FlagState } from './feature-flag.service';
import { FeatureKey } from '../entitlements/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../entitlements/tenant-access-decision';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { FeatureDefinition } from '../../entities/SaaS-Core/FeatureDefinition';
import { FeaturePlan } from '../../entities/SaaS-Core/FeaturePlan';
import { FeatureFlagSource } from '../../entities/SaaS-Core/FeatureFlag';
import { SubscriptionStatus, TenantApprovalStatus } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import {
  createMockAccessCache,
  createMockAccessPolicyMode,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { AccessCacheService } from './access-cache.service';
import { AccessPolicyModeService } from './access-policy-mode.service';
import { TenantTrialService } from './tenant-trial.service';

/** An authoritative (super-admin) grant for `keys`. */
function granted(...keys: FeatureKey[]): Map<string, FlagState> {
  return new Map(
    keys.map((k) => [
      k,
      {
        granted: true,
        suspended: false,
        source: FeatureFlagSource.PLATFORM_ADMIN,
      },
    ]),
  );
}

describe('AccessControlService', () => {
  let service: AccessControlService;
  let subscriptions: MockRepository;
  let definitions: MockRepository;
  let featurePlans: MockRepository;
  let billingMode: { isPaidMode: jest.Mock };
  let overrides: { getActive: jest.Mock; hasActive: jest.Mock };
  let featureFlags: { getStates: jest.Mock };
  let accessCache: ReturnType<typeof createMockAccessCache>;
  let policyMode: ReturnType<typeof createMockAccessPolicyMode>;
  let tenantTrial: { getActive: jest.Mock; getAccessState: jest.Mock };
  /** The clinic's standing, mutable per test (default: approved + active). */
  let standing: {
    exists: boolean;
    approvalStatus: TenantApprovalStatus | null;
    isActive: boolean;
  };

  const future = new Date(Date.now() + 86_400_000);
  const past = new Date(Date.now() - 86_400_000);
  const longAgo = new Date(Date.now() - 30 * 86_400_000);
  const justNow = new Date(Date.now() - 60_000);

  const activeSub = {
    id: 'sub-1',
    status: SubscriptionStatus.ACTIVE,
    ends_at: future,
    plan: { id: 'plan-1' },
  };

  beforeEach(async () => {
    subscriptions = createMockRepository();
    definitions = createMockRepository();
    featurePlans = createMockRepository();
    billingMode = { isPaidMode: jest.fn() };
    overrides = { getActive: jest.fn(), hasActive: jest.fn() };
    featureFlags = { getStates: jest.fn() };
    accessCache = createMockAccessCache();
    policyMode = createMockAccessPolicyMode();
    // No clinic-level trial unless a test says so (see access-control.tenant-trial.spec.ts).
    standing = {
      exists: true,
      approvalStatus: TenantApprovalStatus.APPROVED,
      isActive: true,
    };
    tenantTrial = {
      getActive: jest.fn().mockResolvedValue(null),
      // The combined read: standing + the same trial `getActive` reports.
      getAccessState: jest.fn(async (...args: unknown[]) => ({
        ...standing,
        trial: await tenantTrial.getActive(...args),
      })),
    };

    // Defaults: nothing configured. Individual tests override.
    definitions.find.mockResolvedValue([]);
    featurePlans.find.mockResolvedValue([]);
    featureFlags.getStates.mockResolvedValue(new Map());
    subscriptions.findOne.mockResolvedValue(null);
    overrides.getActive.mockResolvedValue(null);
    overrides.hasActive.mockResolvedValue(false);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AccessControlService,
        { provide: getRepositoryToken(Subscription), useValue: subscriptions },
        {
          provide: getRepositoryToken(FeatureDefinition),
          useValue: definitions,
        },
        { provide: getRepositoryToken(FeaturePlan), useValue: featurePlans },
        { provide: BillingModeService, useValue: billingMode },
        { provide: FreeAccessOverrideService, useValue: overrides },
        { provide: FeatureFlagService, useValue: featureFlags },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(7) },
        },
        { provide: AccessCacheService, useValue: accessCache },
        { provide: AccessPolicyModeService, useValue: policyMode },
        { provide: TenantTrialService, useValue: tenantTrial },
      ],
    }).compile();
    service = moduleRef.get(AccessControlService);
  });

  afterEach(() => jest.clearAllMocks());

  // ─────────────────────── Tenant-wide precedence ────────────────────────

  describe('precedence chain (tenant-wide)', () => {
    it('FREE mode allows everyone and never reads the subscription', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      const d = await service.resolve('t1');
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.PLATFORM_FREE_MODE);
      expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_PLATFORM_FREE);
      expect(overrides.getActive).not.toHaveBeenCalled();
    });

    it('an active admin free-access grant outranks the paid check', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      overrides.getActive.mockResolvedValue({ ends_at: future });
      const d = await service.resolve('t1');
      expect(d.source).toBe(AccessSource.ADMIN_FREE_ACCESS);
      expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_ADMIN_GRANT);
    });

    // GAP-10 — "suspend" is documented as "blocks the clinic's access"; it used to
    // be outranked by an admin grant or a running trial, so it did nothing.
    describe('a platform SUSPENSION outranks every grant below it (GAP-10)', () => {
      const suspended = { ...activeSub, status: SubscriptionStatus.SUSPENDED };

      it('outranks an active admin free-access grant', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue(suspended);
        overrides.getActive.mockResolvedValue({ ends_at: future });
        const d = await service.resolve('t1');
        expect(d.allowed).toBe(false);
        expect(d.source).toBe(AccessSource.DENIED);
        expect(d.quotaPolicy).toBe(QuotaPolicy.BLOCKED);
        expect(d.reason).toContain('SUSPENDED');
      });

      it('outranks a running clinic trial', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue(suspended);
        tenantTrial.getActive.mockResolvedValue({ endsAt: future });
        const d = await service.resolve('t1');
        expect(d.allowed).toBe(false);
        expect(d.source).toBe(AccessSource.DENIED);
      });

      it('does not apply in FREE mode, where billing is not enforced at all', async () => {
        billingMode.isPaidMode.mockResolvedValue(false);
        subscriptions.findOne.mockResolvedValue(suspended);
        const d = await service.resolve('t1');
        expect(d.source).toBe(AccessSource.PLATFORM_FREE_MODE);
      });

      it('a non-suspended subscription leaves the grant in force', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue(activeSub);
        overrides.getActive.mockResolvedValue({ ends_at: future });
        expect((await service.resolve('t1')).source).toBe(
          AccessSource.ADMIN_FREE_ACCESS,
        );
      });
    });

    it('a usable subscription grants access, carrying plan and quota policy', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      const d = await service.resolve('t1');
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
      expect(d.subscriptionId).toBe('sub-1');
      expect(d.planId).toBe('plan-1');
      expect(d.quotaPolicy).toBe(QuotaPolicy.PLAN_ENFORCED);
    });

    it('denies when paid with no override and no subscription', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      const d = await service.resolve('t1');
      expect(d.allowed).toBe(false);
      expect(d.source).toBe(AccessSource.DENIED);
      expect(d.quotaPolicy).toBe(QuotaPolicy.BLOCKED);
      // A tenant-wide question must never consult per-feature grants — a
      // feature override is not a substitute for a subscription.
      expect(featureFlags.getStates).not.toHaveBeenCalled();
    });

    // FND-031: this used to deny outright — that WAS the "silent lapse" bug.
    it('an ACTIVE subscription past its end date is expired-in-grace, not denied', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({ ...activeSub, ends_at: past });
      const d = await service.resolve('t1');
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
    });

    it('a PAST_DUE subscription within its grace window is fully usable', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.PAST_DUE,
        ends_at: past,
        grace_started_at: justNow,
      });
      expect((await service.resolve('t1')).allowed).toBe(true);
    });

    // Owner decision D2 (2026-11-11): once the grace window has run out the
    // clinic is FULLY locked, like an ended trial. FR-B007d (reads survive
    // grace expiry) no longer applies.
    it('a GRACE_EXPIRED subscription is a FULL lock — reads are denied too (D2)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
        grace_started_at: longAgo,
      });
      const d = await service.resolve('t1');
      expect(d.allowed).toBe(false);
      expect(d.lapsed).toBe(true);
    });

    // Tap migration D2 — a paid subscription whose first payment has not been
    // captured is NOT usable. It is an ADDITION to the not-usable set; the
    // precedence chain around it is unchanged.
    describe('PENDING_PAYMENT (D2)', () => {
      it.each([
        ['future provisional end date', future],
        ['past provisional end date', past],
      ])(
        'is denied with a %s — and is never live-derived into PAST_DUE',
        async (_l, endsAt) => {
          billingMode.isPaidMode.mockResolvedValue(true);
          subscriptions.findOne.mockResolvedValue({
            ...activeSub,
            status: SubscriptionStatus.PENDING_PAYMENT,
            ends_at: endsAt,
          });
          const d = await service.resolve('t1');
          expect(d.allowed).toBe(false);
          expect(d.source).toBe(AccessSource.DENIED);
          expect(d.reason).toContain(SubscriptionStatus.PENDING_PAYMENT);
          expect(d.reason).not.toContain(SubscriptionStatus.PAST_DUE);
        },
      );

      it('FREE mode and an admin free-access grant STILL outrank it (the chain is not re-derived)', async () => {
        subscriptions.findOne.mockResolvedValue({
          ...activeSub,
          status: SubscriptionStatus.PENDING_PAYMENT,
        });
        billingMode.isPaidMode.mockResolvedValue(false);
        expect((await service.resolve('t1')).allowed).toBe(true);

        billingMode.isPaidMode.mockResolvedValue(true);
        overrides.getActive.mockResolvedValue({ ends_at: future });
        expect((await service.resolve('t1')).source).toBe(
          AccessSource.ADMIN_FREE_ACCESS,
        );
      });

      it('a per-feature super-admin grant still admits that one feature', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue({
          ...activeSub,
          status: SubscriptionStatus.PENDING_PAYMENT,
        });
        featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));
        const d = await service.resolve('t1', FeatureKey.WHATSAPP);
        expect(d.allowed).toBe(true);
        expect(d.source).toBe(AccessSource.FEATURE_OVERRIDE);
      });
    });

    describe('a CUSTOM 6-month subscription (the gate reads dates, never the cycle)', () => {
      const sixMonthPlan = {
        id: 'plan-6m',
        billing_cycle: 'CUSTOM',
        custom_cycle_value: 6,
        custom_cycle_unit: 'MONTH',
      };

      it('is usable before its end date', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue({
          ...activeSub,
          plan: sixMonthPlan,
        });
        expect((await service.resolve('t1')).allowed).toBe(true);
      });

      it('is LOCKED once end date + grace have passed, although the stored status still says ACTIVE (sweep never ran)', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue({
          ...activeSub,
          plan: sixMonthPlan,
          // grace is 7 days in this suite's config; the term ended 30 days ago
          ends_at: longAgo,
        });
        const d = await service.resolve('t1');
        expect(d.allowed).toBe(false);
        expect(d.lapsed).toBe(true);
      });

      it('is denied AT its end date when it does not renew (no grace for a clinic that left)', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue({
          ...activeSub,
          plan: sixMonthPlan,
          auto_renew: false,
          ends_at: justNow,
        });
        expect((await service.resolve('t1')).allowed).toBe(false);
      });
    });

    it('CANCELLED remains denied (terminal)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.CANCELLED,
        ends_at: past,
      });
      expect((await service.resolve('t1')).allowed).toBe(false);
    });
  });

  // ────────────────────── Per-feature administrative grant ────────────────

  describe('feature override (super-admin, no subscription)', () => {
    beforeEach(() => billingMode.isPaidMode.mockResolvedValue(true));

    it('grants the toggled capability despite no subscription', async () => {
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));
      const d = await service.resolve('t1', FeatureKey.WHATSAPP);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.FEATURE_OVERRIDE);
      expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_BY_PLAN);
      expect(d.grantedVia).toEqual({ directly: true });
    });

    it('grants the dependency closure so the capability actually works', async () => {
      // The user-facing requirement: "WhatsApp override = enabled → WhatsApp
      // works end-to-end". The inbox reads conversations and customer records,
      // both of which used to return NO_ACTIVE_SUBSCRIPTION.
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));

      for (const dep of [FeatureKey.CONVERSATIONS, FeatureKey.CRM]) {
        const d = await service.resolve('t1', dep);
        expect(d.allowed).toBe(true);
        expect(d.source).toBe(AccessSource.FEATURE_OVERRIDE);
        expect(d.grantedVia).toEqual({
          directly: false,
          viaDependencyOf: FeatureKey.WHATSAPP,
        });
      }
    });

    it('does NOT leak to unrelated capabilities', async () => {
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));
      for (const other of [
        FeatureKey.CAMPAIGNS,
        FeatureKey.PAYMENTS,
        FeatureKey.AI_ASSISTANT,
      ]) {
        expect((await service.resolve('t1', other)).allowed).toBe(false);
      }
    });

    it('opens exactly the capabilities named by multiple overrides', async () => {
      featureFlags.getStates.mockResolvedValue(
        granted(FeatureKey.WHATSAPP, FeatureKey.AI_ASSISTANT),
      );
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        true,
      );
      expect(
        (await service.resolve('t1', FeatureKey.AI_ASSISTANT)).allowed,
      ).toBe(true);
      expect((await service.resolve('t1', FeatureKey.CAMPAIGNS)).allowed).toBe(
        false,
      );
    });

    it('a tenant-written row grants NOTHING', async () => {
      // The paid-plan bypass: `featureflag.manage` is delegable into a tenant
      // custom role, so a clinic could write its own grant. Provenance is what
      // stops that row from meaning anything.
      featureFlags.getStates.mockResolvedValue(
        new Map([
          [
            FeatureKey.WHATSAPP,
            {
              granted: false,
              suspended: false,
              source: FeatureFlagSource.TENANT,
            },
          ],
        ]),
      );
      const d = await service.resolve('t1', FeatureKey.WHATSAPP);
      expect(d.allowed).toBe(false);
    });

    it('an absent row denies (no row is not a grant)', async () => {
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        false,
      );
    });

    it('an unknown key fails closed rather than throwing', async () => {
      const d = await service.resolve('t1', 'not-a-feature' as FeatureKey);
      expect(d.allowed).toBe(false);
      expect(d.source).toBe(AccessSource.DENIED);
    });
  });

  // ───────────── Insurance: a binary plan feature (2026-12-04) ─────────────

  describe('Insurance (NPHIES) is the plan on/off switch', () => {
    const insuredSub = {
      ...activeSub,
      plan: { id: 'plan-1', insurance_enabled: true },
    };
    const uninsuredSub = {
      ...activeSub,
      plan: { id: 'plan-1', insurance_enabled: false },
    };

    beforeEach(() => billingMode.isPaidMode.mockResolvedValue(true));

    it('plan ON: allowed through the subscription, no quota of its own', async () => {
      subscriptions.findOne.mockResolvedValue(insuredSub);
      const d = await service.resolve('t1', FeatureKey.NPHIES);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
      expect(d.planFeatures).toEqual([FeatureKey.NPHIES]);
    });

    it('plan ON wins over the catalog default (nphies is default-off)', async () => {
      subscriptions.findOne.mockResolvedValue(insuredSub);
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.NPHIES, default_enabled: false },
      ]);
      expect((await service.resolve('t1', FeatureKey.NPHIES)).allowed).toBe(
        true,
      );
    });

    it('plan OFF: denied as "not in plan", and the matrix cannot re-open it', async () => {
      subscriptions.findOne.mockResolvedValue(uninsuredSub);
      // A stale feature_plans row naming this plan must not count: the column
      // is the only authority for a plan-owned capability.
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.NPHIES, plan_id: 'plan-1' },
      ]);
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.NPHIES, default_enabled: true },
      ]);
      const d = await service.resolve('t1', FeatureKey.NPHIES);
      expect(d.allowed).toBe(false);
      expect(d.notInPlan).toBe(true);
    });

    it('a legacy plan row with no column reads as OFF', async () => {
      subscriptions.findOne.mockResolvedValue(activeSub);
      expect((await service.resolve('t1', FeatureKey.NPHIES)).allowed).toBe(
        false,
      );
    });

    it('the plan switch touches nothing else', async () => {
      subscriptions.findOne.mockResolvedValue(uninsuredSub);
      expect(
        (await service.resolve('t1', FeatureKey.APPOINTMENTS)).allowed,
      ).toBe(true);
    });

    it('plan OFF + a super-admin per-clinic grant: still allowed (rule 5 kept)', async () => {
      subscriptions.findOne.mockResolvedValue(uninsuredSub);
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.NPHIES));
      const d = await service.resolve('t1', FeatureKey.NPHIES);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.FEATURE_OVERRIDE);
    });

    it('plan ON but the feature is administratively suspended: denied', async () => {
      subscriptions.findOne.mockResolvedValue(insuredSub);
      featureFlags.getStates.mockResolvedValue(
        new Map<string, FlagState>([
          [
            FeatureKey.NPHIES,
            {
              granted: false,
              suspended: true,
              source: FeatureFlagSource.PLATFORM_ADMIN,
            },
          ],
        ]),
      );
      expect((await service.resolve('t1', FeatureKey.NPHIES)).allowed).toBe(
        false,
      );
    });

    it('plan ON but the subscription is SUSPENDED: denied', async () => {
      subscriptions.findOne.mockResolvedValue({
        ...insuredSub,
        status: SubscriptionStatus.SUSPENDED,
      });
      expect((await service.resolve('t1', FeatureKey.NPHIES)).allowed).toBe(
        false,
      );
    });

    it('plan ON but the subscription lapsed (grace expired): denied', async () => {
      subscriptions.findOne.mockResolvedValue({
        ...insuredSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: longAgo,
      });
      const d = await service.resolve('t1', FeatureKey.NPHIES);
      expect(d.allowed).toBe(false);
      expect(d.lapsed).toBe(true);
    });

    it('plan ON but the clinic is suspended (standing): denied', async () => {
      subscriptions.findOne.mockResolvedValue(insuredSub);
      standing.approvalStatus = TenantApprovalStatus.SUSPENDED;
      const d = await service.resolve('t1', FeatureKey.NPHIES);
      expect(d.allowed).toBe(false);
      expect(d.tenantBlock).toBeDefined();
    });

    it('admin free access admits NPHIES whatever the plan says (rule 3 unchanged)', async () => {
      subscriptions.findOne.mockResolvedValue(uninsuredSub);
      overrides.getActive.mockResolvedValue({ ends_at: future });
      const d = await service.resolve('t1', FeatureKey.NPHIES);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.ADMIN_FREE_ACCESS);
    });

    it('admin free access does NOT outrank a SUSPENDED subscription', async () => {
      subscriptions.findOne.mockResolvedValue({
        ...insuredSub,
        status: SubscriptionStatus.SUSPENDED,
      });
      overrides.getActive.mockResolvedValue({ ends_at: future });
      expect((await service.resolve('t1', FeatureKey.NPHIES)).allowed).toBe(
        false,
      );
    });

    it('no subscription at all: denied', async () => {
      expect((await service.resolve('t1', FeatureKey.NPHIES)).allowed).toBe(
        false,
      );
    });
  });

  // ─────────────────────────── Suspension ────────────────────────────────

  describe('administrative suspension', () => {
    const suspended = new Map<string, FlagState>([
      [
        FeatureKey.WHATSAPP,
        {
          granted: true,
          suspended: true,
          source: FeatureFlagSource.PLATFORM_ADMIN,
        },
      ],
    ]);

    it('outranks a paid subscription', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      featureFlags.getStates.mockResolvedValue(suspended);
      const d = await service.resolve('t1', FeatureKey.WHATSAPP);
      expect(d.allowed).toBe(false);
      expect(d.reason).toMatch(/suspended/i);
    });

    it('outranks platform FREE mode (it is an incident kill-switch)', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      featureFlags.getStates.mockResolvedValue(suspended);
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        false,
      );
    });

    it('is scoped to the suspended capability only', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      featureFlags.getStates.mockResolvedValue(suspended);
      expect((await service.resolve('t1', FeatureKey.CRM)).allowed).toBe(true);
    });

    it('cannot lock a tenant out of billing (always-on capabilities)', async () => {
      // Otherwise a suspension would leave the clinic with no route back to a
      // subscription — a denial with no recovery path.
      billingMode.isPaidMode.mockResolvedValue(true);
      featureFlags.getStates.mockResolvedValue(
        new Map([
          [
            FeatureKey.BILLING,
            {
              granted: false,
              suspended: true,
              source: FeatureFlagSource.PLATFORM_ADMIN,
            },
          ],
        ]),
      );
      expect((await service.resolve('t1', FeatureKey.BILLING)).allowed).toBe(
        true,
      );
    });
  });

  // ───────────────────────── Plan entitlement ────────────────────────────

  describe('WhatsApp is included by a plan that SELLS numbers (plan-limits audit 2026-12-11)', () => {
    const planWith = (plan: Record<string, unknown>) => ({
      ...activeSub,
      plan: { id: 'plan-1', ...plan },
    });

    beforeEach(() => billingMode.isPaidMode.mockResolvedValue(true));

    it('ROOT CAUSE: a plan selling 1 number used to 403 WhatsApp (default-off, no grant) — now allowed and metered', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({ max_whatsapp_numbers: 1 }),
      );
      const d = await service.resolve('t1', FeatureKey.WHATSAPP);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
      expect(d.quotaPolicy).toBe(QuotaPolicy.PLAN_ENFORCED);
      expect(d.planFeatures).toEqual([FeatureKey.WHATSAPP]);
    });

    it('wins over a catalog default of OFF and a feature_plans row naming another plan', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({ max_whatsapp_numbers: 3 }),
      );
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.WHATSAPP, default_enabled: false },
      ]);
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.WHATSAPP, plan_id: 'plan-OTHER' },
      ]);
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        true,
      );
    });

    it('a NULL allowance the plan declares "unlimited" also sells numbers', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({
          max_whatsapp_numbers: null,
          limit_declarations: { max_whatsapp_numbers: 'unlimited' },
        }),
      );
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        true,
      );
    });

    it.each([
      ['zero numbers', { max_whatsapp_numbers: 0 }],
      [
        'an undecided (NULL, undeclared) allowance',
        { max_whatsapp_numbers: null },
      ],
      ['a legacy plan row without the column', {}],
    ])(
      '%s sells nothing: the catalog default still decides (OFF → denied)',
      async (_l, plan) => {
        subscriptions.findOne.mockResolvedValue(planWith(plan));
        const d = await service.resolve('t1', FeatureKey.WHATSAPP);
        expect(d.allowed).toBe(false);
        expect(d.notInPlan).toBe(true);
      },
    );

    it('zero numbers does not take WhatsApp away when the catalog turns it on', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({ max_whatsapp_numbers: 0 }),
      );
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.WHATSAPP, default_enabled: true },
      ]);
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        true,
      );
    });

    it('an administrative suspension still outranks the plan', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({ max_whatsapp_numbers: 2 }),
      );
      featureFlags.getStates.mockResolvedValue(
        new Map<string, FlagState>([
          [
            FeatureKey.WHATSAPP,
            { granted: false, suspended: true } as FlagState,
          ],
        ]),
      );
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        false,
      );
    });

    it('a lapsed subscription is not rescued by the numbers it sold', async () => {
      subscriptions.findOne.mockResolvedValue({
        ...planWith({ max_whatsapp_numbers: 2 }),
        status: SubscriptionStatus.CANCELLED,
        ends_at: past,
      });
      expect((await service.resolve('t1', FeatureKey.WHATSAPP)).allowed).toBe(
        false,
      );
    });

    it('selling numbers includes WhatsApp only, not Campaigns', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({ max_whatsapp_numbers: 2 }),
      );
      expect((await service.resolve('t1', FeatureKey.CAMPAIGNS)).allowed).toBe(
        false,
      );
    });
  });

  describe('the AI assistant (the WhatsApp chatbot) is included by a plan that SELLS AI tokens', () => {
    const planWith = (plan: Record<string, unknown>) => ({
      ...activeSub,
      plan: { id: 'plan-1', ...plan },
    });
    const resolve = (key: FeatureKey) => service.resolve('t1', key);

    beforeEach(() => {
      billingMode.isPaidMode.mockResolvedValue(true);
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.AI_ASSISTANT, default_enabled: false },
      ]);
    });

    it.each([
      ['a positive allowance (bigint string)', { max_ai_tokens: '100000' }],
      [
        'a declared "unlimited" allowance',
        {
          max_ai_tokens: null,
          limit_declarations: { max_ai_tokens: 'unlimited' },
        },
      ],
    ])('%s includes it, metered', async (_l, plan) => {
      subscriptions.findOne.mockResolvedValue(planWith(plan));
      const d = await resolve(FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(true);
      expect(d.quotaPolicy).toBe(QuotaPolicy.PLAN_ENFORCED);
      expect(d.planFeatures).toEqual([FeatureKey.AI_ASSISTANT]);
    });

    it.each([
      ['zero tokens', { max_ai_tokens: '0' }],
      ['an undecided allowance', { max_ai_tokens: null }],
      ['WhatsApp numbers only', { max_whatsapp_numbers: 3 }],
    ])('%s includes no AI', async (_l, plan) => {
      subscriptions.findOne.mockResolvedValue(planWith(plan));
      const d = await resolve(FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(false);
      expect(d.notInPlan).toBe(true);
    });

    it('selling tokens does not include batch, residency, campaigns or WhatsApp', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({ max_ai_tokens: '100000' }),
      );
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.AI_BATCH_PROCESSING, default_enabled: false },
        { feature_key: FeatureKey.AI_DATA_RESIDENCY, default_enabled: false },
        { feature_key: FeatureKey.CAMPAIGNS, default_enabled: false },
        { feature_key: FeatureKey.WHATSAPP, default_enabled: false },
      ]);
      for (const key of [
        FeatureKey.AI_BATCH_PROCESSING,
        FeatureKey.AI_DATA_RESIDENCY,
        FeatureKey.CAMPAIGNS,
        FeatureKey.WHATSAPP,
      ]) {
        expect((await resolve(key)).allowed).toBe(false);
      }
    });
  });

  describe('Campaigns is included by a plan that SELLS campaigns (patient-messaging audit 2026-12-12)', () => {
    const planWith = (plan: Record<string, unknown>) => ({
      ...activeSub,
      plan: { id: 'plan-1', ...plan },
    });
    const resolve = (key: FeatureKey) => service.resolve('t1', key);

    beforeEach(() => {
      billingMode.isPaidMode.mockResolvedValue(true);
      // The production catalogue row: default OFF (verified live 2026-12-12 —
      // `/feature-flags/effective` reported enabled:false, blockedReason:"disabled").
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.CAMPAIGNS, default_enabled: false },
      ]);
    });

    it('ROOT CAUSE: a Silver subscriber (10 a month, no grant) used to get FEATURE_NOT_IN_PLAN — now allowed and metered', async () => {
      subscriptions.findOne.mockResolvedValue(planWith({ max_campaigns: 10 }));
      const d = await resolve(FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
      expect(d.quotaPolicy).toBe(QuotaPolicy.PLAN_ENFORCED);
      expect(d.notInPlan).toBeUndefined();
      expect(d.planFeatures).toEqual([FeatureKey.CAMPAIGNS]);
    });

    it('the live plan shape (numbers + tokens + campaigns) includes all three allowances', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({
          max_whatsapp_numbers: 2,
          max_ai_tokens: '2000000',
          max_campaigns: 10,
        }),
      );
      const d = await resolve(FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(true);
      expect(d.planFeatures).toEqual([
        FeatureKey.WHATSAPP,
        FeatureKey.AI_ASSISTANT,
        FeatureKey.CAMPAIGNS,
      ]);
    });

    it('wins over a feature_plans row naming another plan', async () => {
      subscriptions.findOne.mockResolvedValue(planWith({ max_campaigns: 5 }));
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.CAMPAIGNS, plan_id: 'plan-OTHER' },
      ]);
      expect((await resolve(FeatureKey.CAMPAIGNS)).allowed).toBe(true);
    });

    it('a NULL allowance the plan declares "unlimited" also includes it', async () => {
      subscriptions.findOne.mockResolvedValue(
        planWith({
          max_campaigns: null,
          limit_declarations: { max_campaigns: 'unlimited' },
        }),
      );
      expect((await resolve(FeatureKey.CAMPAIGNS)).allowed).toBe(true);
    });

    it.each([
      ['zero campaigns', { max_campaigns: 0 }],
      ['an undecided (NULL, undeclared) allowance', { max_campaigns: null }],
      ['a legacy plan row without the column', {}],
      [
        'WhatsApp numbers and AI tokens only',
        { max_whatsapp_numbers: 3, max_ai_tokens: '100000' },
      ],
    ])(
      '%s sells no campaigns: the catalog default still decides (OFF → FEATURE_NOT_IN_PLAN)',
      async (_l, plan) => {
        subscriptions.findOne.mockResolvedValue(planWith(plan));
        const d = await resolve(FeatureKey.CAMPAIGNS);
        expect(d.allowed).toBe(false);
        expect(d.notInPlan).toBe(true);
      },
    );

    it('selling campaigns includes neither WhatsApp nor the AI assistant', async () => {
      subscriptions.findOne.mockResolvedValue(planWith({ max_campaigns: 30 }));
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.CAMPAIGNS, default_enabled: false },
        { feature_key: FeatureKey.WHATSAPP, default_enabled: false },
        { feature_key: FeatureKey.AI_ASSISTANT, default_enabled: false },
      ]);
      expect((await resolve(FeatureKey.WHATSAPP)).allowed).toBe(false);
      expect((await resolve(FeatureKey.AI_ASSISTANT)).allowed).toBe(false);
    });

    it('an administrative suspension still outranks the plan', async () => {
      subscriptions.findOne.mockResolvedValue(planWith({ max_campaigns: 10 }));
      featureFlags.getStates.mockResolvedValue(
        new Map<string, FlagState>([
          [
            FeatureKey.CAMPAIGNS,
            { granted: false, suspended: true } as FlagState,
          ],
        ]),
      );
      expect((await resolve(FeatureKey.CAMPAIGNS)).allowed).toBe(false);
    });

    it('a lapsed subscription is not rescued by the campaigns it sold', async () => {
      subscriptions.findOne.mockResolvedValue({
        ...planWith({ max_campaigns: 10 }),
        status: SubscriptionStatus.CANCELLED,
        ends_at: past,
      });
      expect((await resolve(FeatureKey.CAMPAIGNS)).allowed).toBe(false);
    });
  });

  describe('plan entitlement', () => {
    beforeEach(() => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
    });

    it('allows a capability with no plan restriction rows (available on all plans)', async () => {
      expect((await service.resolve('t1', FeatureKey.CRM)).allowed).toBe(true);
    });

    it('allows a capability the current plan is listed for', async () => {
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.CAMPAIGNS, plan_id: 'plan-1' },
      ]);
      // `campaigns` is default-off, so an explicit grant switches it on; plan
      // inclusion is the separate question under test here.
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.CAMPAIGNS));
      const d = await service.resolve('t1', FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
    });

    it('refuses a capability restricted to a different plan', async () => {
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.CRM, plan_id: 'plan-OTHER' },
      ]);
      const d = await service.resolve('t1', FeatureKey.CRM);
      expect(d.allowed).toBe(false);
      // A paying clinic told its PLAN lacks the feature (TE-12), not "no subscription".
      expect(d.notInPlan).toBe(true);
    });

    it('a clinic with no usable subscription is NOT flagged notInPlan', async () => {
      subscriptions.findOne.mockResolvedValue(null);
      const d = await service.resolve('t1', FeatureKey.CRM);
      expect(d.allowed).toBe(false);
      expect(d.notInPlan).toBeUndefined();
    });

    it('lets a super-admin grant cover a capability the plan excludes', async () => {
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.CRM, plan_id: 'plan-OTHER' },
      ]);
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.CRM));
      const d = await service.resolve('t1', FeatureKey.CRM);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.FEATURE_OVERRIDE);
    });

    it('honours a catalog default of OFF for a paying tenant', async () => {
      definitions.find.mockResolvedValue([
        { feature_key: FeatureKey.CAMPAIGNS, default_enabled: false },
      ]);
      expect((await service.resolve('t1', FeatureKey.CAMPAIGNS)).allowed).toBe(
        false,
      );
    });
  });

  // ─────────────────────────── resolveAll ────────────────────────────────

  describe('resolveAll', () => {
    it('answers for every registry key from one set of reads', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));

      const all = await service.resolveAll('t1');

      expect(all.get(FeatureKey.WHATSAPP)?.allowed).toBe(true);
      expect(all.get(FeatureKey.CONVERSATIONS)?.allowed).toBe(true); // closure
      expect(all.get(FeatureKey.CAMPAIGNS)?.allowed).toBe(false);
      // One round of reads for the whole catalog, not one per key.
      expect(subscriptions.findOne).toHaveBeenCalledTimes(1);
      expect(definitions.find).toHaveBeenCalledTimes(1);
      expect(featurePlans.find).toHaveBeenCalledTimes(1);
    });
  });

  // ───────────────────── isBillableAllowed (narrow gate) ──────────────────

  describe('isBillableAllowed (FND-031/T082)', () => {
    it('refuses once grace-expired (live-derived from an elapsed window)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.PAST_DUE,
        ends_at: past,
        grace_started_at: longAgo,
      });
      expect(await service.isBillableAllowed('t1')).toBe(false);
    });

    it('refuses once the status column already says GRACE_EXPIRED', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      expect(await service.isBillableAllowed('t1')).toBe(false);
    });

    it('allows during expired-in-grace — full capabilities unchanged', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.PAST_DUE,
        ends_at: past,
        grace_started_at: justNow,
      });
      expect(await service.isBillableAllowed('t1')).toBe(true);
    });

    it('allows for an active subscription', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      expect(await service.isBillableAllowed('t1')).toBe(true);
    });

    it('allows unconditionally under free mode and under an admin grant', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      expect(await service.isBillableAllowed('t1')).toBe(true);

      billingMode.isPaidMode.mockResolvedValue(true);
      overrides.getActive.mockResolvedValue({ ends_at: future });
      expect(await service.isBillableAllowed('t1')).toBe(true);
    });

    // BAO-01: a stale GRACE_EXPIRED subscription row must not restrict a
    // tenant whose access comes from something that outranks it.
    describe('a grace-expired subscription row does not restrict a tenant admitted by something that outranks it', () => {
      const graceExpiredSub = {
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      };

      it('platform FREE mode', async () => {
        billingMode.isPaidMode.mockResolvedValue(false);
        subscriptions.findOne.mockResolvedValue(graceExpiredSub);
        expect(await service.isBillableAllowed('t1')).toBe(true);
      });

      it('a running clinic trial', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        tenantTrial.getActive.mockResolvedValue({
          startedAt: past,
          endsAt: future,
        });
        subscriptions.findOne.mockResolvedValue(graceExpiredSub);
        expect(await service.isBillableAllowed('t1')).toBe(true);
      });

      it('an admin free-access grant', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        overrides.getActive.mockResolvedValue({ ends_at: future });
        subscriptions.findOne.mockResolvedValue(graceExpiredSub);
        expect(await service.isBillableAllowed('t1')).toBe(true);
      });
    });

    it('allows a tenant with no usable subscription at all (denial is a separate concern)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.CANCELLED,
      });
      expect(await service.isBillableAllowed('t1')).toBe(true);
    });
  });

  // ──────────── permitsAutomation (inbound ingest / outbound events) ─────────

  /**
   * Automated paths have no HTTP guard in front of them: an inbound partner
   * write and an outbound event delivery used to run for a clinic whose trial
   * had expired. They now ask the same authority the guards ask.
   */
  describe('permitsAutomation', () => {
    const SITE = { surface: 'service', detail: 'test' };

    it('refuses a clinic with no platform access (expired trial, nothing bought)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(false);
    });

    it('allows a clinic with an active subscription', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(true);
    });

    it('allows a clinic whose own trial is still running', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      tenantTrial.getActive.mockResolvedValue({
        startedAt: justNow,
        endsAt: future,
      });
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(true);
    });

    it('allows everyone under platform FREE mode', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(true);
    });

    it('refuses once the subscription is grace-expired — read-only, like the HTTP write gate', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(false);
    });

    it('refuses a clinic that is not in good standing', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      standing = {
        exists: true,
        approvalStatus: TenantApprovalStatus.SUSPENDED,
        isActive: false,
      };
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(false);
    });

    it('shadow mode admits a denial (observation only) but still honours grace-expired', async () => {
      policyMode.shouldBlock.mockReturnValue(false);
      billingMode.isPaidMode.mockResolvedValue(true);
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(true);

      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(false);
    });

    it('fails CLOSED when the decision cannot be resolved', async () => {
      billingMode.isPaidMode.mockRejectedValue(new Error('db down'));
      expect(
        await service.permitsAutomation('t1', FeatureKey.INTEGRATIONS, SITE),
      ).toBe(false);
    });
  });

  // ─────────────────── Clinic standing: rule 0 (BAO-05) ─────────────────────

  /**
   * Suspension used to live ONLY in the opt-in `ActiveTenantGuard`, so every
   * surface that never meets it (public links, metering, sweeps, the DLQ
   * controllers) resolved a suspended clinic straight through to its plan, its
   * trial or a feature grant. The decision itself now refuses it.
   */
  describe('clinic standing (rule 0)', () => {
    const NOT_IN_GOOD_STANDING: Array<[string, TenantApprovalStatus, boolean]> =
      [
        ['never verified', TenantApprovalStatus.PENDING_VERIFICATION, false],
        ['awaiting approval', TenantApprovalStatus.PENDING_APPROVAL, false],
        ['rejected', TenantApprovalStatus.REJECTED, false],
        ['suspended', TenantApprovalStatus.SUSPENDED, false],
        ['approved but deactivated', TenantApprovalStatus.APPROVED, false],
      ];

    it.each(NOT_IN_GOOD_STANDING)(
      '%s: DENIED with tenantBlock — even in platform FREE mode',
      async (_l, approvalStatus, isActive) => {
        standing = { exists: true, approvalStatus, isActive };
        billingMode.isPaidMode.mockResolvedValue(false);

        const feature = await service.resolve('t1', FeatureKey.APPOINTMENTS);
        expect(feature.allowed).toBe(false);
        expect(feature.source).toBe(AccessSource.DENIED);
        expect(feature.quotaPolicy).toBe(QuotaPolicy.BLOCKED);
        expect(feature.tenantBlock).toEqual({ approvalStatus, isActive });

        const wide = await service.resolve('t1');
        expect(wide.allowed).toBe(false);
        expect(wide.tenantBlock).toBeDefined();
      },
    );

    it('outranks EVERY grant: paid subscription, admin free access, running trial and a feature grant', async () => {
      standing = {
        exists: true,
        approvalStatus: TenantApprovalStatus.SUSPENDED,
        isActive: false,
      };
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      overrides.getActive.mockResolvedValue({ ends_at: future });
      tenantTrial.getActive.mockResolvedValue({
        startedAt: past,
        endsAt: future,
      });
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));

      for (const key of [FeatureKey.WHATSAPP, FeatureKey.APPOINTMENTS]) {
        const d = await service.resolve('t1', key);
        expect(d.allowed).toBe(false);
        expect(d.tenantBlock).toBeDefined();
      }
      // ...and it never even looked at the subscription: nothing could rescue it.
      expect(subscriptions.findOne).not.toHaveBeenCalled();
    });

    it('an always-on capability (billing) stays reachable, so the clinic can still reach a plan', async () => {
      standing = {
        exists: true,
        approvalStatus: TenantApprovalStatus.PENDING_APPROVAL,
        isActive: false,
      };
      billingMode.isPaidMode.mockResolvedValue(true);
      const d = await service.resolve('t1', FeatureKey.BILLING);
      expect(d.allowed).toBe(true);
      expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_BY_PLAN);
    });

    it('a clinic that does not exist is refused (fail closed)', async () => {
      standing = { exists: false, approvalStatus: null, isActive: false };
      billingMode.isPaidMode.mockResolvedValue(false);
      const d = await service.resolve('ghost', FeatureKey.APPOINTMENTS);
      expect(d.allowed).toBe(false);
      expect(d.tenantBlock).toEqual({ approvalStatus: null, isActive: false });
    });

    it('an approved, active clinic is unaffected (control)', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      const d = await service.resolve('t1', FeatureKey.APPOINTMENTS);
      expect(d.allowed).toBe(true);
      expect(d.tenantBlock).toBeUndefined();
    });

    describe('what the caller is told', () => {
      const suspended = () => {
        standing = {
          exists: true,
          approvalStatus: TenantApprovalStatus.SUSPENDED,
          isActive: false,
        };
        billingMode.isPaidMode.mockResolvedValue(true);
      };

      it('assertAccess throws the SAME tenant-not-allowed 403 ActiveTenantGuard gives, never "choose a plan"', async () => {
        suspended();
        await expect(
          service.assertAccess('t1', FeatureKey.APPOINTMENTS),
        ).rejects.toMatchObject({
          code: ErrorCode.FORBIDDEN,
          publicContext: { tenantStatus: 'SUSPENDED', isActive: false },
        });
      });

      it('meteringPlan throws it too', async () => {
        suspended();
        await expect(
          service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, {
            surface: 'service',
            detail: 'test',
          }),
        ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      });

      it('a billing denial is still NO_ACTIVE_SUBSCRIPTION (unchanged)', async () => {
        billingMode.isPaidMode.mockResolvedValue(true);
        await expect(
          service.assertAccess('t1', FeatureKey.APPOINTMENTS),
        ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
      });
    });
  });

  // ───────────── graceExpired on the decision + meteringPlan (BAO-01) ──────

  describe('lapsed (billing-restricted) decisions', () => {
    const site = { surface: 'service' as const, detail: 'test' };

    it('is set on a DENIAL — a full lock, D2 — once the grace window has run out', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      const d = await service.resolve('t1', FeatureKey.APPOINTMENTS);
      expect(d.allowed).toBe(false);
      expect(d.source).toBe(AccessSource.DENIED);
      expect(d.lapsed).toBe(true);
    });

    it('the denial a client sees carries lapsed: true in its public context', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      await expect(
        service.assertAccess('t1', FeatureKey.APPOINTMENTS),
      ).rejects.toMatchObject({
        code: ErrorCode.NO_ACTIVE_SUBSCRIPTION,
        publicContext: expect.objectContaining({ lapsed: true }),
      });
    });

    it('is NOT set for a tenant that merely never subscribed', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(null);
      const d = await service.resolve('t1', FeatureKey.APPOINTMENTS);
      expect(d.allowed).toBe(false);
      expect(d.lapsed).toBeUndefined();
    });

    it.each([
      ['an active subscription', () => activeSub],
      [
        'a PAST_DUE subscription still inside its grace window',
        () => ({
          ...activeSub,
          status: SubscriptionStatus.PAST_DUE,
          ends_at: past,
          grace_started_at: justNow,
        }),
      ],
    ])('is NOT set for %s', async (_l, make) => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(make());
      const d = await service.resolve('t1', FeatureKey.APPOINTMENTS);
      expect(d.allowed).toBe(true);
      expect(d.lapsed).toBeUndefined();
    });

    it('meteringPlan refuses a grace-expired tenant with SUBSCRIPTION_GRACE_EXPIRED', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).rejects.toMatchObject({ code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED });
    });

    it('meteringPlan refuses even in shadow mode (the HTTP write gate never had one)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      policyMode.shouldBlock.mockReturnValue(false);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).rejects.toMatchObject({ code: ErrorCode.SUBSCRIPTION_GRACE_EXPIRED });
    });

    it('meteringPlan does not refuse a grace-expired row when a trial outranks it', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      tenantTrial.getActive.mockResolvedValue({
        startedAt: past,
        endsAt: future,
      });
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.GRACE_EXPIRED,
        ends_at: past,
      });
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).resolves.toBeNull();
    });
  });

  // ──────────────────────────── assertAccess ─────────────────────────────

  describe('assertAccess', () => {
    it('returns the decision when access is allowed', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      await expect(service.assertAccess('t1')).resolves.toMatchObject({
        allowed: true,
      });
    });

    it('throws NO_ACTIVE_SUBSCRIPTION when denied', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      await expect(service.assertAccess('t1')).rejects.toMatchObject({
        code: ErrorCode.NO_ACTIVE_SUBSCRIPTION,
      });
    });

    it('passes for a capability held only through a super-admin grant', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      featureFlags.getStates.mockResolvedValue(
        granted(FeatureKey.AI_ASSISTANT),
      );
      await expect(
        service.assertAccess('t1', FeatureKey.AI_ASSISTANT),
      ).resolves.toMatchObject({ source: AccessSource.FEATURE_OVERRIDE });
    });

    it('never leaks the technical reason to the client', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.CANCELLED,
      });
      await expect(service.assertAccess('t1')).rejects.toMatchObject({
        // `publicContext` carries only the source; the status-naming reason
        // stays server-side in `internalContext`.
        publicContext: { source: AccessSource.DENIED },
      });
    });
  });

  // ─────────────────────────── meteringPlan (BAO-03) ──────────────────────

  /**
   * The ONE question the usage layer asks: "which plan do quotas apply
   * against?". It exists so metering can never select a subscription on its
   * own — it used to take the newest NON-cancelled row, which is a different
   * choice from the authority's, so a tenant this service had just refused was
   * still metered and admitted on every route with no guard.
   */
  describe('meteringPlan', () => {
    const site = { surface: 'service' as const, detail: 'test' };

    it('names the subscription the decision was made from', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).resolves.toEqual({ subscriptionId: 'sub-1' });
    });

    it.each([
      ['PENDING_PAYMENT only', SubscriptionStatus.PENDING_PAYMENT],
      ['CANCELLED', SubscriptionStatus.CANCELLED],
      ['SUSPENDED', SubscriptionStatus.SUSPENDED],
    ])(
      'refuses a tenant whose newest subscription is %s — nothing to meter against',
      async (_l, status) => {
        billingMode.isPaidMode.mockResolvedValue(true);
        subscriptions.findOne.mockResolvedValue({ ...activeSub, status });
        await expect(
          service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
        ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
      },
    );

    it('a newer CANCELLED row masks an older ACTIVE one (the authority reads only the newest)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      // `findCurrent` orders by created_at DESC and takes ONE row: the cancelled one.
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        id: 'sub-new',
        status: SubscriptionStatus.CANCELLED,
      });
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
    });

    it('a denial that is only observed (shadow mode) is not blocked and meters nothing', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      policyMode.shouldBlock.mockReturnValue(false);
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).resolves.toBeNull();
      expect(policyMode.shouldBlock).toHaveBeenCalledWith(
        expect.objectContaining({ allowed: false }),
        site,
      );
    });

    it.each([
      [
        'platform FREE mode',
        () => billingMode.isPaidMode.mockResolvedValue(false),
      ],
      [
        'an admin free-access grant',
        () => {
          billingMode.isPaidMode.mockResolvedValue(true);
          overrides.getActive.mockResolvedValue({ ends_at: future });
        },
      ],
      [
        'a running clinic trial',
        () => {
          billingMode.isPaidMode.mockResolvedValue(true);
          tenantTrial.getActive.mockResolvedValue({
            startedAt: past,
            endsAt: future,
          });
        },
      ],
      [
        'a super-admin feature grant',
        () => {
          billingMode.isPaidMode.mockResolvedValue(true);
          featureFlags.getStates.mockResolvedValue(
            granted(FeatureKey.APPOINTMENTS),
          );
        },
      ],
    ])('has no plan to meter against under %s', async (_l, arrange) => {
      arrange();
      await expect(
        service.meteringPlan('t1', undefined, FeatureKey.APPOINTMENTS, site),
      ).resolves.toBeNull();
    });

    it('takes the first known key of a list and ignores unknown ones', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      await expect(
        service.meteringPlan(
          't1',
          undefined,
          ['nope', FeatureKey.APPOINTMENTS],
          site,
        ),
      ).resolves.toEqual({ subscriptionId: 'sub-1' });
    });
  });

  // ───────────────────────────── isEnforced ──────────────────────────────

  describe('isEnforced', () => {
    it('is false under free mode and under an admin free-access grant', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      expect(await service.isEnforced('t1')).toBe(false);

      billingMode.isPaidMode.mockResolvedValue(true);
      overrides.getActive.mockResolvedValue({ ends_at: future });
      expect(await service.isEnforced('t1')).toBe(false);
    });

    /**
     * Requirement 3 (2026-12-04): an admin free-access grant must not hide a
     * SUSPENDED subscription. Enforcement already denied it (GAP-10); the
     * tenant-wide usage view used to report it unmetered via a fast path that
     * never read the subscription.
     */
    it('a free-access grant does not make a SUSPENDED clinic read as unmetered', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      overrides.getActive.mockResolvedValue({ ends_at: future });
      subscriptions.findOne.mockResolvedValue({
        ...activeSub,
        status: SubscriptionStatus.SUSPENDED,
      });
      expect(await service.isEnforced('t1')).toBe(true);
      expect((await service.resolve('t1', null)).allowed).toBe(false);
    });

    it('is true in paid mode with no override', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      expect(await service.isEnforced('t1')).toBe(true);
    });

    /**
     * The 2026-08-13 regression: `POST /whatsapp/templates/:id/send` failed
     * with "No active subscription found for this tenant" — the guard admitted
     * the tenant via a feature override while the usage layer re-derived
     * enforcement without the feature and demanded a subscription.
     */
    it('is NOT enforced when a per-feature grant is what admitted the tenant', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));
      expect(
        await service.isEnforced('t1', undefined, [FeatureKey.WHATSAPP]),
      ).toBe(false);
    });

    it('STAYS enforced for a paying tenant whose flag is also on', async () => {
      // Otherwise enabling a flag would silently unmeter every payer.
      billingMode.isPaidMode.mockResolvedValue(true);
      subscriptions.findOne.mockResolvedValue(activeSub);
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));
      expect(
        await service.isEnforced('t1', undefined, [FeatureKey.WHATSAPP]),
      ).toBe(true);
    });

    it('does not let a grant for one capability unmeter another', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));
      expect(
        await service.isEnforced('t1', undefined, [FeatureKey.CAMPAIGNS]),
      ).toBe(true);
    });

    it('fails closed: denied tenants stay enforced', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      expect(
        await service.isEnforced('t1', undefined, [FeatureKey.WHATSAPP]),
      ).toBe(true);
    });

    /**
     * FND-047: reached from inside `UsageService.incrementIfWithinLimit`'s open
     * transaction, every nested read must reuse that connection instead of
     * borrowing a second one from the pool — the mechanism behind the FND-047
     * concurrency hang.
     */
    it('threads a supplied manager through every nested read', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      const managerRepo = createMockRepository();
      managerRepo.findOne.mockResolvedValue(null);
      managerRepo.find.mockResolvedValue([]);
      const manager = {
        getRepository: jest.fn().mockReturnValue(managerRepo),
      } as never;
      featureFlags.getStates.mockResolvedValue(granted(FeatureKey.WHATSAPP));

      expect(
        await service.isEnforced('t1', manager, [FeatureKey.WHATSAPP]),
      ).toBe(false);

      expect(billingMode.isPaidMode).toHaveBeenCalledWith(manager);
      expect(managerRepo.findOne).toHaveBeenCalled();
      expect(subscriptions.findOne).not.toHaveBeenCalled();
      expect(featureFlags.getStates).toHaveBeenCalledWith('t1', manager);
    });

    it('the tenant-wide answer is the tenant-wide decision (no fast path)', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      await service.isEnforced('t1');
      // It reads the subscription (suspension outranks a grant) but never the
      // per-feature catalog: no capability was named.
      expect(subscriptions.findOne).toHaveBeenCalled();
      expect(featureFlags.getStates).not.toHaveBeenCalled();
    });
  });

  // ────────────────────────── Decision cache (§16) ───────────────────────── //

  describe('decision cache', () => {
    it('stores the resolved context so a second resolution costs no reads', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      await service.resolve('t1', FeatureKey.WHATSAPP);
      expect(accessCache.set).toHaveBeenCalledWith('t1', expect.anything());
    });

    it('serves a warm context without touching the database', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      accessCache.get.mockReturnValue({
        base: {
          allowed: true,
          source: AccessSource.ACTIVE_SUBSCRIPTION,
          quotaPolicy: QuotaPolicy.PLAN_ENFORCED,
          subscriptionId: 'sub-1',
          planId: 'plan-1',
        },
        flags: new Map(),
        defaults: new Map(),
        plans: new Map(),
      } as never);

      const decision = await service.resolve('t1', FeatureKey.CRM);

      expect(decision.allowed).toBe(true);
      expect(subscriptions.findOne).not.toHaveBeenCalled();
      expect(featureFlags.getStates).not.toHaveBeenCalled();
    });

    /**
     * A caller inside an open transaction may have just WRITTEN the flag being
     * resolved (the super-admin toggle re-reads its own write to build the
     * audit record). Reading a cache there would show it the pre-write state.
     */
    it('never reads the cache inside a transaction', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      const managerRepo = createMockRepository();
      managerRepo.find.mockResolvedValue([]);
      managerRepo.findOne.mockResolvedValue(null);
      const manager = {
        getRepository: jest.fn().mockReturnValue(managerRepo),
      } as never;

      await service.resolve('t1', FeatureKey.WHATSAPP, manager);

      expect(accessCache.get).not.toHaveBeenCalled();
      expect(accessCache.set).not.toHaveBeenCalled();
    });

    it('invalidate() delegates to the shared cache', () => {
      service.invalidate('t1');
      expect(accessCache.invalidate).toHaveBeenCalledWith('t1');
    });
  });

  // ───────────────────── Rollout mode: shadow vs enforce (§18) ───────────── //

  describe('ACCESS_POLICY_MODE', () => {
    it('assertAccess throws on a denial in enforce mode', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      await expect(
        service.assertAccess('t1', FeatureKey.WHATSAPP),
      ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
    });

    /**
     * Shadow mode must record the denial and let the request through — and the
     * DECISION returned must stay truthful, because the usage layer derives
     * `quotaPolicy` from it. A shadow that reported "allowed" would silently
     * unmeter every tenant it admitted.
     */
    it('assertAccess returns the truthful denial WITHOUT throwing in shadow mode', async () => {
      billingMode.isPaidMode.mockResolvedValue(true);
      policyMode.shouldBlock.mockReturnValue(false);

      const decision = await service.assertAccess('t1', FeatureKey.WHATSAPP);

      expect(decision.allowed).toBe(false);
      expect(decision.quotaPolicy).toBe(QuotaPolicy.BLOCKED);
      expect(policyMode.shouldBlock).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 't1' }),
        expect.objectContaining({ surface: 'service' }),
      );
    });

    it('shouldBlock is a pass-through to the mode service', () => {
      const decision = { tenantId: 't1' } as never;
      const site = { surface: 'worker', detail: 'whatsapp.send' };
      expect(service.shouldBlock(decision, site)).toBe(true);
      expect(policyMode.shouldBlock).toHaveBeenCalledWith(decision, site);
    });
  });
});
