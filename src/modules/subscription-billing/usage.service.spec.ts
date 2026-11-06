import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { UsageService } from './usage.service';
import { AccessControlService } from './access-control.service';
import { TenantUsageLimitOverrideService } from './tenant-usage-limit-override.service';
import { TenantEntitlementLedgerService } from './tenant-entitlement-ledger.service';
import { TenantMetricCreditsService } from './tenant-metric-credits.service';
import { SystemSettingService } from '../platform/system-setting.service';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { SubscriptionUsage } from '../../entities/SaaS-Core/SubscriptionUsage';
import { User } from '../../entities/Auth&RBAC/User';
import { USAGE_METRIC, COUNT_LIMIT } from './usage-metric';
import { ErrorCode } from '../../common/errors';
import {
  createMockRepository,
  MockRepository,
  createMockQueryBuilder,
  createMockEntityManager,
} from '../../../test/utils/mock-factories';

describe('UsageService', () => {
  let service: UsageService;
  let subscriptions: MockRepository;
  let usageRepo: MockRepository;
<<<<<<< HEAD
  let access: { isEnforced: jest.Mock; assertAccess: jest.Mock };
  let limitOverrides: { getActive: jest.Mock; getActiveMap: jest.Mock };
  let ledger: { capacityMap: jest.Mock };
  let credits: { tryDebit: jest.Mock; balanceMap: jest.Mock };
=======
  let access: { isEnforced: jest.Mock; assertAccess: jest.Mock; meteringPlan: jest.Mock };
  let limitOverrides: { getActive: jest.Mock; getActiveMap: jest.Mock };
  let ledger: { capacityMap: jest.Mock };
  let credits: { tryDebit: jest.Mock; balanceMap: jest.Mock; settle: jest.Mock; refundReservation: jest.Mock };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  let platformSettings: { getTyped: jest.Mock };

  /** The platform's standard access-denied error, as `assertAccess` raises it. */
  const denied = () =>
    Object.assign(new Error('no access'), {
      code: ErrorCode.NO_ACTIVE_SUBSCRIPTION,
    });

  beforeEach(async () => {
    subscriptions = createMockRepository();
    // T045 (015-db-api-efficiency-audit, P7-2/ORM-001): findCurrentSubscriptionWithPlan
    // now reads the tenant FK column via entity metadata (R-11 — Subscription
    // exposes no plain `tenantId` property), the same
    // `.metadata.findRelationWithPropertyPath` pattern used elsewhere in this
    // audit. `tenantId` matches the real column name (BaselineSchema
    // migration: `subscriptions."tenantId"`).
    (subscriptions as unknown as { metadata: unknown }).metadata = {
      name: 'Subscription',
      findRelationWithPropertyPath: (path: string) =>
        path === 'tenant' ? { joinColumns: [{ databaseName: 'tenantId' }] } : undefined,
    };
    usageRepo = createMockRepository();
    access = {
      isEnforced: jest.fn().mockResolvedValue(true),
      // Default: access IS allowed. A denial is programmed per-test.
      assertAccess: jest.fn().mockResolvedValue({ allowed: true }),
<<<<<<< HEAD
=======
      // Default: a plan-enforced decision made from `sub-1`. Unmetered grants
      // return null; a denial rejects (programmed per test).
      meteringPlan: jest.fn().mockResolvedValue({ subscriptionId: 'sub-1' }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    };
    // No active override in any existing scenario — preserves prior behavior.
    limitOverrides = {
      getActive: jest.fn().mockResolvedValue(null),
      getActiveMap: jest.fn().mockResolvedValue(new Map()),
    };
    // No purchased capacity/credits in any existing scenario — Phase 1.4's
    // additive terms default to their pre-Phase-1 no-op state (empty map =>
    // `?? 0`), so every pre-existing test's expected numbers are unchanged.
    ledger = { capacityMap: jest.fn().mockResolvedValue(new Map()) };
    credits = {
<<<<<<< HEAD
=======
      settle: jest.fn().mockResolvedValue({ debitedUnits: 0, overshootUnits: 0 }),
      refundReservation: jest.fn().mockResolvedValue(0),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      tryDebit: jest.fn().mockResolvedValue(false),
      balanceMap: jest.fn().mockResolvedValue(new Map()),
    };
    platformSettings = { getTyped: jest.fn().mockResolvedValue(5) };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        UsageService,
        { provide: getRepositoryToken(Subscription), useValue: subscriptions },
        { provide: getRepositoryToken(SubscriptionUsage), useValue: usageRepo },
        { provide: AccessControlService, useValue: access },
        { provide: TenantUsageLimitOverrideService, useValue: limitOverrides },
        { provide: TenantEntitlementLedgerService, useValue: ledger },
        { provide: TenantMetricCreditsService, useValue: credits },
        { provide: SystemSettingService, useValue: platformSettings },
      ],
    }).compile();
    service = moduleRef.get(UsageService);
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * T045 (015-db-api-efficiency-audit, P7-2): `findCurrentSubscriptionWithPlan`
   * now reads via `createQueryBuilder().getOne()`, not `findOne()` — but this
   * file also exercises `findCurrentSubscription` (a separate, still-`findOne`-
   * based private method, e.g. via `increment`/`release`), and many existing
   * tests don't know or care which one their code path actually uses. These
   * helpers prime BOTH mechanisms with the same row for exactly the next call,
   * so every pre-existing `subscriptions.findOne.mockResolvedValueOnce(...)` /
   * `mockResolvedValue(...)` call site keeps working unchanged regardless of
   * which private method it happens to exercise.
   */
  function mockCurrentSubscriptionOnce(row: unknown) {
    subscriptions.findOne.mockResolvedValueOnce(row as never);
    const qb = createMockQueryBuilder();
    qb.getOne = jest.fn().mockResolvedValue(row);
    subscriptions.createQueryBuilder.mockReturnValueOnce(qb);
    return qb;
  }

  function mockCurrentSubscriptionAlways(row: unknown) {
    subscriptions.findOne.mockResolvedValue(row as never);
    const qb = createMockQueryBuilder();
    qb.getOne = jest.fn().mockResolvedValue(row);
    subscriptions.createQueryBuilder.mockReturnValue(qb);
    return qb;
  }

  describe('increment', () => {
    it('is a no-op for a non-positive amount', async () => {
      await service.increment('t1', USAGE_METRIC.APPOINTMENTS, 0);
      expect(usageRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('RECORDS usage even when enforcement is off (free mode / override)', async () => {
      // "No plan cap applies" is not "do not count". This used to return early,
      // so the platform recorded nothing for exactly the tenants nobody was
      // billing — the operator's usage view read zero for every clinic running
      // on a super-admin grant. `incrementIfWithinLimit` already recorded on
      // this branch; the two now agree.
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
      subscriptions.findOne.mockResolvedValueOnce(null);
      await service.increment('t1', USAGE_METRIC.APPOINTMENTS, 1);
      // insert(orIgnore) + update => two query builders
      expect(usageRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    });

    it('still records usage when the tenant has no subscription', async () => {
      // Previously this returned early, so a clinic running on a super-admin
      // feature grant produced no usage rows at all and the platform was blind
      // to what it consumed. There is no plan to CAP it against, but that is a
      // reason not to enforce — not a reason not to count.
      subscriptions.findOne.mockResolvedValueOnce(null);
      await service.increment('t1', USAGE_METRIC.APPOINTMENTS, 1);
      // insert(orIgnore) + update => two query builders
      expect(usageRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
=======
      access.meteringPlan.mockResolvedValueOnce(null);
      mockCurrentSubscriptionOnce(null);
      await service.increment('t1', USAGE_METRIC.APPOINTMENTS, 1);
      // insert(orIgnore) + update => two query builders
      expect(usageRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    });

    it('still records usage when the tenant has no subscription', async () => {
      // Previously this returned early, so a clinic running on a super-admin
      // feature grant produced no usage rows at all and the platform was blind
      // to what it consumed. There is no plan to CAP it against, but that is a
      // reason not to enforce — not a reason not to count.
      mockCurrentSubscriptionOnce(null);
      await service.increment('t1', USAGE_METRIC.APPOINTMENTS, 1);
      // insert(orIgnore) + update => two query builders
      expect(usageRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    it('upserts then atomically increments the metric', async () => {
      mockCurrentSubscriptionOnce({ id: 'sub-1' });
      await service.increment('t1', USAGE_METRIC.APPOINTMENTS, 2);
      // insert(orIgnore) + update => two query builders
      expect(usageRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    });
  });

  describe('assertWithinLimit', () => {
    it('is a no-op when enforcement is off', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
=======
      access.meteringPlan.mockResolvedValueOnce(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      await expect(
        service.assertWithinLimit('t1', USAGE_METRIC.APPOINTMENTS),
      ).resolves.toBeUndefined();
      expect(subscriptions.findOne).not.toHaveBeenCalled();
    });

    it('allows unlimited metrics (null plan limit)', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_appointments: null },
      });
      await expect(
        service.assertWithinLimit('t1', USAGE_METRIC.APPOINTMENTS),
      ).resolves.toBeUndefined();
    });

    it('allows when usage stays within the plan limit', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_appointments: 100 },
      });
      usageRepo.findOne.mockResolvedValueOnce({ appointments_used: 50 });
      await expect(
        service.assertWithinLimit('t1', USAGE_METRIC.APPOINTMENTS, 10),
      ).resolves.toBeUndefined();
    });

    it('throws 422 when the increment would exceed the limit', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
        id: 'sub-1',
        plan: { max_appointments: 100 },
      });
      usageRepo.findOne.mockResolvedValueOnce({ appointments_used: 100 });
      await expect(
        service.assertWithinLimit('t1', USAGE_METRIC.APPOINTMENTS, 1),
      ).rejects.toMatchObject({
        code: ErrorCode.UNPROCESSABLE_ENTITY,
=======
      mockCurrentSubscriptionOnce({
        id: 'sub-1',
        plan: { max_appointments: 100 },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      });
      usageRepo.findOne.mockResolvedValueOnce({ appointments_used: 100 });
      await expect(
        service.assertWithinLimit('t1', USAGE_METRIC.APPOINTMENTS, 1),
      ).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });
    });
  });

  // BAO-06 — the cap check and the row it guards in ONE transaction, under a
  // tenant lock, with the count taken UNDER that lock.
  describe('withCountCap', () => {
    let manager: ReturnType<typeof createMockEntityManager>;
    const run = (
      overrides: {
        count?: jest.Mock;
        write?: jest.Mock;
        amount?: number;
        caps?: Parameters<UsageService['withCountCap']>[1];
      } = {},
    ) => {
      const count = overrides.count ?? jest.fn().mockResolvedValue(4);
      const write = overrides.write ?? jest.fn().mockResolvedValue('row');
      const order: string[] = [];
      manager.query.mockImplementation(async (sql: string) => {
        order.push(sql.includes('FOR NO KEY UPDATE') ? 'lock' : 'query');
        return [];
      });
      count.mockImplementation(async () => {
        order.push('count');
        return 4;
      });
      write.mockImplementation(async () => {
        order.push('write');
        return 'row';
      });
      return {
        order,
        count,
        write,
        result: service.withCountCap(
          't1',
          overrides.caps ?? [{ resource: 'customers' }],
          count,
          write,
          overrides.amount,
        ),
      };
    };

    // Inside the transaction the plan is read through the transaction's manager.
    const primeSub = (row: unknown) => {
      const qb = createMockQueryBuilder();
      qb.getOne = jest.fn().mockResolvedValue(row);
      manager.getRepository(Subscription).createQueryBuilder.mockReturnValue(qb);
    };

    beforeEach(() => {
      manager = createMockEntityManager();
      (subscriptions as unknown as { manager: unknown }).manager = {
        transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
      };
    });

    it('locks the tenant row, THEN counts, THEN writes — all on the one transaction manager', async () => {
      primeSub({ id: 'sub-1', plan: { max_customers: 5 } });
      const { order, count, write, result } = run();
      await expect(result).resolves.toBe('row');
      expect(order).toEqual(['lock', 'count', 'write']);
      expect(count).toHaveBeenCalledWith(manager);
      expect(write).toHaveBeenCalledWith(manager);
    });

    it('takes a lock that does not stall foreign-key checks of unrelated inserts (NO KEY UPDATE)', async () => {
      primeSub({ id: 'sub-1', plan: { max_customers: 5 } });
      await run().result;
      expect(manager.query).toHaveBeenCalledWith(
        'SELECT id FROM tenants WHERE id = $1 FOR NO KEY UPDATE',
        ['t1'],
      );
    });

    it('refuses (422) when the count read UNDER the lock leaves no room — and writes nothing', async () => {
      primeSub({ id: 'sub-1', plan: { max_customers: 4 } });
      const { write, result } = run();
      await expect(result).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });
      expect(write).not.toHaveBeenCalled();
    });

    it('admits exactly up to the cap: 4 existing + 1 new = 5 of 5', async () => {
      primeSub({ id: 'sub-1', plan: { max_customers: 5 } });
      await expect(run().result).resolves.toBe('row');
    });

    it('adds purchased capacity and an admin override, same formula as the other asserts', async () => {
      primeSub({ id: 'sub-1', plan: { max_customers: 4 } });
      ledger.capacityMap.mockResolvedValue(new Map([['customers', 1]]));
      await expect(run().result).resolves.toBe('row');
    });

    it('takes NO lock and counts nothing when no cap applies (free mode / trial / grant): write runs straight through', async () => {
      access.meteringPlan.mockResolvedValue(null);
      const { order, count, result } = run();
      await expect(result).resolves.toBe('row');
      expect(order).toEqual(['write']);
      expect(count).not.toHaveBeenCalled();
    });

    it('takes NO lock for an unlimited plan (null cap)', async () => {
      primeSub({ id: 'sub-1', plan: { max_customers: null } });
      const { order, result } = run();
      await expect(result).resolves.toBe('row');
      expect(order).toEqual(['write']);
    });

    it('one count serves several caps (a file counts against storage AND uploaded-files): the tighter binds', async () => {
      primeSub({
        id: 'sub-1',
        plan: { max_storage_bytes: 1000, max_uploaded_files: 6 },
      });
      const { write, result } = run({
        caps: [{ resource: 'storageBytes' }, { resource: 'uploadedFiles' }],
        amount: 3, // 4 + 3 = 7 > 6
      });
      await expect(result).rejects.toMatchObject({
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
      });
      expect(write).not.toHaveBeenCalled();
    });

    it('a denied tenant is refused by the centralized policy, before any lock', async () => {
      access.meteringPlan.mockRejectedValue(denied());
      const { order, result } = run();
      await expect(result).rejects.toMatchObject({
        code: ErrorCode.NO_ACTIVE_SUBSCRIPTION,
      });
      expect(order).toEqual([]);
    });

    it('refuses a reporting-only resource metric, as assertResourceWithinLimit does', async () => {
      await expect(
        service.withCountCap(
          't1',
          [{ resource: 'appointments' as never }],
          jest.fn(),
          jest.fn(),
        ),
      ).rejects.toThrow(/reporting-only/);
    });
  });

  describe('assertCountWithinLimit', () => {
    it('throws 422 when adding would exceed the absolute cap', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_users: 5 },
      });
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.USERS, 5),
      ).rejects.toMatchObject({
<<<<<<< HEAD
        code: ErrorCode.UNPROCESSABLE_ENTITY,
=======
        code: ErrorCode.USAGE_LIMIT_EXCEEDED,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      });
    });

    it('allows an unlimited count cap (null)', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_users: null },
      });
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.USERS, 999),
      ).resolves.toBeUndefined();
    });

    // Phase 1.4 (closes G2) — this method used to read ONLY the bare plan
    // column, so a paid "+1 branch" add-on displayed correctly in the usage
    // view but still 422'd here.
    it('honors purchased CAPACITY on top of the plan limit', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue({
=======
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_branches: 5 },
      });
      ledger.capacityMap.mockResolvedValue(new Map([['branches', 2]]));
      // effective limit = 5 (plan) + 2 (capacity) = 7. At 6 existing, +1 more fits.
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 6),
      ).resolves.toBeUndefined();
      // At 7 existing, +1 more would be the 8th — over the effective limit.
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 7),
<<<<<<< HEAD
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('honors an active OVERRIDE on top of the plan limit', async () => {
      subscriptions.findOne.mockResolvedValue({
=======
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
    });

    it('honors an active OVERRIDE on top of the plan limit', async () => {
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_branches: 5 },
      });
      limitOverrides.getActive.mockResolvedValue({ override_limit: '10' });
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 9),
      ).resolves.toBeUndefined();
    });

    it('asks the ledger for the correct capacity METRIC derived from the column', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_branches: 5 },
      });
      await service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 1);
