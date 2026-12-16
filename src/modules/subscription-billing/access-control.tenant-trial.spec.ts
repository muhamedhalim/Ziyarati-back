import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';

import { AccessControlService } from './access-control.service';
import { BillingModeService } from './billing-mode.service';
import { FreeAccessOverrideService } from './free-access-override.service';
import { FeatureFlagService, FlagState } from './feature-flag.service';
import { FEATURE_KEYS, FeatureKey } from '../entitlements/feature-registry';
import { AccessSource, QuotaPolicy } from '../entitlements/tenant-access-decision';
import { TenantTrialService, TenantTrialWindow } from './tenant-trial.service';
import { AccessCacheService } from './access-cache.service';
import { AccessPolicyModeService } from './access-policy-mode.service';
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

/**
 * The clinic-level free trial (precedence rule 3b) inside the ONE access
 * authority. The bug this pins: a clinic that registered while the platform
 * was in FREE mode had no subscription, so switching the platform to PAID
 * denied it immediately, however much of its trial was left. Every scenario
 * below is resolved by the real `AccessControlService`; only its reads are
 * stubbed. The SQL boundary (`trial_ends_at > clock_timestamp()`) is proven
 * against real Postgres in `test/tenant-trial-billing-mode.e2e-spec.ts`.
 */
