import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { PlanAdminService } from './plan-admin.service';
import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { ErrorCode } from '../../common/errors';
import {
  createMockAccessCache,
  createMockRepository,
  createMockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';
import { PlatformAdminAuditService } from '../platform/platform-admin-audit.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { AccessCacheService } from './access-cache.service';

describe('PlanAdminService', () => {
  let service: PlanAdminService;
  let plans: MockRepository;
  let subscriptions: MockRepository;
  let audit: { record: jest.Mock };
  let tenantContext: { getUser: jest.Mock };
  let accessCache: ReturnType<typeof createMockAccessCache>;

  const plan = (overrides: Record<string, unknown> = {}) => ({
    id: 'plan-1',
    name: 'Starter',
    price: '99.00',
    billing_cycle: 'MONTHLY',
    max_branches: 1,
    max_users: 5,
    is_active: true,
    is_custom: false,
    ...overrides,
  });

  beforeEach(async () => {
    plans = createMockRepository();
    subscriptions = createMockRepository();
    // P7-1 (015-db-api-efficiency-audit, NPLUS-001): withUsageFlag now reads
    // the plan FK column via entity metadata (R-11 — Subscription exposes no
    // plain `planId` property), the same `.metadata.findRelationWithPropertyPath`
    // pattern DashboardSummaryService.fk() and ApiKeyService.authenticate use.
    // `planId` matches the real column name (BaselineSchema migration:
    // `subscriptions."planId"`).
    (subscriptions as unknown as { metadata: unknown }).metadata = {
      name: 'Subscription',
      findRelationWithPropertyPath: (path: string) =>
        path === 'plan'
          ? { joinColumns: [{ databaseName: 'planId' }] }
          : undefined,
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    tenantContext = {
      getUser: jest.fn().mockReturnValue({ id: 'super-admin-1' }),
    };
    accessCache = createMockAccessCache();
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PlanAdminService,
        { provide: getRepositoryToken(SubscriptionPlan), useValue: plans },
        { provide: getRepositoryToken(Subscription), useValue: subscriptions },
        { provide: PlatformAdminAuditService, useValue: audit },
        { provide: TenantContextService, useValue: tenantContext },
        { provide: AccessCacheService, useValue: accessCache },
      ],
    }).compile();
    service = moduleRef.get(PlanAdminService);
  });

  afterEach(() => jest.clearAllMocks());

  it('get throws NOT_FOUND for an unknown plan', async () => {
    plans.findOne.mockResolvedValueOnce(null);
    await expect(service.get('x')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  // FND-015 — plan create/update/activate/deactivate previously wrote NO audit entry.
  describe('FND-015 — audit trail', () => {
    it('audits a successful create', async () => {
      plans.save.mockResolvedValueOnce(plan());
      await service.create({
        name: 'Starter',
        price: 99,
        billingCycle: 'MONTHLY',
      } as any);

      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.create',
          userId: 'super-admin-1',
          entityType: 'subscription_plan',
          entityId: 'plan-1',
          before: null,
          after: expect.objectContaining({ name: 'Starter', price: '99.00' }),
        }),
      );
    });

    it('audits a successful name/is_active-only update (not in use)', async () => {
      plans.findOne.mockResolvedValueOnce(plan());
      subscriptions.count.mockResolvedValueOnce(0); // isInUse → false, but never even checked since no term changes
      plans.save.mockImplementationOnce(async (p: any) => p);

      await service.update('plan-1', { name: 'Starter Plus' } as any);

      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.update',
          userId: 'super-admin-1',
          entityType: 'subscription_plan',
          entityId: 'plan-1',
          before: expect.objectContaining({ name: 'Starter' }),
          after: expect.objectContaining({ name: 'Starter Plus' }),
        }),
      );
    });

    it('audits a REJECTED term change on an in-use plan (AD-14: refusals recorded too)', async () => {
      plans.findOne.mockResolvedValueOnce(plan());
      subscriptions.count.mockResolvedValueOnce(3); // in use

      await expect(
        service.update('plan-1', { price: 199 } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });

      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.update_rejected',
          userId: 'super-admin-1',
          entityType: 'subscription_plan',
          entityId: 'plan-1',
        }),
      );
      expect(plans.save).not.toHaveBeenCalled();
    });

    it('audits activate and deactivate with distinct action values', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ is_active: false }));
      plans.save.mockImplementationOnce(async (p: any) => p);
      await service.setActive('plan-1', true);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.activate',
          before: { isActive: false },
          after: { isActive: true },
        }),
      );

      plans.findOne.mockResolvedValueOnce(plan({ is_active: true }));
      plans.save.mockImplementationOnce(async (p: any) => p);
      await service.setActive('plan-1', false);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.deactivate',
          before: { isActive: true },
          after: { isActive: false },
        }),
      );
    });
  });

  // VER-014 (REQ-PLAN-009) — update() only had audit-side coverage; the
  // actual field-patch business logic (the happy path where terms DO change)
  // was untested.
  describe('update (VER-014 — REQ-PLAN-009)', () => {
    it('applies economic-term changes on a plan that is NOT in use (the happy path — only the rejection case had coverage before)', async () => {
      plans.findOne.mockResolvedValueOnce(plan());
      subscriptions.count.mockResolvedValueOnce(0); // not in use
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.update('plan-1', {
        price: 149,
        maxUsers: 10,
      } as any);

      expect(result.price).toBe('149.00');
      expect(result.max_users).toBe(10);
      expect(plans.save).toHaveBeenCalled();
    });

    it('patches EVERY field the DTO declares, leaving unspecified fields untouched', async () => {
      plans.findOne.mockResolvedValueOnce(
        plan({ max_ai_tokens: '1000', max_whatsapp_messages: 500 }),
      );
      subscriptions.count.mockResolvedValueOnce(0);
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.update('plan-1', {
        maxAiTokens: 5000,
      } as any);

      expect(result.max_ai_tokens).toBe('5000');
      expect(result.max_whatsapp_messages).toBe(500); // untouched
      expect(result.name).toBe('Starter'); // untouched
    });

    it('name/is_active edits on an IN-USE plan are allowed without even checking isInUse (presentational fields are never frozen)', async () => {
      plans.findOne.mockResolvedValueOnce(plan());
      plans.save.mockImplementationOnce(async (p: any) => p);

      await service.update('plan-1', { name: 'Renamed' } as any);

      expect(subscriptions.count).not.toHaveBeenCalled();
      expect(plans.save).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Renamed' }),
      );
    });

    it('a term value IDENTICAL to the current one is not treated as a change — does not trigger the in-use check', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ price: '99.00' }));
      plans.save.mockImplementationOnce(async (p: any) => p);

      await service.update('plan-1', { price: 99 } as any); // same value, just re-sent

      expect(subscriptions.count).not.toHaveBeenCalled();
    });

    it('isInUse counts only non-CANCELLED, non-deleted subscriptions referencing the plan', async () => {
      await service.isInUse('plan-1');
      expect(subscriptions.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.arrayContaining([
            expect.objectContaining({ plan: { id: 'plan-1' } }),
          ]),
        }),
      );
    });

    it('FIN-S7: a plan that is only a scheduled downgrade target is also in use', async () => {
      await service.isInUse('plan-1');
      expect(subscriptions.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.arrayContaining([
            expect.objectContaining({ pending_plan: { id: 'plan-1' } }),
          ]),
        }),
      );
    });

    // Regression: an explicit `null` used to be collapsed into `undefined`
    // ("field omitted") before it ever reached the entity, so there was no
    // way to reset a previously-finite limit back to unlimited via the API.
    it('an explicit null on a limit field clears it back to unlimited on a plan that is NOT in use', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ max_users: 50 }));
      subscriptions.count.mockResolvedValueOnce(0);
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.update('plan-1', {
        maxUsers: null,
      } as any);

      expect(result.max_users).toBeNull();
    });

    it('an explicit null on a limit field is treated as a term change and blocked on an IN-USE plan', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ max_users: 50 }));
      subscriptions.count.mockResolvedValueOnce(3); // in use

      await expect(
        service.update('plan-1', { maxUsers: null } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(plans.save).not.toHaveBeenCalled();
    });
  });

  describe('is_in_use enrichment (admin catalogue views) — T042 (P7-1, NPLUS-001)', () => {
    /**
     * Wires `subscriptions.createQueryBuilder()` to return the grouped
     * `{ planId }` rows `withUsageFlag`'s real query would produce for the
     * next call — the raw-row equivalent of the old per-plan
     * `subscriptions.count.mockResolvedValueOnce(n)`. `planIdsInUse` is the
     * full set of distinct plan ids the grouped query would return (i.e.
     * every plan with at least one non-cancelled, non-deleted subscription).
     */
    function mockGroupedUsage(planIdsInUse: string[]) {
      const qb = createMockQueryBuilder();
      qb.getRawMany = jest.fn(async () =>
        planIdsInUse.map((id) => ({ planId: id })),
      );
      subscriptions.createQueryBuilder.mockReturnValueOnce(qb);
      return qb;
    }

    it('listAll() marks a plan with active subscribers as is_in_use', async () => {
      plans.find.mockResolvedValueOnce([plan({ id: 'plan-1' })]);
      mockGroupedUsage(['plan-1']);

      const [result] = await service.listAll();

      expect(result.is_in_use).toBe(true);
    });

    it('listAll() marks a plan with only CANCELLED subscriptions as NOT is_in_use', async () => {
      // The grouped query filters status != CANCELLED, so a plan referenced
      // only by cancelled subscriptions never appears in the returned rows —
      // simulated here by simply omitting it from the "in use" set.
      plans.find.mockResolvedValueOnce([plan({ id: 'plan-1' })]);
      mockGroupedUsage([]);

      const [result] = await service.listAll();

      expect(result.is_in_use).toBe(false);
    });

    it('listAll() marks a plan with only soft-deleted subscriptions as NOT is_in_use', async () => {
      // createQueryBuilder auto-injects `deleted_at IS NULL` for the main
      // alias (Subscription has @DeleteDateColumn) — a plan referenced only
      // by soft-deleted rows is excluded the same way a cancelled-only plan is.
      plans.find.mockResolvedValueOnce([plan({ id: 'plan-1' })]);
      mockGroupedUsage([]);

      const [result] = await service.listAll();

      expect(result.is_in_use).toBe(false);
    });

    it('listAll() marks a plan with zero subscriptions of any kind as NOT is_in_use', async () => {
      plans.find.mockResolvedValueOnce([plan({ id: 'plan-1' })]);
      mockGroupedUsage([]);

      const [result] = await service.listAll();

      expect(result.is_in_use).toBe(false);
    });

    it('listAll() with zero plans never queries subscriptions at all', async () => {
      plans.find.mockResolvedValueOnce([]);

      const result = await service.listAll();

      expect(result).toEqual([]);
      expect(subscriptions.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('getAdminView() enriches a single plan the same way', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ id: 'plan-1' }));
      mockGroupedUsage(['plan-1']);

      const result = await service.getAdminView('plan-1');

      expect(result.is_in_use).toBe(true);
      expect(result.name).toBe('Starter');
    });

    it('correctly distinguishes multiple plans from one grouped query — no cross-plan bleed', async () => {
      plans.find.mockResolvedValueOnce([
        plan({ id: 'plan-1' }),
        plan({ id: 'plan-2' }),
        plan({ id: 'plan-3' }),
      ]);
      mockGroupedUsage(['plan-1', 'plan-3']);

      const results = await service.listAll();

      expect(results.map((r) => ({ id: r.id, inUse: r.is_in_use }))).toEqual([
        { id: 'plan-1', inUse: true },
        { id: 'plan-2', inUse: false },
        { id: 'plan-3', inUse: true },
      ]);
    });

    it('statement count: exactly 2 (one plans read, one grouped subscriptions query) regardless of plan count', async () => {
      plans.find.mockResolvedValueOnce([
        plan({ id: 'plan-1' }),
        plan({ id: 'plan-2' }),
        plan({ id: 'plan-3' }),
      ]);
      const qb = mockGroupedUsage(['plan-1']);

      await service.listAll();

      expect(plans.find).toHaveBeenCalledTimes(1);
      expect(subscriptions.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(qb.getRawMany).toHaveBeenCalledTimes(1);
      expect(subscriptions.count).not.toHaveBeenCalled(); // no per-plan fallback
    });

    it('the grouped query filters status != CANCELLED and lets TypeORM inject the soft-delete predicate', async () => {
      plans.find.mockResolvedValueOnce([plan({ id: 'plan-1' })]);
      const qb = mockGroupedUsage(['plan-1']);

      await service.listAll();

      expect(qb.where).toHaveBeenCalledWith('s.status != :cancelled', {
        cancelled: 'CANCELLED',
      });
      // Hand-writing `deleted_at IS NULL` here would defeat the point (R-03) —
      // it must come from the query builder's own soft-delete handling, so
      // this spec asserts it is NEVER present in a manually-added predicate.
      const whereCalls = [...qb.where.mock.calls, ...qb.andWhere.mock.calls];
      expect(whereCalls.some(([sql]) => /deleted_at/i.test(String(sql)))).toBe(
        false,
      );
    });
  });

  // Phase 0.2 — limitDeclarations (plan §8)
  describe('plan form limits (six managed limits)', () => {
    it('create() stores all six form limits in their columns (bigint ones as strings)', async () => {
      plans.save.mockImplementationOnce(async (p: any) => p);
      await service.create({
        name: 'Pro',
        price: 10,
        billingCycle: 'MONTHLY',
        maxStorageBytes: 5368709120,
        maxAiTokens: 2000000,
        maxUsers: 10,
        maxCampaigns: 20,
        maxBranches: 3,
        maxAppointments: 500,
      } as any);
      expect(plans.create).toHaveBeenCalledWith(
        expect.objectContaining({
          max_storage_bytes: '5368709120',
          max_ai_tokens: '2000000',
          max_users: 10,
          max_campaigns: 20,
          max_branches: 3,
          max_appointments: 500,
        }),
      );
    });

    it('create() stores unlimited as NULL plus a declaration, and leaves hidden legacy columns undefined', async () => {
      plans.save.mockImplementationOnce(async (p: any) => p);
      await service.create({
        name: 'Enterprise',
        price: 10,
        billingCycle: 'MONTHLY',
        maxUsers: null,
        maxStorageBytes: null,
        limitDeclarations: {
          maxUsers: 'unlimited',
          maxStorageBytes: 'unlimited',
        },
      } as any);
      const arg = plans.create.mock.calls[0][0];
      expect(arg.max_users).toBeNull();
      expect(arg.max_storage_bytes).toBeNull();
      expect(arg.limit_declarations).toEqual({
        max_users: 'unlimited',
        max_storage_bytes: 'unlimited',
      });
      expect(arg.max_whatsapp_messages).toBeUndefined();
    });

    it('update() of only the six form limits leaves hidden legacy columns untouched', async () => {
      plans.findOne.mockResolvedValueOnce(
        plan({
          max_whatsapp_messages: 777,
          max_customers: 42,
          max_invoices: 9,
        }),
      );
      subscriptions.count.mockResolvedValueOnce(0);
      plans.save.mockImplementationOnce(async (p: any) => p);
      const result = await service.update('plan-1', {
        maxUsers: 8,
        maxCampaigns: null,
      } as any);
      expect(result.max_users).toBe(8);
      expect((result as any).max_campaigns).toBeNull();
      expect((result as any).max_whatsapp_messages).toBe(777);
      expect((result as any).max_customers).toBe(42);
      expect((result as any).max_invoices).toBe(9);
    });
  });

  describe('limitDeclarations (Phase 0.2)', () => {
    it('create() rejects a declaration on a legacy limit', async () => {
      await expect(
        service.create({
          name: 'Starter',
          price: 99,
          billingCycle: 'MONTHLY',
          limitDeclarations: { maxCustomers: 'unlimited' },
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(plans.save).not.toHaveBeenCalled();
    });

    it('update() rejects a legacy declaration but keeps stored legacy declarations', async () => {
      plans.findOne.mockResolvedValueOnce(
        plan({ limit_declarations: { max_customers: 'unlimited', max_branches: 'unlimited' } }),
      );
      plans.save.mockImplementationOnce(async (p: any) => p);
      const result = await service.update('plan-1', {
        limitDeclarations: { maxUsers: 'unlimited' },
      } as any);
      expect(result.limit_declarations).toEqual({
        max_customers: 'unlimited',
        max_users: 'unlimited',
      });
      plans.findOne.mockResolvedValueOnce(plan());
      await expect(
        service.update('plan-1', { limitDeclarations: { maxEmails: 'unlimited' } } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('create() translates a camelCase DTO key to its snake_case column', async () => {
      plans.save.mockImplementationOnce(async (p: any) => p);

      await service.create({
        name: 'Starter',
        price: 99,
        billingCycle: 'MONTHLY',
        limitDeclarations: { maxBranches: 'unlimited' },
      } as any);

      expect(plans.create).toHaveBeenCalledWith(
        expect.objectContaining({
          limit_declarations: { max_branches: 'unlimited' },
        }),
      );
    });

    it('create() rejects an unknown limitDeclarations key', async () => {
      await expect(
        service.create({
          name: 'Starter',
          price: 99,
          billingCycle: 'MONTHLY',
          limitDeclarations: { notARealField: 'unlimited' },
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(plans.save).not.toHaveBeenCalled();
    });

    it('create() rejects a value other than the literal "unlimited"', async () => {
      await expect(
        service.create({
          name: 'Starter',
          price: 99,
          billingCycle: 'MONTHLY',
          limitDeclarations: { maxBranches: 'infinite' },
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('update() sets limitDeclarations on an IN-USE plan WITHOUT checking isInUse — not a frozen term', async () => {
      plans.findOne.mockResolvedValueOnce(plan());
      plans.save.mockImplementationOnce(async (p: any) => p);

      await service.update('plan-1', {
        limitDeclarations: { maxBranches: 'unlimited' },
      } as any);

      expect(subscriptions.count).not.toHaveBeenCalled();
      expect(plans.save).toHaveBeenCalledWith(
        expect.objectContaining({
          limit_declarations: { max_branches: 'unlimited' },
        }),
      );
    });

    it('update() bundling limitDeclarations WITH an actual term change on an in-use plan is still rejected as a whole', async () => {
      plans.findOne.mockResolvedValueOnce(plan());
      subscriptions.count.mockResolvedValueOnce(3); // in use

      await expect(
        service.update('plan-1', {
          price: 199,
          limitDeclarations: { maxBranches: 'unlimited' },
        } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(plans.save).not.toHaveBeenCalled();
    });

    it('update() replaces the full declaration set rather than merging', async () => {
      plans.findOne.mockResolvedValueOnce(
        plan({
          limit_declarations: {
            max_branches: 'unlimited',
            max_users: 'unlimited',
          },
        }),
      );
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.update('plan-1', {
        limitDeclarations: { maxUsers: 'unlimited' },
      } as any);

      expect(result.limit_declarations).toEqual({ max_users: 'unlimited' });
    });

    it('update() with limitDeclarations: undefined leaves the existing declarations untouched', async () => {
      plans.findOne.mockResolvedValueOnce(
        plan({ limit_declarations: { max_branches: 'unlimited' } }),
      );
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.update('plan-1', { name: 'Renamed' } as any);

      expect(result.limit_declarations).toEqual({ max_branches: 'unlimited' });
    });

    it('snapshot (audit) includes limitDeclarations', async () => {
      plans.save.mockResolvedValueOnce(
        plan({ limit_declarations: { max_branches: 'unlimited' } }),
      );
      await service.create({
        name: 'Starter',
        price: 99,
        billingCycle: 'MONTHLY',
        limitDeclarations: { maxBranches: 'unlimited' },
      } as any);

      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          after: expect.objectContaining({
            limitDeclarations: { max_branches: 'unlimited' },
          }),
        }),
      );
    });
  });

  // VER-015 (REQ-PLAN-011) — deactivate must hide the plan from the catalogue
  // WITHOUT affecting existing subscribers (the class's own documented
  // guarantee) — proven here, not assumed.
  describe('insuranceEnabled — binary plan feature (2026-12-04)', () => {
    it('create() defaults insurance to OFF and stores an explicit ON', async () => {
      const base = { name: 'P', price: 10, billingCycle: 'MONTHLY' } as any;
      await service.create(base);
      expect(plans.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ insurance_enabled: false }),
      );
      await service.create({ ...base, insuranceEnabled: true });
      expect(plans.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ insurance_enabled: true }),
      );
    });

    it('update() switches insurance ON for an IN-USE plan (adds, never removes) and busts the access cache', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ insurance_enabled: false }));
      subscriptions.count.mockResolvedValue(3); // in use
      await service.update('plan-1', { insuranceEnabled: true } as any);
      expect(plans.save).toHaveBeenCalledWith(
        expect.objectContaining({ insurance_enabled: true }),
      );
      expect(accessCache.invalidateAll).toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.update',
          after: expect.objectContaining({ insuranceEnabled: true }),
        }),
      );
    });

    it('update() refuses switching insurance OFF on an IN-USE plan (422, audited, nothing saved)', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ insurance_enabled: true }));
      subscriptions.count.mockResolvedValue(3); // in use
      await expect(
        service.update('plan-1', { insuranceEnabled: false } as any),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
      expect(plans.save).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'platform_admin.plan.update_rejected',
        }),
      );
    });

    it('update() switches insurance OFF on a plan nobody uses', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ insurance_enabled: true }));
      subscriptions.count.mockResolvedValue(0);
      await service.update('plan-1', { insuranceEnabled: false } as any);
      expect(plans.save).toHaveBeenCalledWith(
        expect.objectContaining({ insurance_enabled: false }),
      );
    });

    it('re-sending the current OFF value on an in-use plan is not a removal', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ insurance_enabled: false }));
      subscriptions.count.mockResolvedValue(3);
      await service.update('plan-1', {
        name: 'Renamed',
        insuranceEnabled: false,
      } as any);
      expect(plans.save).toHaveBeenCalled();
    });
  });

  describe('deactivate — setActive(false) (VER-015 — REQ-PLAN-011)', () => {
    it('deactivating an IN-USE plan is ALLOWED — unlike a term change, availability is never frozen', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ is_active: true }));
      plans.save.mockImplementationOnce(async (p: any) => p);
      // Deliberately do NOT stub subscriptions.count — if setActive() ever
      // starts consulting isInUse(), this proves it currently does not.

      const result = await service.setActive('plan-1', false);

      expect(result.is_active).toBe(false);
      expect(subscriptions.count).not.toHaveBeenCalled();
    });

    it('deactivating does not touch any OTHER field on the plan (price/limits survive untouched)', async () => {
      plans.findOne.mockResolvedValueOnce(
        plan({ price: '199.00', max_users: 25 }),
      );
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.setActive('plan-1', false);

      expect(result.price).toBe('199.00');
      expect(result.max_users).toBe(25);
    });

    it('re-activating a deactivated plan (setActive(true)) is the exact mirror operation', async () => {
      plans.findOne.mockResolvedValueOnce(plan({ is_active: false }));
      plans.save.mockImplementationOnce(async (p: any) => p);

      const result = await service.setActive('plan-1', true);

      expect(result.is_active).toBe(true);
    });

    it('throws NOT_FOUND for an unknown plan id — never silently no-ops', async () => {
      plans.findOne.mockResolvedValueOnce(null);
      await expect(
        service.setActive('nonexistent', false),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });
  });
});