<<<<<<< HEAD
      expect(limitOverrides.getActive).toHaveBeenCalledWith('t1', 'branches');
      expect(ledger.capacityMap).toHaveBeenCalledWith('t1');
=======
      expect(limitOverrides.getActive).toHaveBeenCalledWith(
        't1',
        'branches',
        undefined,
      );
      expect(ledger.capacityMap).toHaveBeenCalledWith('t1', undefined);
    });
  });

  // T045 (015-db-api-efficiency-audit, P7-2/ORM-001): findCurrentSubscriptionWithPlan
  // exercised directly through assertCountWithinLimit, the simplest public
  // wrapper — the mandatory per-site assertion set (identical result, empty
  // for non-match, empty for a foreign tenant, soft-delete exclusion left to
  // TypeORM rather than hand-written, statement count).
  describe('findCurrentSubscriptionWithPlan — T045 (P7-2, ORM-001)', () => {
    it('resolves an unlimited cap identically to before (a matching row)', async () => {
      mockCurrentSubscriptionOnce({ id: 'sub-1', plan: { max_users: null } });
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.USERS, 999),
      ).resolves.toBeUndefined();
    });

    it('no subscription (empty result) → allowed, no plan to compare against', async () => {
      // The enforcement path no longer picks a subscription itself: no plan
      // behind the decision (a grant, free mode, a trial) is `null` from the
      // authority, and the reporting path (below) reads "none" as unlimited.
      access.meteringPlan.mockResolvedValueOnce(null);
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.USERS, 999),
      ).resolves.toBeUndefined();
      expect(subscriptions.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('scopes strictly by the FK column resolved from metadata — a foreign tenant id never widens the filter', async () => {
      // The reporting read is the only remaining "newest non-cancelled" lookup.
      const qb = mockCurrentSubscriptionOnce(null);
      await service.getUnifiedBreakdown('other-tenant');
      expect(qb.where).toHaveBeenCalledWith('s."tenantId" = :tenantId', {
        tenantId: 'other-tenant',
      });
    });

    it('never hand-writes a deleted_at predicate — soft-delete exclusion is TypeORM auto-injection, not a copy that could drift', async () => {
      const qb = mockCurrentSubscriptionOnce({ id: 'sub-1', plan: { max_users: 5 } });
      await service.assertCountWithinLimit('t1', COUNT_LIMIT.USERS, 1);
      const allCalls = [...qb.where.mock.calls, ...qb.andWhere.mock.calls];
      expect(allCalls.some(([sql]) => /deleted_at/i.test(String(sql)))).toBe(false);
    });

    it('issues exactly one query (createQueryBuilder, not findOne) with limit(1), never take/skip', async () => {
      const qb = mockCurrentSubscriptionOnce({ id: 'sub-1', plan: { max_users: 5 } });
      await service.assertCountWithinLimit('t1', COUNT_LIMIT.USERS, 1);

      expect(subscriptions.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(subscriptions.findOne).not.toHaveBeenCalled();
      expect(qb.getOne).toHaveBeenCalledTimes(1);
      expect(qb.limit).toHaveBeenCalledWith(1);
      expect(qb.take).not.toHaveBeenCalled();
      expect(qb.skip).not.toHaveBeenCalled();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  });

  describe('getUsage / getBreakdown', () => {
    it('returns zeros when no usage row exists', async () => {
      mockCurrentSubscriptionOnce({ id: 'sub-1' });
      usageRepo.findOne.mockResolvedValueOnce(null);
      const u = await service.getUsage('t1');
      expect(u).toMatchObject({ appointmentsUsed: 0, aiTokensUsed: 0 });
    });

    it('computes remaining and percentUsed per metric', async () => {
      mockCurrentSubscriptionAlways({
        id: 'sub-1',
        plan: {
          id: 'p1',
          name: 'Pro',
          max_appointments: 100,
          max_ai_tokens: null,
          max_whatsapp_messages: 50,
          max_campaigns: 10,
        },
      });
      usageRepo.findOne.mockResolvedValue({
        appointments_used: 25,
        whatsapp_messages_used: 50,
        campaigns_used: 0,
        ai_tokens_used: '0',
      });
      const b = await service.getBreakdown('t1');
      expect(b.metrics.appointments).toMatchObject({
        used: 25,
        limit: 100,
        remaining: 75,
        percentUsed: 25,
        exceeded: false,
      });
      expect(b.metrics.aiTokens.limit).toBeNull();
      expect(b.metrics.whatsappMessages.remaining).toBe(0);
    });

    // Phase 1.4 — a metered metric's true remaining capacity includes any
    // prepaid credit balance, so reporting agrees with what
    // incrementIfWithinLimit would actually admit.
    it('extends the limit by the prepaid CREDIT balance once the plan allowance is exhausted', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue({
=======
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_appointments: 100 },
      });
      usageRepo.findOne.mockResolvedValue({ appointments_used: 100 });
      credits.balanceMap.mockResolvedValue(
        new Map([['APPOINTMENTS', { balanceUnits: 30 }]]),
      );

      const b = await service.getBreakdown('t1');

      expect(b.metrics.appointments).toMatchObject({
        used: 100,
        limit: 130, // 100 (plan) + 30 (credit)
        remaining: 30,
        exceeded: false,
        creditBalance: 30,
      });
    });

    it('exposes creditBalance as 0 (not undefined) when the tenant has never bought credit for a metric', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue({
=======
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_appointments: 100 },
      });
      usageRepo.findOne.mockResolvedValue({ appointments_used: 10 });
      credits.balanceMap.mockResolvedValue(new Map());

      const b = await service.getBreakdown('t1');

      expect(b.metrics.appointments.creditBalance).toBe(0);
    });
  });

  describe('getUnifiedBreakdown', () => {
    it('extends a metered metric line by the credit balance', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue({
=======
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_ai_tokens: '1000' },
      });
      usageRepo.findOne.mockResolvedValue({ ai_tokens_used: '1000' });
      credits.balanceMap.mockResolvedValue(
        new Map([['AI_TOKENS', { balanceUnits: 5000 }]]),
      );

      const out = await service.getUnifiedBreakdown('t1');

      expect(out.aiTokens).toMatchObject({
        used: 1000,
        limit: 6000, // 1000 (plan) + 5000 (credit)
        exceeded: false,
      });
    });

    it('extends a count-based resource line by purchased capacity', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue({
=======
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_customers: 50 },
      });
      usageRepo.findOne.mockResolvedValue(null);
      ledger.capacityMap.mockResolvedValue(new Map([['customers', 25]]));

      const out = await service.getUnifiedBreakdown('t1', { customers: 60 });

      expect(out.customers).toMatchObject({
        used: 60,
        limit: 75, // 50 (plan) + 25 (capacity)
        exceeded: false, // 60 <= 75
      });
    });

    it('with no credits/capacity purchased, behaves exactly as before Phase 1.4 (backward compatibility)', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue({
=======
      mockCurrentSubscriptionAlways({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_ai_tokens: '1000', max_customers: 50 },
      });
      usageRepo.findOne.mockResolvedValue({ ai_tokens_used: '400' });

      const out = await service.getUnifiedBreakdown('t1', { customers: 10 });

      expect(out.aiTokens.limit).toBe(1000);
      expect(out.customers.limit).toBe(50);
    });
  });

  // Plan §11 — the unified storage formula. Not yet wired into
  // FileUploadService (deliberately deferred — see the method's docblock);
  // tested standalone here.
  describe('effectiveStorageLimit', () => {
    it('is the plan bytes when it is lower than the platform ceiling', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_storage_bytes: '1000000' }, // 1 MB, well under the 5 GB default ceiling
      });
      const limit = await service.effectiveStorageLimit('t1');
      expect(limit).toBe(1_000_000);
    });

    it('is the platform ceiling when the plan bytes (+ addon) would exceed it', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_storage_bytes: String(100 * 1024 * 1024 * 1024) }, // 100 GB plan
      });
      platformSettings.getTyped.mockResolvedValueOnce(5); // 5 GB ceiling
      const limit = await service.effectiveStorageLimit('t1');
      expect(limit).toBe(5 * 1024 * 1024 * 1024);
    });

    it('adds purchased storageBytes capacity to the plan bytes before comparing to the ceiling', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_storage_bytes: '1000000' },
      });
      ledger.capacityMap.mockResolvedValueOnce(new Map([['storageBytes', 500_000]]));
      const limit = await service.effectiveStorageLimit('t1');
      expect(limit).toBe(1_500_000);
    });

    it('is unlimited-commercial (platform ceiling binds alone) when the plan column is null', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_storage_bytes: null },
      });
      platformSettings.getTyped.mockResolvedValueOnce(5);
      const limit = await service.effectiveStorageLimit('t1');
      expect(limit).toBe(5 * 1024 * 1024 * 1024);
    });

    it('falls back to the platform ceiling alone when the tenant has no subscription', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce(null);
=======
      mockCurrentSubscriptionOnce(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      platformSettings.getTyped.mockResolvedValueOnce(5);
      const limit = await service.effectiveStorageLimit('t1');
      expect(limit).toBe(5 * 1024 * 1024 * 1024);
    });
  });

  // FND-047: `incrementIfWithinLimit` is called from inside a caller's OPEN
  // `dataSource.transaction()` at 2 real call sites (campaigns, appointments),
  // passing its own `manager`. Every nested read this method makes — the
  // enforcement check, the subscription lookup, the override lookup, and (on
  // the free-mode/unlimited short-circuits) the raw-increment's own
  // subscription lookup — MUST route through that SAME manager. Otherwise each
  // nested read borrows a SECOND pool connection while the transaction already
  // holds a first one; under load (N concurrent transactions == pool size),
  // the pool is fully held by first connections and the second borrow can
  // never be satisfied — a permanent hang, reproduced live in
  // evidence/fnd-047-fix.md (10 concurrent requests, DB_POOL_MAX=10).
  describe('incrementIfWithinLimit — manager threading (FND-047)', () => {
    const metric = USAGE_METRIC.CAMPAIGNS;

    function primeAdmission(overrides: { affected?: number } = {}) {
      const insertQb = createMockQueryBuilder();
      const updateQb = createMockQueryBuilder();
      updateQb.execute.mockResolvedValueOnce({
        affected: overrides.affected ?? 1,
        raw: [],
      });
      usageRepo.createQueryBuilder
        .mockImplementationOnce(() => insertQb)
        .mockImplementationOnce(() => updateQb);
      return { insertQb, updateQb };
    }

    /**
     * Per-entity manager double: `manager.getRepository(Subscription)` and
     * `manager.getRepository(SubscriptionUsage)` return DISTINCT mocks, exactly
     * like the real EntityManager — a test that conflated the two would pass
     * for the wrong reason (both branches happening to default to `affected: 1`).
     */
    function newManager() {
      const managerSubscriptions = createMockRepository();
<<<<<<< HEAD
=======
      (managerSubscriptions as unknown as { metadata: unknown }).metadata = {
        name: 'Subscription',
        findRelationWithPropertyPath: (path: string) =>
          path === 'tenant' ? { joinColumns: [{ databaseName: 'tenantId' }] } : undefined,
      };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      const managerUsage = createMockRepository();
      const manager = createMockEntityManager(
        new Map<unknown, MockRepository>([
          [Subscription, managerSubscriptions],
          [SubscriptionUsage, managerUsage],
        ]),
      );
      return { manager, managerSubscriptions, managerUsage };
    }

<<<<<<< HEAD
    it('passes the manager through to access.isEnforced', async () => {
      const { manager, managerSubscriptions, managerUsage } = newManager();
      managerSubscriptions.findOne.mockResolvedValueOnce({
=======
    /**
     * T045: primes `repo.createQueryBuilder().getOne()` for exactly the next
     * call — `findCurrentSubscriptionWithPlan`'s mechanism, not `findOne`.
     */
    function mockSubscriptionWithPlanOnce(repo: MockRepository, row: unknown) {
      const qb = createMockQueryBuilder();
      qb.getOne = jest.fn().mockResolvedValue(row);
      repo.createQueryBuilder.mockReturnValueOnce(qb);
      return qb;
    }

    it('passes the manager through to access.meteringPlan', async () => {
      const { manager, managerSubscriptions, managerUsage } = newManager();
      mockSubscriptionWithPlanOnce(managerSubscriptions, {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-mgr',
        plan: { max_campaigns: 100 },
      });
      managerUsage.createQueryBuilder.mockImplementation(() =>
        createMockQueryBuilder(),
      );

      await service.incrementIfWithinLimit('t1', metric, 1, manager as any);

<<<<<<< HEAD
      expect(access.isEnforced).toHaveBeenCalledWith('t1', manager, [
        'campaigns',
      ]);
=======
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', manager, [
        'campaigns',
      ], expect.anything());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    it('resolves the subscription via manager.getRepository(Subscription), never the injected non-transactional repo', async () => {
      const { manager, managerSubscriptions, managerUsage } = newManager();
<<<<<<< HEAD
      managerSubscriptions.findOne.mockResolvedValueOnce({
=======
      mockSubscriptionWithPlanOnce(managerSubscriptions, {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-mgr',
        plan: { max_campaigns: 100 },
      });
      managerUsage.createQueryBuilder.mockImplementation(() =>
        createMockQueryBuilder(),
      );

      const result = await service.incrementIfWithinLimit(
        't1',
        metric,
        1,
        manager as any,
      );

<<<<<<< HEAD
      expect(managerSubscriptions.findOne).toHaveBeenCalledTimes(1);
      expect(subscriptions.findOne).not.toHaveBeenCalled();
=======
      expect(managerSubscriptions.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(subscriptions.createQueryBuilder).not.toHaveBeenCalled();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      expect(result).toEqual({ applied: true, used: 0, limit: 100, fundedBy: 'plan' });
    });

    it('performs the atomic insert+update against manager.getRepository(SubscriptionUsage), never the injected repo', async () => {
      const { manager, managerSubscriptions, managerUsage } = newManager();
<<<<<<< HEAD
      managerSubscriptions.findOne.mockResolvedValueOnce({
=======
      mockSubscriptionWithPlanOnce(managerSubscriptions, {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-mgr',
        plan: { max_campaigns: 100 },
      });
      managerUsage.createQueryBuilder.mockImplementation(() =>
        createMockQueryBuilder(),
      );

      await service.incrementIfWithinLimit('t1', metric, 1, manager as any);

      expect(managerUsage.createQueryBuilder).toHaveBeenCalledTimes(2); // insert + update
      expect(usageRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('passes the manager through to limitOverrides.getActive', async () => {
      const { manager, managerSubscriptions, managerUsage } = newManager();
<<<<<<< HEAD
      managerSubscriptions.findOne.mockResolvedValueOnce({
=======
      mockSubscriptionWithPlanOnce(managerSubscriptions, {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-mgr',
        plan: { max_campaigns: 100 },
      });
      managerUsage.createQueryBuilder.mockImplementation(() =>
        createMockQueryBuilder(),
      );

      await service.incrementIfWithinLimit('t1', metric, 1, manager as any);

      expect(limitOverrides.getActive).toHaveBeenCalledWith(
        't1',
        metric,
        manager,
      );
    });

    it('free-mode short-circuit: the raw increment subscription lookup also uses the manager', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
=======
      // an unmetered decision skips the plan load (loadPlanSubscription)
      // entirely — only rawIncrement's plain findCurrentSubscription (still
      // findOne-based) runs, so this mock is unaffected by T045.
      access.meteringPlan.mockResolvedValueOnce(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      const { manager, managerSubscriptions, managerUsage } = newManager();
      managerSubscriptions.findOne.mockResolvedValueOnce({ id: 'sub-mgr' });
      managerUsage.createQueryBuilder.mockImplementation(() =>
        createMockQueryBuilder(),
      );

      const result = await service.incrementIfWithinLimit(
        't1',
        metric,
        1,
        manager as any,
      );

      expect(managerSubscriptions.findOne).toHaveBeenCalledTimes(1);
      expect(subscriptions.findOne).not.toHaveBeenCalled();
      expect(result.applied).toBe(true);
    });

    it('unlimited-plan short-circuit: the raw increment subscription lookup also uses the manager', async () => {
      const { manager, managerSubscriptions, managerUsage } = newManager();
<<<<<<< HEAD
      managerSubscriptions.findOne
        .mockResolvedValueOnce({ id: 'sub-mgr', plan: { max_campaigns: null } }) // resolveSubscription
        .mockResolvedValueOnce({ id: 'sub-mgr' }); // rawIncrement's findCurrentSubscription
=======
      // Two DIFFERENT downstream calls in sequence: requirePlanOrDeny's
      // findCurrentSubscriptionWithPlan (createQueryBuilder, T045) resolves
      // the plan (unlimited), then rawIncrement's findCurrentSubscription
      // (still findOne) resolves the scope for the actual increment.
      mockSubscriptionWithPlanOnce(managerSubscriptions, {
        id: 'sub-mgr',
        plan: { max_campaigns: null },
      });
      managerSubscriptions.findOne.mockResolvedValueOnce({ id: 'sub-mgr' }); // rawIncrement's findCurrentSubscription
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      managerUsage.createQueryBuilder.mockImplementation(() =>
        createMockQueryBuilder(),
      );

      const result = await service.incrementIfWithinLimit(
        't1',
        metric,
        1,
        manager as any,
      );

      expect(subscriptions.findOne).not.toHaveBeenCalled();
<<<<<<< HEAD
=======
      expect(subscriptions.createQueryBuilder).not.toHaveBeenCalled();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      expect(result).toEqual({ applied: true, used: 0, limit: null, fundedBy: 'plan' });
    });

    it('omits the manager for standalone callers (AI/WhatsApp execution — unchanged)', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_campaigns: 100 },
      });
      primeAdmission();

      await service.incrementIfWithinLimit('t1', metric, 1);

<<<<<<< HEAD
      expect(access.isEnforced).toHaveBeenCalledWith('t1', undefined, [
        'campaigns',
      ]);
=======
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', undefined, [
        'campaigns',
      ], expect.anything());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      expect(limitOverrides.getActive).toHaveBeenCalledWith(
        't1',
        metric,
        undefined,
      );
<<<<<<< HEAD
      expect(subscriptions.findOne).toHaveBeenCalledTimes(1);
    });

    it('admits when the atomic UPDATE affects a row (one below the limit)', async () => {
      subscriptions.findOne.mockResolvedValueOnce({
=======
      // T045: findCurrentSubscriptionWithPlan reads via createQueryBuilder
      // now, not findOne — this still proves the call went through
      // `this.subscriptions` directly (no manager threaded through).
      expect(subscriptions.createQueryBuilder).toHaveBeenCalledTimes(1);
    });

    it('admits when the atomic UPDATE affects a row (one below the limit)', async () => {
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_campaigns: 100 },
      });
      const { updateQb } = primeAdmission({ affected: 1 });

      const result = await service.incrementIfWithinLimit('t1', metric, 1);

      expect(result).toEqual({ applied: true, used: 0, limit: 100, fundedBy: 'plan' });
      expect(updateQb.where).toHaveBeenCalledWith(
        expect.stringContaining('<= :limit'),
        expect.objectContaining({ amount: 1, limit: 100 }),
      );
    });

    it('refuses (applied: false, fundedBy: none) when the atomic UPDATE affects zero rows and no credit covers it', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_campaigns: 100 },
      });
      primeAdmission({ affected: 0 });
      usageRepo.findOne.mockResolvedValueOnce({ campaigns_used: 100 });
      // credits.tryDebit defaults to false in this suite's beforeEach.

      const result = await service.incrementIfWithinLimit('t1', metric, 1);

      expect(result).toEqual({ applied: false, used: 100, limit: 100, fundedBy: 'none' });
    });

    it('falls back to a prepaid credit when the plan allowance is exhausted (plan §9 spillover)', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_campaigns: 100 },
      });
      const insertQb = createMockQueryBuilder();
      const updateQb = createMockQueryBuilder();
      updateQb.execute.mockResolvedValueOnce({ affected: 0, raw: [] }); // plan UPDATE misses
      const rawIncrementInsertQb = createMockQueryBuilder();
      const rawIncrementUpdateQb = createMockQueryBuilder(); // rawIncrement's own insert+update
      usageRepo.createQueryBuilder
        .mockImplementationOnce(() => insertQb) // incrementIfWithinLimit's upsert
        .mockImplementationOnce(() => updateQb) // incrementIfWithinLimit's guarded UPDATE (misses)
        .mockImplementationOnce(() => rawIncrementInsertQb) // rawIncrement's upsert
        .mockImplementationOnce(() => rawIncrementUpdateQb); // rawIncrement's add
      credits.tryDebit.mockResolvedValueOnce(true);

      const result = await service.incrementIfWithinLimit('t1', metric, 1);

      expect(credits.tryDebit).toHaveBeenCalledWith('t1', metric, 1, undefined);
      expect(result).toEqual({ applied: true, used: 0, limit: 100, fundedBy: 'credit' });
      // rawIncrement's own two query builders (upsert + add) actually ran —
      // proving the credit-funded unit is genuinely recorded, not just
      // reported as applied.
      expect(rawIncrementUpdateQb.execute).toHaveBeenCalled();
    });

    it('a tenant-specific override raises the effective limit used in the atomic UPDATE', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValueOnce({
=======
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_campaigns: 100 },
      });
      limitOverrides.getActive.mockResolvedValueOnce({ override_limit: '150' });
      const { updateQb } = primeAdmission({ affected: 1 });

      const result = await service.incrementIfWithinLimit('t1', metric, 1);

      expect(result.limit).toBe(150);
      expect(updateQb.where).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ limit: 150 }),
      );
    });
  });

  /**
   * Admin free access — a tenant granted platform access by a super admin has
   * NO subscription by design, so metering must not demand one.
   *
   * Regression origin: `POST /whatsapp/templates/:id/send` failed with
   * "No active subscription found for this tenant" thrown from
   * `resolveSubscription()`, because enforcement was decided without regard to
   * how access had been granted.
   */
  describe('incrementIfWithinLimit — free-access tenants (no subscription)', () => {
    it('does NOT throw "No active subscription found" when enforcement is off and no subscription exists', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
      subscriptions.findOne.mockResolvedValue(null); // free-access tenant: no subscription
=======
      access.meteringPlan.mockResolvedValueOnce(null);
      mockCurrentSubscriptionAlways(null); // free-access tenant: no subscription
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      const result = await service.incrementIfWithinLimit(
        't1',
        USAGE_METRIC.WHATSAPP_MESSAGES,
        1,
      );

      expect(result).toEqual({ applied: true, used: 0, limit: null, fundedBy: 'plan' });
    });

    /**
     * Still fails closed — the usage layer remains the gate for worker and bot
     * paths that never pass through a guard — but the REFUSAL now comes from
     * the centralized policy, not from a subscription lookup.
     *
     * This test previously asserted `NOT_FOUND`, i.e. the literal
     * `404 No active subscription found for this tenant` this work exists to
     * remove. That response reached unauthenticated visitors on public booking
     * and guest chat, describing the clinic's billing internals to answer what
     * is simply an access denial.
     */
    it('refuses through the centralized policy, never with a bare NOT_FOUND', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce(null);
      access.assertAccess.mockRejectedValueOnce(denied());
=======
      access.meteringPlan.mockRejectedValueOnce(denied());
      mockCurrentSubscriptionOnce(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      await expect(
        service.incrementIfWithinLimit('t1', USAGE_METRIC.WHATSAPP_MESSAGES, 1),
      ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });

<<<<<<< HEAD
      expect(access.assertAccess).toHaveBeenCalledWith(
        't1',
        'whatsapp',
        expect.objectContaining({ surface: 'service' }),
      );
=======
      expect(access.meteringPlan).toHaveBeenCalledWith(
        't1',
        undefined,
        ['whatsapp'],
        expect.objectContaining({ surface: 'service' }),
      );
      // Nothing was consumed or recorded for the refused tenant.
      expect(usageRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    /**
     * BAO-03. The quota is enforced against the subscription the access
     * decision was made FROM — loaded by id — never against whatever
     * "newest non-cancelled" row the usage layer would pick on its own.
     */
    it('loads the subscription the decision named, by id', async () => {
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-decided' });
      const qb = mockCurrentSubscriptionOnce({
        id: 'sub-decided',
        plan: { max_campaigns: 100 },
      });

      await service.incrementIfWithinLimit('t1', USAGE_METRIC.CAMPAIGNS, 1);

      expect(qb.where).toHaveBeenCalledWith('s.id = :subscriptionId', {
        subscriptionId: 'sub-decided',
      });
    });

    it('fails closed when the decided-on subscription no longer exists', async () => {
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-gone' });
      mockCurrentSubscriptionOnce(null);

      await expect(
        service.incrementIfWithinLimit('t1', USAGE_METRIC.APPOINTMENTS, 1),
      ).rejects.toMatchObject({ code: ErrorCode.NO_ACTIVE_SUBSCRIPTION });
      expect(usageRepo.createQueryBuilder).not.toHaveBeenCalled();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    /**
     * The narrow window where enforcement is reported ON but access is
     * genuinely allowed and there is still no plan: shadow mode, or a grant
     * that landed between the two reads. Recording the usage and admitting is
     * correct — inventing a cap out of a missing subscription is not.
     */
<<<<<<< HEAD
    it('records and admits when access is allowed but no plan exists', async () => {
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValue(null);
      access.assertAccess.mockResolvedValueOnce({ allowed: false });
=======
    it('records and admits when a denial is only observed (shadow mode) and no plan exists', async () => {
      access.meteringPlan.mockResolvedValueOnce(null);
      mockCurrentSubscriptionAlways(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      await expect(
        service.incrementIfWithinLimit('t1', USAGE_METRIC.WHATSAPP_MESSAGES, 1),
      ).resolves.toEqual({ applied: true, used: 0, limit: null, fundedBy: 'plan' });
    });

    it('asks about the feature the metric belongs to — scoped, never a blanket bypass', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
      subscriptions.findOne.mockResolvedValue(null);
=======
      access.meteringPlan.mockResolvedValueOnce(null);
      mockCurrentSubscriptionAlways(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      await service.incrementIfWithinLimit(
        't1',
        USAGE_METRIC.WHATSAPP_MESSAGES,
        1,
      );
<<<<<<< HEAD
      expect(access.isEnforced).toHaveBeenCalledWith('t1', undefined, [
        'whatsapp',
      ]);

      access.isEnforced.mockResolvedValueOnce(false);
      await service.incrementIfWithinLimit('t1', USAGE_METRIC.APPOINTMENTS, 1);
      expect(access.isEnforced).toHaveBeenCalledWith('t1', undefined, [
        'appointments',
      ]);
=======
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', undefined, [
        'whatsapp',
      ], expect.anything());

      access.meteringPlan.mockResolvedValueOnce(null);
      await service.incrementIfWithinLimit('t1', USAGE_METRIC.APPOINTMENTS, 1);
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', undefined, [
        'appointments',
      ], expect.anything());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    // The `ai` half of the old `['ai', 'ai.assistant']` alias is gone: the
    // feature list is now DERIVED from each registry spec's `usageMetric`, so
    // there is no second hand-maintained list to keep in step, and `ai` is no
    // longer a key any route or catalog row uses.
    it('routes every metered metric through its own feature keys', async () => {
      for (const [metric, keys] of [
        [USAGE_METRIC.AI_TOKENS, ['ai.assistant']],
        [USAGE_METRIC.WHATSAPP_MESSAGES, ['whatsapp']],
        [USAGE_METRIC.APPOINTMENTS, ['appointments']],
        [USAGE_METRIC.CAMPAIGNS, ['campaigns']],
      ] as const) {
<<<<<<< HEAD
        access.isEnforced.mockResolvedValueOnce(false);
        subscriptions.findOne.mockResolvedValue(null);
        await service.incrementIfWithinLimit('t1', metric, 1);
        expect(access.isEnforced).toHaveBeenCalledWith('t1', undefined, keys);
=======
        access.meteringPlan.mockResolvedValueOnce(null);
        mockCurrentSubscriptionAlways(null);
        await service.incrementIfWithinLimit('t1', metric, 1);
        expect(access.meteringPlan).toHaveBeenCalledWith('t1', undefined, keys, expect.anything());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      }
    });
  });

  /**
   * Count-based caps (`max_branches`, `max_users`) and the read-only breakdowns
   * used to ask the UNSCOPED enforcement question and then hard-require a
   * subscription. For a clinic running on a super-admin grant that produced a
   * bare `404 No active subscription found for this tenant` from branch
   * creation, staff invites, `GET /usage/breakdown`, the AI usage tool and the
   * billing-upgrade estimate — the same class of split the metered paths were
   * fixed for in 2026-08, left unfixed on these.
   */
  describe('count caps and breakdowns for tenants with no plan', () => {
    it('asks the capability-scoped question for a branch cap', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
      await service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 5);
      expect(access.isEnforced).toHaveBeenCalledWith('t1', undefined, [
        'branches',
      ]);
=======
      access.meteringPlan.mockResolvedValueOnce(null);
      await service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 5);
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', undefined, [
        'branches',
      ], expect.anything());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    it('asks the capability-scoped question for a seat cap', async () => {
      const manager = createMockEntityManager();
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
      await service.assertUserSeatWithinLimit('t1', manager as never);
      expect(access.isEnforced).toHaveBeenCalledWith('t1', manager, ['staff']);
    });

    it('does not refuse a branch when there is no plan to cap against', async () => {
      access.isEnforced.mockResolvedValue(true); // denied tenants stay enforced
      subscriptions.findOne.mockResolvedValue(null);
=======
      access.meteringPlan.mockResolvedValueOnce(null);
      await service.assertUserSeatWithinLimit('t1', manager as never);
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', manager, ['staff'], expect.anything());
    });

    it('does not refuse a branch when there is no plan to cap against', async () => {
      access.meteringPlan.mockResolvedValue(null); // a grant with no plan behind it
      mockCurrentSubscriptionAlways(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      await expect(
        service.assertCountWithinLimit('t1', COUNT_LIMIT.BRANCHES, 5),
      ).resolves.toBeUndefined();
    });

    it('does not refuse a seat when there is no plan to cap against', async () => {
      const manager = createMockEntityManager();
<<<<<<< HEAD
      access.isEnforced.mockResolvedValue(true);
=======
      access.meteringPlan.mockResolvedValue(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      await expect(
        service.assertUserSeatWithinLimit('t1', manager as never),
      ).resolves.toBeUndefined();
    });

    // Phase 1.4 (closes G2) — same fix as the other two count-based asserts.
    it('honors purchased CAPACITY on top of the seat cap', async () => {
      const managerSubscriptions = createMockRepository();
      const managerUsers = createMockRepository();
<<<<<<< HEAD
      managerSubscriptions.findOne.mockResolvedValueOnce({
        id: 'sub-1',
        plan: { max_users: 5 },
      });
=======
      // The seat cap loads the subscription the access decision named, by id
      // (BAO-03), through the same query-builder path as every other cap.
      const subQb = createMockQueryBuilder();
      subQb.getOne = jest.fn().mockResolvedValue({
        id: 'sub-1',
        plan: { max_users: 5 },
      });
      managerSubscriptions.createQueryBuilder.mockReturnValueOnce(subQb);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      managerUsers.count.mockResolvedValueOnce(6); // 6 existing seats
      const manager = createMockEntityManager(
        new Map<unknown, MockRepository>([
          [Subscription, managerSubscriptions],
          [User, managerUsers],
        ]),
      );
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
=======
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      ledger.capacityMap.mockResolvedValueOnce(new Map([['employees', 2]]));

      // effective = 5 (plan) + 2 (capacity) = 7; 6 existing + 1 fits.
      await expect(
        service.assertUserSeatWithinLimit('t1', manager as never),
      ).resolves.toBeUndefined();
      expect(ledger.capacityMap).toHaveBeenCalledWith('t1', manager);
      expect(limitOverrides.getActive).toHaveBeenCalledWith(
        't1',
        'employees',
        manager,
      );
    });

    it('reports an all-unlimited breakdown instead of throwing NOT_FOUND', async () => {
<<<<<<< HEAD
      subscriptions.findOne.mockResolvedValue(null);
=======
      mockCurrentSubscriptionAlways(null);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      usageRepo.findOne.mockResolvedValue({
        ai_tokens_used: '12',
        whatsapp_messages_used: 3,
        appointments_used: 0,
        campaigns_used: 0,
      });

      const breakdown = await service.getBreakdown('t1');

      expect(breakdown.planId).toBeNull();
      expect(breakdown.metrics.whatsappMessages).toMatchObject({
        used: 3,
        limit: null,
        exceeded: false,
      });
      // The recorded consumption is reported, not hidden behind a 404.
      expect(breakdown.metrics.aiTokens.used).toBe(12);
    });
  });

  // ──────────────── Count-based resource caps (plan §9 closure) ──────────── //

  describe('assertResourceWithinLimit', () => {
    it('enforces the plan column when the tenant is metered', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce({
=======
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_customers: 100 },
      });

      await expect(
        service.assertResourceWithinLimit('t1', 'customers', 100),
<<<<<<< HEAD
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('admits below the cap', async () => {
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce({
=======
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
    });

    it('admits below the cap', async () => {
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_customers: 100 },
      });

      await expect(
        service.assertResourceWithinLimit('t1', 'customers', 42),
      ).resolves.toBeUndefined();
    });

    /**
     * The whole point of scoping: a tenant on a super-admin CRM grant has no
     * plan and no cap, and must not be refused — nor asked for a subscription
     * that by design does not exist.
     */
    it('asks about the CAPABILITY the resource belongs to, not a blanket question', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(false);
      await service.assertResourceWithinLimit('t1', 'customers', 999_999);
      expect(access.isEnforced).toHaveBeenCalledWith('t1', undefined, ['crm']);
=======
      access.meteringPlan.mockResolvedValueOnce(null);
      await service.assertResourceWithinLimit('t1', 'customers', 999_999);
      expect(access.meteringPlan).toHaveBeenCalledWith('t1', undefined, ['crm'], expect.anything());
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      expect(subscriptions.findOne).not.toHaveBeenCalled();
    });

    it('treats a null plan column as unlimited', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce({
=======
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_knowledge_base_files: null },
      });

      await expect(
        service.assertResourceWithinLimit('t1', 'knowledgeBaseFiles', 10_000),
      ).resolves.toBeUndefined();
    });

    // Phase 1.4 (closes G2) — same fix as assertCountWithinLimit, generalized
    // to every ENFORCED_RESOURCE_LIMITS metric.
    it('honors purchased CAPACITY on top of the plan limit', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce({
=======
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_customers: 100 },
      });
      ledger.capacityMap.mockResolvedValueOnce(new Map([['customers', 20]]));
      // effective = 100 + 20 = 120; at 119 existing, +1 fits.
      await expect(
        service.assertResourceWithinLimit('t1', 'customers', 119),
      ).resolves.toBeUndefined();
    });

    it('honors an active OVERRIDE on top of the plan limit', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce({
=======
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_customers: 100 },
      });
      limitOverrides.getActive.mockResolvedValueOnce({ override_limit: '200' });
      await expect(
        service.assertResourceWithinLimit('t1', 'customers', 199),
      ).resolves.toBeUndefined();
    });

    it('still refuses once override + capacity are exhausted too', async () => {
<<<<<<< HEAD
      access.isEnforced.mockResolvedValueOnce(true);
      subscriptions.findOne.mockResolvedValueOnce({
=======
      access.meteringPlan.mockResolvedValueOnce({ subscriptionId: 'sub-1' });
      mockCurrentSubscriptionOnce({
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        id: 'sub-1',
        plan: { max_customers: 100 },
      });
      limitOverrides.getActive.mockResolvedValueOnce({ override_limit: '110' });
      ledger.capacityMap.mockResolvedValueOnce(new Map([['customers', 5]]));
      // effective = max(100, 110) + 5 = 115; at 115 existing, +1 exceeds it.
      await expect(
        service.assertResourceWithinLimit('t1', 'customers', 115),
<<<<<<< HEAD
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
=======
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    /**
     * A plan column existing is not a reason to refuse a write. Refusing to
     * record a payment that already cleared, or dropping an inbound customer
     * conversation, is worse than exceeding a soft cap — so those metrics are
     * reporting-only, and enforcing one is a coding error that must surface in
     * tests rather than in production.
     */
    it.each([
      'payments',
      'transactions',
      'invoices',
      'emails',
      'apiCalls',
      'conversations',
      'crmContacts',
      'aiRequests',
    ] as const)(
      'refuses to enforce the reporting-only metric "%s"',
      async (metric) => {
        await expect(
          service.assertResourceWithinLimit('t1', metric, 1),
        ).rejects.toThrow(/reporting-only/);
      },
    );
<<<<<<< HEAD
=======
  });

  describe('FIN-011 — credit-funded reservations', () => {
    it('settleCreditRemainder debits the remainder from the credit balance', async () => {
      await service.settleCreditRemainder('t1', USAGE_METRIC.AI_TOKENS, 499);
      expect(credits.settle).toHaveBeenCalledWith('t1', USAGE_METRIC.AI_TOKENS, 499);
    });

    it('settleCreditRemainder is a no-op for a non-positive remainder', async () => {
      await service.settleCreditRemainder('t1', USAGE_METRIC.AI_TOKENS, 0);
      expect(credits.settle).not.toHaveBeenCalled();
    });

    it('release gives a CREDIT-funded reservation back to the credit balance', async () => {
      await service.release('t1', USAGE_METRIC.AI_TOKENS, 1, 'credit');
      expect(credits.refundReservation).toHaveBeenCalledWith('t1', USAGE_METRIC.AI_TOKENS, 1);
    });

    it('release of a plan-funded reservation never touches credits', async () => {
      await service.release('t1', USAGE_METRIC.AI_TOKENS, 1);
      expect(credits.refundReservation).not.toHaveBeenCalled();
    });
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  });
});