describe('AccessControlService — clinic free trial (rule 3b)', () => {
  const CLINIC_A = 'tenant-a';
  const CLINIC_B = 'tenant-b';
  const DAY = 86_400_000;

  let service: AccessControlService;
  let subscriptions: MockRepository;
  let billingMode: { isPaidMode: jest.Mock };
  let overrides: { getActive: jest.Mock; hasActive: jest.Mock };
  let featureFlags: { getStates: jest.Mock };
  let trials: Map<string, TenantTrialWindow>;
  let tenantTrial: { getActive: jest.Mock; getAccessState: jest.Mock };

  const window = (endsInMs: number): TenantTrialWindow => ({
    startedAt: new Date(Date.now() - 4 * DAY),
    endsAt: new Date(Date.now() + endsInMs),
  });
  const sub = (status: SubscriptionStatus, over: Partial<Subscription> = {}) =>
    ({
      id: 'sub-1',
      status,
      ends_at: new Date(Date.now() + 30 * DAY),
      plan: { id: 'plan-1' },
      ...over,
    }) as unknown as Subscription;

  beforeEach(async () => {
    subscriptions = createMockRepository();
    const definitions = createMockRepository();
    const featurePlans = createMockRepository();
    billingMode = { isPaidMode: jest.fn().mockResolvedValue(true) };
    overrides = {
      getActive: jest.fn().mockResolvedValue(null),
      hasActive: jest.fn().mockResolvedValue(false),
    };
    featureFlags = { getStates: jest.fn().mockResolvedValue(new Map()) };
    definitions.find.mockResolvedValue([]);
    featurePlans.find.mockResolvedValue([]);
    subscriptions.findOne.mockResolvedValue(null);

    // Per-clinic store: a trial of clinic A must never be visible to clinic B.
    trials = new Map();
    tenantTrial = {
      getActive: jest.fn(
        async (tenantId: string) => trials.get(tenantId) ?? null,
      ),
      // The combined read: an approved, active clinic plus the same per-clinic
      // trial `getActive` reports.
      getAccessState: jest.fn(async (tenantId: string) => ({
        exists: true,
        approvalStatus: TenantApprovalStatus.APPROVED,
        isActive: true,
        trial: trials.get(tenantId) ?? null,
      })),
    };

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
          useValue: { get: jest.fn().mockReturnValue(14) },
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

  // ─────────────────────────── The reported bug ─────────────────────────── //

  describe('switching FREE → PAID during a running trial', () => {
    it('Active trial + FREE mode → granted by free mode (the trial window is not what decides)', async () => {
      billingMode.isPaidMode.mockResolvedValue(false);
      trials.set(CLINIC_A, window(10 * DAY));
      const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.PLATFORM_FREE_MODE);
    });

    it('Active trial + PAID mode + no subscription → granted until the ORIGINAL trial end', async () => {
      const w = window(10 * DAY);
      trials.set(CLINIC_A, w);
      const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
      expect(d).toMatchObject({
        allowed: true,
        source: AccessSource.TENANT_TRIAL,
        quotaPolicy: QuotaPolicy.UNMETERED_TRIAL,
        expiresAt: w.endsAt,
      });
      // No plan behind a clinic trial: nothing to check inclusion against.
      expect(d.planId).toBeUndefined();
      expect(d.subscriptionId).toBeUndefined();
    });

    it('grants EVERY capability during the trial, exactly like the free access it had before', async () => {
      trials.set(CLINIC_A, window(DAY));
      const all = await service.resolveAll(CLINIC_A);
      for (const key of FEATURE_KEYS) {
        expect({ key, allowed: all.get(key)?.allowed }).toEqual({
          key,
          allowed: true,
        });
      }
    });

    it('the tenant-wide check (featureKey null) is granted too', async () => {
      trials.set(CLINIC_A, window(DAY));
      const d = await service.resolve(CLINIC_A, null);
      expect(d.allowed).toBe(true);
      expect(d.source).toBe(AccessSource.TENANT_TRIAL);
    });

    it('repeated mode switches change nothing about the trial and write nothing', async () => {
      const w = window(3 * DAY);
      trials.set(CLINIC_A, w);
      for (const paid of [true, false, true, false, true]) {
        billingMode.isPaidMode.mockResolvedValue(paid);
        const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
        expect(d.allowed).toBe(true);
        if (paid) expect(d.expiresAt).toEqual(w.endsAt);
      }
      // The authority only READS the trial; it has no way to move it.
      expect(Object.keys(tenantTrial).sort()).toEqual([
        'getAccessState',
        'getActive',
      ]);
      expect(subscriptions.save).not.toHaveBeenCalled();
      expect(subscriptions.update).not.toHaveBeenCalled();
    });
  });

  // ─────────────────────────── After the trial ──────────────────────────── //

  describe('after the trial has ended', () => {
    it('Expired trial + PAID + no subscription → DENIED (existing restriction)', async () => {
      // `getActive` returns null once `trial_ends_at <= clock_timestamp()`.
      const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(false);
      expect(d.source).toBe(AccessSource.DENIED);
      expect(d.quotaPolicy).toBe(QuotaPolicy.BLOCKED);
    });

    it('Expired trial + ACTIVE subscription → the purchased plan, with its quotas', async () => {
      subscriptions.findOne.mockResolvedValue(sub(SubscriptionStatus.ACTIVE));
      // APPOINTMENTS is on by default for every plan (CAMPAIGNS is not).
      const d = await service.resolve(CLINIC_A, FeatureKey.APPOINTMENTS);
      expect(d).toMatchObject({
        allowed: true,
        source: AccessSource.ACTIVE_SUBSCRIPTION,
        quotaPolicy: QuotaPolicy.PLAN_ENFORCED,
        planId: 'plan-1',
      });
    });

    it('Expired trial + PENDING_PAYMENT (checkout never paid) → DENIED', async () => {
      subscriptions.findOne.mockResolvedValue(
        sub(SubscriptionStatus.PENDING_PAYMENT),
      );
      expect(
        (await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS)).allowed,
      ).toBe(false);
    });

    it('No trial at all + PAID + no subscription → DENIED (unchanged paid rules)', async () => {
      const d = await service.resolve(CLINIC_B, FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(false);
      expect(tenantTrial.getAccessState).toHaveBeenCalledWith(CLINIC_B, undefined);
    });
  });

  // ───────────────────── Trial ranks above a subscription ───────────────── //

  describe('priority: trial first, then the paid subscription', () => {
    it.each([
      SubscriptionStatus.PENDING_PAYMENT, // started a checkout, payment failed/pending
      SubscriptionStatus.CANCELLED,
      SubscriptionStatus.GRACE_EXPIRED,
    ])(
      'a running trial still grants while the subscription is %s',
      async (status) => {
        trials.set(CLINIC_A, window(DAY));
        subscriptions.findOne.mockResolvedValue(sub(status));
        const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
        expect(d.allowed).toBe(true);
        expect(d.source).toBe(AccessSource.TENANT_TRIAL);
      },
    );

    it('paying DURING the trial keeps trial access (unmetered) until the trial end', async () => {
      trials.set(CLINIC_A, window(DAY));
      subscriptions.findOne.mockResolvedValue(sub(SubscriptionStatus.ACTIVE));
      const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
      expect(d.source).toBe(AccessSource.TENANT_TRIAL);
      expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_TRIAL);
    });

    it('an admin free-access grant still ranks above the trial (rule 3 before 3b)', async () => {
      trials.set(CLINIC_A, window(DAY));
      overrides.getActive.mockResolvedValue({ ends_at: null });
      const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
      expect(d.source).toBe(AccessSource.ADMIN_FREE_ACCESS);
    });

    it('an administrative suspension still outranks the trial (rule 1)', async () => {
      trials.set(CLINIC_A, window(DAY));
      const flags = new Map<string, FlagState>([
        [
          FeatureKey.CAMPAIGNS,
          {
            granted: false,
            suspended: true,
            source: FeatureFlagSource.PLATFORM_ADMIN,
          },
        ],
      ]);
      featureFlags.getStates.mockResolvedValue(flags);
      const d = await service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS);
      expect(d.allowed).toBe(false);
    });
  });

  // ─────────────── The two derived paths agree with `resolve` ──────────── //

  describe('isEnforced / isBillableAllowed agree with the decision', () => {
    it('isEnforced (no capability named) is false during the trial, true after', async () => {
      trials.set(CLINIC_A, window(DAY));
      expect(await service.isEnforced(CLINIC_A)).toBe(false);
      trials.delete(CLINIC_A);
      expect(await service.isEnforced(CLINIC_A)).toBe(true);
    });

    it('isEnforced (capability named) is false during the trial — usage is recorded, never capped by a missing plan', async () => {
      trials.set(CLINIC_A, window(DAY));
      expect(await service.isEnforced(CLINIC_A, undefined, 'campaigns')).toBe(
        false,
      );
    });

    it('isEnforced passes the caller transaction manager to the trial read (FND-047)', async () => {
      const manager = {
        getRepository: jest.fn(() => subscriptions),
      } as never;
      await service.isEnforced(CLINIC_A, manager);
      // The trial window travels on the standing read (one `tenants` row).
      expect(tenantTrial.getAccessState).toHaveBeenCalledWith(
        CLINIC_A,
        manager,
      );
    });

    it('isBillableAllowed: a running trial is not blocked by a grace-expired subscription', async () => {
      trials.set(CLINIC_A, window(DAY));
      subscriptions.findOne.mockResolvedValue(
        sub(SubscriptionStatus.GRACE_EXPIRED),
      );
      expect(await service.isBillableAllowed(CLINIC_A)).toBe(true);
      trials.delete(CLINIC_A);
      expect(await service.isBillableAllowed(CLINIC_A)).toBe(false);
    });
  });

  // ─────────────────────────── Clinic isolation ─────────────────────────── //

  it('Clinic A’s trial never grants Clinic B', async () => {
    trials.set(CLINIC_A, window(10 * DAY));
    const [a, b] = await Promise.all([
      service.resolve(CLINIC_A, FeatureKey.CAMPAIGNS),
      service.resolve(CLINIC_B, FeatureKey.CAMPAIGNS),
    ]);
    expect(a.allowed).toBe(true);
    expect(a.tenantId).toBe(CLINIC_A);
    expect(b.allowed).toBe(false);
    expect(b.tenantId).toBe(CLINIC_B);
    // Every trial read is keyed by the clinic being decided — nothing else.
    for (const call of tenantTrial.getActive.mock.calls) {
      expect([CLINIC_A, CLINIC_B]).toContain(call[0]);
    }
  });
});
