import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull } from 'typeorm';

import { PlanAdminService } from './plan-admin.service';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { ErrorCode } from '../../common/errors';
import {
  createMockAccessCache,
  createMockEntityManager,
  createMockQueryBuilder,
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { PlatformAdminAuditService } from '../platform/platform-admin-audit.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { AccessCacheService } from './access-cache.service';

/**
 * Permanently deleting a plan. The decision table (see `PlanAdminService.remove`):
 *   live subscription OR any invoice  → 409, nothing touched, rejection audited
 *   only cancelled / soft-deleted history → archived (row kept, hidden)
 *   no references at all              → physically deleted
 */
describe('PlanAdminService.remove', () => {
  let service: PlanAdminService;
  let plans: MockRepository;
  let txPlans: MockRepository;
  let manager: ReturnType<typeof createMockEntityManager>;
  let audit: { record: jest.Mock };
  let accessCache: ReturnType<typeof createMockAccessCache>;

  const plan = (overrides: Record<string, unknown> = {}) => ({
    id: 'plan-1',
    name: 'Starter',
    price: '99.00',
    billing_cycle: 'MONTHLY',
    is_active: true,
    is_custom: false,
    ...overrides,
  });

  const dto = (overrides: Record<string, unknown> = {}) => ({
    reason: 'Retired product line',
    confirmName: 'Starter',
    ...overrides,
  });

  /** Programs the two reference-count queries `remove()` issues. */
  const refs = (r: {
    active?: number;
    history?: number;
    invoices?: number;
  }) => {
    manager.query
      .mockResolvedValueOnce([
        { active: r.active ?? 0, history: r.history ?? 0 },
      ])
      .mockResolvedValueOnce([{ n: r.invoices ?? 0 }]);
  };

  const lockedPlan = (found: unknown) => {
    const qb = createMockQueryBuilder();
    qb.getOne = jest.fn(async () => found);
    txPlans.createQueryBuilder.mockReturnValueOnce(qb);
    return qb;
  };

  beforeEach(async () => {
    plans = createMockRepository();
    txPlans = createMockRepository();
    manager = createMockEntityManager(
      new Map<unknown, MockRepository>([[SubscriptionPlan, txPlans]]),
    );
    (plans as unknown as { manager: unknown }).manager = {
      transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    accessCache = createMockAccessCache();

    const moduleRef = await Test.createTestingModule({
      providers: [
        PlanAdminService,
        { provide: getRepositoryToken(SubscriptionPlan), useValue: plans },
        {
          provide: getRepositoryToken(Subscription),
          useValue: createMockRepository(),
        },
        { provide: PlatformAdminAuditService, useValue: audit },
        {
          provide: TenantContextService,
          useValue: { getUser: jest.fn().mockReturnValue({ id: 'admin-1' }) },
        },
        { provide: AccessCacheService, useValue: accessCache },
      ],
    }).compile();
    service = moduleRef.get(PlanAdminService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('refused — the plan is still in use', () => {
    it('409s while an active subscription uses it, deletes nothing, and audits the refusal', async () => {
      lockedPlan(plan());
      refs({ active: 3, history: 5 });

      const err = await service.remove('plan-1', dto()).catch((e) => e);

      expect(err).toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: {
          reason: 'PLAN_IN_USE',
          reasons: ['ACTIVE_SUBSCRIPTIONS'],
          activeSubscriptions: 3,
          invoices: 0,
        },
      });
      expect(err.message).toMatch(/3 active subscription/);
      expect(txPlans.delete).not.toHaveBeenCalled();
      expect(txPlans.update).not.toHaveBeenCalled();
      expect(accessCache.invalidateAll).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.delete_rejected',
          userId: 'admin-1',
          entityId: 'plan-1',
          after: expect.objectContaining({
            result: 'rejected',
            reason: 'Retired product line',
            reasons: ['ACTIVE_SUBSCRIPTIONS'],
          }),
        }),
      );
    });

    it('409s on invoices alone even when every subscription is cancelled (financial records survive)', async () => {
      lockedPlan(plan());
      refs({ active: 0, history: 2, invoices: 4 });

      const err = await service.remove('plan-1', dto()).catch((e) => e);

      expect(err).toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: {
          reasons: ['FINANCIAL_RECORDS'],
          activeSubscriptions: 0,
          invoices: 4,
        },
      });
      expect(err.message).toMatch(/4 subscription invoice/);
      expect(txPlans.delete).not.toHaveBeenCalled();
      expect(txPlans.update).not.toHaveBeenCalled();
    });

    it('reports both reasons when both apply', async () => {
      lockedPlan(plan());
      refs({ active: 1, history: 1, invoices: 2 });

      await expect(service.remove('plan-1', dto())).rejects.toMatchObject({
        publicContext: {
          reasons: ['ACTIVE_SUBSCRIPTIONS', 'FINANCIAL_RECORDS'],
        },
      });
    });
  });

  describe('archived — only history references the plan', () => {
    it('stamps deleted_at, forces is_active off, keeps the row, audits who and why', async () => {
      lockedPlan(plan());
      refs({ active: 0, history: 3, invoices: 0 });

      const result = await service.remove('plan-1', dto());

      expect(result).toEqual({
        id: 'plan-1',
        name: 'Starter',
        mode: 'archived',
      });
      expect(txPlans.delete).not.toHaveBeenCalled();
      expect(txPlans.update).toHaveBeenCalledWith('plan-1', {
        is_active: false,
        deleted_at: expect.any(Date),
      });
      // The feature_plans cleanup is a hard-delete-only step.
      expect(manager.query).toHaveBeenCalledTimes(2);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.archive',
          userId: 'admin-1',
          entityType: 'subscription_plan',
          entityId: 'plan-1',
          before: expect.objectContaining({ name: 'Starter', price: '99.00' }),
          after: expect.objectContaining({
            result: 'archived',
            reason: 'Retired product line',
            subscriptionHistory: 3,
          }),
        }),
        manager, // same transaction as the change: no audit row, no delete
      );
      expect(accessCache.invalidateAll).toHaveBeenCalled();
    });
  });

  describe('permanently deleted — nothing references the plan', () => {
    it('removes the row, trims the reason, audits in the same transaction', async () => {
      lockedPlan(plan());
      refs({});

      const result = await service.remove(
        'plan-1',
        dto({ reason: '  Never launched  ' }),
      );

      expect(result).toEqual({
        id: 'plan-1',
        name: 'Starter',
        mode: 'deleted',
      });
      expect(txPlans.delete).toHaveBeenCalledWith('plan-1');
      expect(txPlans.update).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.delete',
          userId: 'admin-1',
          after: expect.objectContaining({
            result: 'deleted',
            reason: 'Never launched',
          }),
        }),
        manager,
      );
      expect(accessCache.invalidateAll).toHaveBeenCalled();
    });

    it("keeps a feature's only-plan restriction: the feature_plans cleanup spares rows nobody else covers", async () => {
      lockedPlan(plan());
      refs({});

      await service.remove('plan-1', dto());

      const cleanup = manager.query.mock.calls
        .map((c) => String(c[0]))
        .find((sql) => sql.includes('"feature_plans"'));
      expect(cleanup).toMatch(/EXISTS/);
      expect(cleanup).toMatch(/o\."plan_id" <> \$1/);
    });

    it('the audit row failing aborts the delete (it propagates out of the transaction)', async () => {
      lockedPlan(plan());
      refs({});
      audit.record.mockRejectedValueOnce(new Error('audit write failed'));

      await expect(service.remove('plan-1', dto())).rejects.toThrow(
        'audit write failed',
      );
      expect(accessCache.invalidateAll).not.toHaveBeenCalled();
    });
  });

  describe('request validation at the service boundary', () => {
    it('404s for an unknown or already-archived plan', async () => {
      lockedPlan(null);

      await expect(service.remove('nope', dto())).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(manager.query).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('422s when the typed confirmation name does not match, before counting anything', async () => {
      lockedPlan(plan());

      await expect(
        service.remove('plan-1', dto({ confirmName: 'Starte' })),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(manager.query).not.toHaveBeenCalled();
      expect(txPlans.delete).not.toHaveBeenCalled();
    });

    it('locks the plan row and excludes archived plans when reading it', async () => {
      const qb = lockedPlan(plan());
      refs({});

      await service.remove('plan-1', dto());

      expect(qb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(qb.andWhere).toHaveBeenCalledWith('p.deleted_at IS NULL');
    });
  });

  describe('an archived plan disappears from the admin surface', () => {
    it('listAll() asks only for plans with deleted_at IS NULL', async () => {
      plans.find.mockResolvedValueOnce([]);

      await service.listAll();

      expect(plans.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { deleted_at: IsNull() } }),
      );
    });

    it('get() (behind edit / activate / deactivate) cannot reach an archived plan', async () => {
      plans.findOne.mockResolvedValueOnce(null);

      await expect(service.get('plan-1')).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(plans.findOne).toHaveBeenCalledWith({
        where: { id: 'plan-1', deleted_at: IsNull() },
      });
    });
  });
});
