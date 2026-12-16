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
import {
  createMockAccessCache,
  createMockAccessPolicyMode,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { AccessCacheService } from './access-cache.service';
import { AccessPolicyModeService } from './access-policy-mode.service';
import { TenantTrialService } from './tenant-trial.service';

/**
 * The patient-facing ZiyaraBooking assistant must stay available whatever the
 * billing state — and clinic staff AI must stay exactly as gated as before.
 *
 * Every anonymous visitor's AI turn runs under the Guest Discovery SYSTEM
 * tenant. Its access used to rest on a free-access override row granted lazily
 * once per process; any failure, revocation or expiry of that row (or a
 * subscription row on it) denied `AI_ASSISTANT`, the billable-action check and
 * the AI_TOKENS quota for every visitor at once, which the widget rendered as
 * "the assistant is not available". These pin that no billing input can do
 * that any more, and that the operational kill switches still work.
 */
describe('AccessControlService — patient-facing assistant vs clinic billing', () => {
  const DISCOVERY = 'tenant-discovery';
  const CLINIC = 'tenant-clinic';

  let service: AccessControlService;
  let subscriptions: MockRepository;
  let definitions: MockRepository;
  let featurePlans: MockRepository;
  let billingMode: { isPaidMode: jest.Mock };
  let overrides: { getActive: jest.Mock; hasActive: jest.Mock };
  let featureFlags: { getStates: jest.Mock };
  let tenantTrial: { getActive: jest.Mock; getAccessState: jest.Mock };
  let standingOf: Record<
    string,
    {
      exists: boolean;
      approvalStatus: TenantApprovalStatus | null;
      isActive: boolean;
      systemTenant?: true;
    }
  >;

  const future = new Date(Date.now() + 86_400_000);
  const longAgo = new Date(Date.now() - 60 * 86_400_000);

  const sub = (status: SubscriptionStatus, ends_at = future) => ({
    id: 'sub-1',
    status,
    ends_at,
    plan: { id: 'plan-1' },
  });

  /** The four billing states the task names, as subscription rows. */
  const BILLING_STATES: [string, unknown][] = [
    ['free (no subscription at all)', null],
    ['paid (ACTIVE)', sub(SubscriptionStatus.ACTIVE)],
    ['expired (GRACE_EXPIRED)', sub(SubscriptionStatus.GRACE_EXPIRED, longAgo)],
    ['expired (CANCELLED)', sub(SubscriptionStatus.CANCELLED, longAgo)],
    ['suspended by billing (SUSPENDED)', sub(SubscriptionStatus.SUSPENDED)],
    [
      'awaiting payment (PENDING_PAYMENT)',
      sub(SubscriptionStatus.PENDING_PAYMENT),
    ],
  ];

  beforeEach(async () => {
    subscriptions = createMockRepository();
    definitions = createMockRepository();
    featurePlans = createMockRepository();
    billingMode = { isPaidMode: jest.fn().mockResolvedValue(true) };
    overrides = {
      getActive: jest.fn().mockResolvedValue(null),
      hasActive: jest.fn().mockResolvedValue(false),
    };
    featureFlags = { getStates: jest.fn().mockResolvedValue(new Map()) };
    standingOf = {
      [DISCOVERY]: {
        exists: true,
        approvalStatus: TenantApprovalStatus.APPROVED,
        isActive: true,
        systemTenant: true,
      },
      [CLINIC]: {
        exists: true,
        approvalStatus: TenantApprovalStatus.APPROVED,
        isActive: true,
      },
    };
    tenantTrial = {
      getActive: jest.fn().mockResolvedValue(null),
      getAccessState: jest.fn(async (tenantId: string) => ({
        ...standingOf[tenantId],
        trial: null,
      })),
    };
    definitions.find.mockResolvedValue([
      { feature_key: FeatureKey.AI_ASSISTANT, default_enabled: true },
    ]);
    // The clinic's plan does NOT include AI unless a test says so.
    featurePlans.find.mockResolvedValue([
      { feature_key: FeatureKey.AI_ASSISTANT, plan_id: 'plan-OTHER' },
    ]);
    subscriptions.findOne.mockResolvedValue(null);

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
        { provide: AccessCacheService, useValue: createMockAccessCache() },
        {
          provide: AccessPolicyModeService,
          useValue: createMockAccessPolicyMode(),
        },
        { provide: TenantTrialService, useValue: tenantTrial },
      ],
    }).compile();
    service = moduleRef.get(AccessControlService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('the Guest Discovery tenant (patient-facing assistant)', () => {
    it.each(BILLING_STATES)(
      'AI_ASSISTANT is allowed and unmetered with %s, with NO free-access override',
      async (_label, row) => {
        subscriptions.findOne.mockResolvedValue(row);
        const d = await service.resolve(DISCOVERY, FeatureKey.AI_ASSISTANT);
        expect(d.allowed).toBe(true);
        expect(d.source).toBe(AccessSource.PLATFORM_FREE_MODE);
        expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_PLATFORM_FREE);
        // Not a billing question at all: neither the override nor the
        // subscription is consulted.
        expect(overrides.getActive).not.toHaveBeenCalled();
        expect(subscriptions.findOne).not.toHaveBeenCalled();
      },
    );

    it('passes the billable-action check (no SUBSCRIPTION_GRACE_EXPIRED)', async () => {
      subscriptions.findOne.mockResolvedValue(
        sub(SubscriptionStatus.GRACE_EXPIRED, longAgo),
      );
      await expect(service.isBillableAllowed(DISCOVERY)).resolves.toBe(true);
    });

    it('is never capped by a plan quota (over-limit cannot block a turn)', async () => {
      // `null` is "record, never cap" for UsageService.incrementIfWithinLimit.
      await expect(
        service.meteringPlan(DISCOVERY, undefined, FeatureKey.AI_ASSISTANT, {
          surface: 'service',
          detail: 'test',
        }),
      ).resolves.toBeNull();
    });

    it('does not depend on billing mode (FREE or PAID)', async () => {
      for (const paid of [true, false]) {
        billingMode.isPaidMode.mockResolvedValue(paid);
        const d = await service.resolve(DISCOVERY, FeatureKey.AI_ASSISTANT);
        expect(d.allowed).toBe(true);
      }
    });

    it('the processing-policy capabilities resolve too (no residency/batch denial from billing)', async () => {
      for (const key of [
        FeatureKey.AI_BATCH_PROCESSING,
        FeatureKey.AI_DATA_RESIDENCY,
      ]) {
        expect((await service.resolve(DISCOVERY, key)).allowed).toBe(true);
      }
    });

    // Operational kill switches — not billing — still apply.
    it('an administrative SUSPENSION of AI_ASSISTANT still stops it (incident kill switch)', async () => {
      featureFlags.getStates.mockResolvedValue(
        new Map<string, FlagState>([
          [
            FeatureKey.AI_ASSISTANT,
            {
              granted: false,
              suspended: true,
              source: FeatureFlagSource.PLATFORM_ADMIN,
            },
          ],
        ]),
      );
      const d = await service.resolve(DISCOVERY, FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(false);
    });

    it('a deactivated system tenant is still refused (rule 0 outranks it)', async () => {
      standingOf[DISCOVERY].isActive = false;
      const d = await service.resolve(DISCOVERY, FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(false);
      expect(d.tenantBlock).toBeDefined();
    });
  });

  describe('a clinic (staff AI, training, paid AI products) keeps its limits', () => {
    it('free clinic (no subscription): AI_ASSISTANT denied', async () => {
      const d = await service.resolve(CLINIC, FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(false);
    });

    it('expired clinic (GRACE_EXPIRED): denied, lapsed, and billing-restricted', async () => {
      subscriptions.findOne.mockResolvedValue(
        sub(SubscriptionStatus.GRACE_EXPIRED, longAgo),
      );
      const d = await service.resolve(CLINIC, FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(false);
      expect(d.lapsed).toBe(true);
      await expect(service.isBillableAllowed(CLINIC)).resolves.toBe(false);
    });

    it('paid clinic whose plan lacks AI: denied as not in plan', async () => {
      subscriptions.findOne.mockResolvedValue(sub(SubscriptionStatus.ACTIVE));
      const d = await service.resolve(CLINIC, FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(false);
      expect(d.notInPlan).toBe(true);
    });

    it('paid clinic whose plan includes AI: allowed and PLAN_ENFORCED (quota still caps it)', async () => {
      subscriptions.findOne.mockResolvedValue(sub(SubscriptionStatus.ACTIVE));
      featurePlans.find.mockResolvedValue([
        { feature_key: FeatureKey.AI_ASSISTANT, plan_id: 'plan-1' },
      ]);
      const d = await service.resolve(CLINIC, FeatureKey.AI_ASSISTANT);
      expect(d.allowed).toBe(true);
      expect(d.quotaPolicy).toBe(QuotaPolicy.PLAN_ENFORCED);
      await expect(
        service.meteringPlan(CLINIC, undefined, FeatureKey.AI_ASSISTANT, {
          surface: 'service',
          detail: 'test',
        }),
      ).resolves.toEqual({ subscriptionId: 'sub-1' });
    });
  });
});
