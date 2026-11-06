import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';

import { SubscriptionsProcessor } from './subscriptions.processor';
import { SubscriptionLifecycleService } from '../../modules/subscription-billing/subscription-lifecycle.service';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { User } from '../../entities/Auth&RBAC/User';
import { SubscriptionStatus } from '../../entities/enums';
import { EmailService } from '../../modules/email/email.service';
<<<<<<< HEAD
=======
import { RenewalService } from '../../modules/subscription-billing/renewal.service';
import { PendingPaymentExpiryService } from '../../modules/subscription-billing/pending-payment-expiry.service';
import { ScheduledPlanChangeService } from '../../modules/subscription-billing/scheduled-plan-change.service';
import { BillingModeService } from '../../modules/subscription-billing/billing-mode.service';
import { SystemSettingService } from '../../modules/platform/system-setting.service';
import { DistributedLockService } from '../../queue/distributed-lock.service';
import { MetricsService } from '../../metrics/metrics.service';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import {
  PlatformAdminAuditService,
  PLATFORM_ADMIN_AUDIT_ACTION,
} from '../../modules/platform/platform-admin-audit.service';
import {
  createMockRepository,
  createMockQueryBuilder,
  MockRepository,
} from '../../../test/utils/mock-factories';

describe('SubscriptionsProcessor', () => {
  let processor: SubscriptionsProcessor;
  let subscriptions: MockRepository;
  let users: MockRepository;
  let email: { sendSubscriptionNotification: jest.Mock };
  let audit: { record: jest.Mock };
<<<<<<< HEAD
=======
  let renewal: { processDueBills: jest.Mock };
  let pendingExpiry: { expireAbandoned: jest.Mock };
  let scheduledChanges: { applyDueDowngrades: jest.Mock };
  let lock: { acquire: jest.Mock; release: jest.Mock };
  let metrics: { setWorkerHeartbeat: jest.Mock };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  let qb: ReturnType<typeof createMockQueryBuilder>;

  const GRACE_DAYS = 14;

  beforeEach(async () => {
    subscriptions = createMockRepository();
    users = createMockRepository();
    qb = createMockQueryBuilder();
    (qb.getRawMany as jest.Mock).mockResolvedValue([]); // no operators by default
    (users.createQueryBuilder as jest.Mock).mockReturnValue(qb);
    email = { sendSubscriptionNotification: jest.fn() };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
<<<<<<< HEAD
=======
    renewal = {
      processDueBills: jest.fn().mockResolvedValue({
        due: 0,
        attempted: 0,
        settled: 0,
        declined: 0,
        skipped: 0,
      }),
    };
    pendingExpiry = {
      expireAbandoned: jest
        .fn()
        .mockResolvedValue({ scanned: 0, cancelled: 0, skipped: 0 }),
    };
    scheduledChanges = {
      applyDueDowngrades: jest
        .fn()
        .mockResolvedValue({ scanned: 0, applied: 0, skipped: 0 }),
    };
    lock = {
      acquire: jest.fn().mockResolvedValue('token'),
      release: jest.fn().mockResolvedValue(undefined),
    };
    metrics = { setWorkerHeartbeat: jest.fn() };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionsProcessor,
        // The real service: these cases pin the grace state machine end to end.
        SubscriptionLifecycleService,
        { provide: getRepositoryToken(Subscription), useValue: subscriptions },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: EmailService, useValue: email },
        { provide: PlatformAdminAuditService, useValue: audit },
<<<<<<< HEAD
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(GRACE_DAYS) } },
=======
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(GRACE_DAYS) },
        },
        { provide: RenewalService, useValue: renewal },
        { provide: PendingPaymentExpiryService, useValue: pendingExpiry },
        { provide: DistributedLockService, useValue: lock },
        { provide: MetricsService, useValue: metrics },
        { provide: ScheduledPlanChangeService, useValue: scheduledChanges },
        // Free-trial messaging OFF (the default): the lifecycle sweeps behave exactly
        // as they did before it existed, which is what these cases pin.
        {
          provide: SystemSettingService,
          useValue: { getTyped: jest.fn().mockResolvedValue(false) },
        },
        {
          provide: BillingModeService,
          useValue: { isPaidMode: jest.fn().mockResolvedValue(true) },
        },
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      ],
    }).compile();
    processor = moduleRef.get(SubscriptionsProcessor);
  });

  afterEach(() => jest.clearAllMocks());

  // `subscriptions.find` is called by process()'s existing due-count sweep
<<<<<<< HEAD
  // FIRST, then by the 4 new sweeps (warnExpiringSoon, transitionToGrace,
=======
  // FIRST, then by the 5 new sweeps (endNonRenewing, warnExpiringSoon, transitionToGrace,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  // warnGraceEndingSoon, transitionGraceExpired) in order — default every
  // call to empty so a test only has to prime the ONE call it cares about.
  function primeEmptyExcept(overrides: Partial<Record<number, unknown[]>>) {
    let call = 0;
    (subscriptions.find as jest.Mock).mockImplementation(async () => {
      const result = overrides[call] ?? [];
      call += 1;
      return result;
    });
  }

<<<<<<< HEAD
  it('counts subscriptions due for renewal grouped by tenant (pre-existing behavior, unchanged)', async () => {
    primeEmptyExcept({ 0: [{ tenant: { id: 't1' } }, { tenant: { id: 't1' } }, { tenant: { id: 't2' } }] });
    const result = await processor.process({} as any);
=======
  interface RenewalCheckResult {
    due: number;
    tenants: number;
    expiringSoonWarned: number;
    enteredGrace: number;
    graceEndingSoonWarned: number;
    graceExpired: number;
    downgradesApplied: number;
  }

  /** T082 — `process()`'s return type is now a union across the two jobs
   *  this queue carries; every test here exercises `renewalCheck`
   *  specifically (asserted via the job name below), so the shape is known. */
  async function runCheck(): Promise<RenewalCheckResult> {
    return processor.process({
      name: 'subscriptions.renewalCheck',
    } as any) as unknown as Promise<RenewalCheckResult>;
  }

  it('counts subscriptions due for renewal grouped by tenant (pre-existing behavior, unchanged)', async () => {
    primeEmptyExcept({
      0: [
        { tenant: { id: 't1' } },
        { tenant: { id: 't1' } },
        { tenant: { id: 't2' } },
      ],
    });
    const result = await runCheck();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    expect(result.due).toBe(3);
    expect(result.tenants).toBe(2);
  });

  it('returns zero when nothing is due', async () => {
    primeEmptyExcept({});
<<<<<<< HEAD
    const result = await processor.process({} as any);
=======
    const result = await runCheck();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    expect(result.due).toBe(0);
    expect(result.tenants).toBe(0);
  });

  it('pages through a full page followed by a partial page (L8)', async () => {
<<<<<<< HEAD
    const fullPage = Array.from({ length: 1000 }, (_, i) => ({ tenant: { id: `t${i % 3}` } }));
    const lastPage = [{ tenant: { id: 't0' } }, { tenant: { id: 't3' } }];
    primeEmptyExcept({ 0: fullPage, 1: lastPage });

    const result = await processor.process({} as any);
=======
    const fullPage = Array.from({ length: 1000 }, (_, i) => ({
      tenant: { id: `t${i % 3}` },
    }));
    const lastPage = [{ tenant: { id: 't0' } }, { tenant: { id: 't3' } }];
    primeEmptyExcept({ 0: fullPage, 1: lastPage });

    const result = await runCheck();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

    expect(result.due).toBe(1002);
    expect(result.tenants).toBe(4);
  });

<<<<<<< HEAD
=======
  describe('scheduled downgrades on non-renewing subscriptions', () => {
    it('are applied BEFORE the same tick moves an ended term to PAST_DUE', async () => {
      const order: string[] = [];
      scheduledChanges.applyDueDowngrades.mockImplementationOnce(async () => {
        order.push('downgrades');
        return { scanned: 1, applied: 1, skipped: 0 };
      });
      (subscriptions.update as jest.Mock).mockImplementation(async () => {
        order.push('grace');
        return { affected: 1 };
      });
      primeEmptyExcept({
        3: [
          {
            id: 'sub-1',
            status: SubscriptionStatus.ACTIVE,
            ends_at: new Date(Date.now() - 1_000),
            tenant: { id: 't1' },
          },
        ],
      });

      const result = await runCheck();

      expect(order).toEqual(['downgrades', 'grace']);
      expect(result.downgradesApplied).toBe(1);
      expect(result.enteredGrace).toBe(1);
    });

    it('a failure there never stops the grace state machine', async () => {
      scheduledChanges.applyDueDowngrades.mockRejectedValueOnce(
        new Error('db hiccup'),
      );
      primeEmptyExcept({
        3: [
          {
            id: 'sub-1',
            status: SubscriptionStatus.ACTIVE,
            ends_at: new Date(Date.now() - 1_000),
            tenant: { id: 't1' },
          },
        ],
      });
      const result = await runCheck();
      expect(result.downgradesApplied).toBe(0);
      expect(result.enteredGrace).toBe(1);
    });

    it('are not touched by the bill run or the pending-payment expiry job', async () => {
      await processor.process({ name: 'subscriptions.renewalBill' } as any);
      await processor.process({
        name: 'subscriptions.pendingPaymentExpiry',
      } as any);
      expect(scheduledChanges.applyDueDowngrades).not.toHaveBeenCalled();
    });
  });

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  describe('FND-031 — grace state machine', () => {
    const TENANT = { id: 'tenant-1', contact_email: 'clinic@example.test' };

    it('transitions an ACTIVE subscription past ends_at into PAST_DUE, sets grace_started_at, audits, and notifies', async () => {
      const sub = {
        id: 'sub-1',
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date(Date.now() - 86_400_000),
        tenant: TENANT,
        plan: { name: 'Pro' },
      };
<<<<<<< HEAD
      // sweep order: due-count(0), expiring-soon(1), transitionToGrace(2), grace-ending-soon(3), grace-expired(4)
      primeEmptyExcept({ 2: [sub] });

      const result = await processor.process({} as any);

      expect(subscriptions.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubscriptionStatus.PAST_DUE, grace_started_at: expect.any(Date) }),
=======
      // sweep order: due-count(0), endNonRenewing(1), expiring-soon(2), transitionToGrace(3), grace-ending-soon(4), grace-expired(5)
      primeEmptyExcept({ 3: [sub] });

      const result = await runCheck();

      // CR-08: a conditional UPDATE that re-states the selection predicate, never save().
      expect(subscriptions.save).not.toHaveBeenCalled();
      expect(subscriptions.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'sub-1', ends_at: expect.anything(), status: expect.anything() }),
        expect.objectContaining({
          status: SubscriptionStatus.PAST_DUE,
          grace_started_at: expect.any(Date),
        }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_ENTERED_GRACE,
          userId: undefined,
          entityId: 'sub-1',
          tenantId: 'tenant-1',
        }),
      );
      expect(email.sendSubscriptionNotification).toHaveBeenCalledWith(
<<<<<<< HEAD
        expect.objectContaining({ to: 'clinic@example.test', event: 'entered_grace', tenantId: 'tenant-1' }),
=======
        expect.objectContaining({
          to: 'clinic@example.test',
          event: 'entered_grace',
          tenantId: 'tenant-1',
        }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      );
      expect(result.enteredGrace).toBe(1);
    });

    it('transitions a PAST_DUE subscription whose grace window elapsed into GRACE_EXPIRED and audits (no separate notification)', async () => {
      const sub = {
        id: 'sub-2',
        status: SubscriptionStatus.PAST_DUE,
        grace_started_at: new Date(Date.now() - (GRACE_DAYS + 1) * 86_400_000),
        tenant: TENANT,
      };
<<<<<<< HEAD
      primeEmptyExcept({ 4: [sub] });

      const result = await processor.process({} as any);

      expect(subscriptions.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubscriptionStatus.GRACE_EXPIRED, grace_expired_at: expect.any(Date) }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_GRACE_EXPIRED, entityId: 'sub-2' }),
=======
      primeEmptyExcept({ 5: [sub] });

      const result = await runCheck();

      expect(subscriptions.save).not.toHaveBeenCalled();
      expect(subscriptions.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'sub-2', status: SubscriptionStatus.PAST_DUE }),
        expect.objectContaining({
          status: SubscriptionStatus.GRACE_EXPIRED,
          grace_expired_at: expect.any(Date),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: PLATFORM_ADMIN_AUDIT_ACTION.SUBSCRIPTION_GRACE_EXPIRED,
          entityId: 'sub-2',
        }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      );
      expect(result.graceExpired).toBe(1);
    });

<<<<<<< HEAD
=======
    it('CR-08: a renewal settled after the sweep read the row is NOT reverted to PAST_DUE (no audit, no email)', async () => {
      const sub = {
        id: 'sub-race',
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date(Date.now() - 86_400_000),
        tenant: TENANT,
        plan: { name: 'Pro' },
      };
      primeEmptyExcept({ 3: [sub] });
      // The settlement committed in between: the conditional UPDATE matches no row any more.
      (subscriptions.update as jest.Mock).mockResolvedValueOnce({ affected: 0 });

      const result = await runCheck();

      expect(subscriptions.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(email.sendSubscriptionNotification).not.toHaveBeenCalled();
      expect(result.enteredGrace).toBe(0);
    });

    it('CR-08: a payment settled during the sweep is NOT turned into GRACE_EXPIRED (no audit)', async () => {
      const sub = {
        id: 'sub-race-2',
        status: SubscriptionStatus.PAST_DUE,
        grace_started_at: new Date(Date.now() - (GRACE_DAYS + 1) * 86_400_000),
        tenant: TENANT,
      };
      primeEmptyExcept({ 5: [sub] });
      (subscriptions.update as jest.Mock).mockResolvedValueOnce({ affected: 0 });

      const result = await runCheck();

      expect(subscriptions.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(result.graceExpired).toBe(0);
    });

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    it('warns before expiry (point 1) for an ACTIVE subscription within the warning window', async () => {
      const sub = {
        id: 'sub-3',
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date(Date.now() + 86_400_000), // 1 day out — within the 3-day window
        tenant: TENANT,
        plan: { name: 'Pro' },
      };
<<<<<<< HEAD
      primeEmptyExcept({ 1: [sub] });

      const result = await processor.process({} as any);

      expect(email.sendSubscriptionNotification).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'expiring_soon', to: 'clinic@example.test' }),
=======
      primeEmptyExcept({ 2: [sub] });

      const result = await runCheck();

      expect(email.sendSubscriptionNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'expiring_soon',
          to: 'clinic@example.test',
        }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      );
      expect(result.expiringSoonWarned).toBe(1);
    });

    it('warns before grace end (point 3) for a PAST_DUE subscription approaching its grace boundary', async () => {
      const sub = {
        id: 'sub-4',
        status: SubscriptionStatus.PAST_DUE,
<<<<<<< HEAD
        grace_started_at: new Date(Date.now() - (GRACE_DAYS - 1) * 86_400_000), // 1 day of grace left
        tenant: TENANT,
      };
      primeEmptyExcept({ 3: [sub] });

      const result = await processor.process({} as any);

      expect(email.sendSubscriptionNotification).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'grace_ending_soon', to: 'clinic@example.test' }),
=======
        ends_at: new Date(Date.now() - (GRACE_DAYS - 1) * 86_400_000),
        grace_started_at: new Date(Date.now() - (GRACE_DAYS - 1) * 86_400_000), // 1 day of grace left
        tenant: TENANT,
      };
      primeEmptyExcept({ 4: [sub] });

      const result = await runCheck();

      expect(email.sendSubscriptionNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'grace_ending_soon',
          to: 'clinic@example.test',
        }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      );
      expect(result.graceEndingSoonWarned).toBe(1);
    });

    it('notifies platform operators in addition to the tenant', async () => {
<<<<<<< HEAD
      (qb.getRawMany as jest.Mock).mockResolvedValueOnce([{ email: 'admin@platform.test' }]);
=======
      (qb.getRawMany as jest.Mock).mockResolvedValueOnce([
        { email: 'admin@platform.test' },
      ]);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      const sub = {
        id: 'sub-5',
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date(Date.now() - 86_400_000),
        tenant: TENANT,
        plan: {},
      };
<<<<<<< HEAD
      primeEmptyExcept({ 2: [sub] });

      await processor.process({} as any);

      const recipients = (email.sendSubscriptionNotification as jest.Mock).mock.calls.map((c) => c[0].to);
      expect(recipients).toEqual(expect.arrayContaining(['clinic@example.test', 'admin@platform.test']));
=======
      primeEmptyExcept({ 3: [sub] });

      await runCheck();

      const recipients = (
        email.sendSubscriptionNotification as jest.Mock
      ).mock.calls.map((c) => c[0].to);
      expect(recipients).toEqual(
        expect.arrayContaining(['clinic@example.test', 'admin@platform.test']),
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });

    // FR-H014/T156 gap-closure: an operator's own recorded locale (M-08) must
    // reach their copy of the notification; the tenant's raw contact_email
    // has no linked User row, so it has no locale signal (falls back to
    // EMAIL_DEFAULT_LOCALE) — pre-existing, unchanged behavior, not a gap.
<<<<<<< HEAD
    it('[T156] forwards each operator\'s own preferred_locale, leaving the tenant contact email\'s locale unset', async () => {
=======
    it("[T156] forwards each operator's own preferred_locale, leaving the tenant contact email's locale unset", async () => {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      (qb.getRawMany as jest.Mock).mockResolvedValueOnce([
        { email: 'admin@platform.test', preferredLocale: 'ar' },
      ]);
      const sub = {
        id: 'sub-5b',
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date(Date.now() - 86_400_000),
        tenant: TENANT,
        plan: {},
      };
<<<<<<< HEAD
      primeEmptyExcept({ 2: [sub] });

      await processor.process({} as any);

      const calls = (email.sendSubscriptionNotification as jest.Mock).mock.calls.map((c) => c[0]);
      expect(calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ to: 'admin@platform.test', locale: 'ar' }),
          expect.objectContaining({ to: 'clinic@example.test', locale: undefined }),
=======
      primeEmptyExcept({ 3: [sub] });

      await runCheck();

      const calls = (
        email.sendSubscriptionNotification as jest.Mock
      ).mock.calls.map((c) => c[0]);
      expect(calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ to: 'admin@platform.test', locale: 'ar' }),
          expect.objectContaining({
            to: 'clinic@example.test',
            locale: undefined,
          }),
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        ]),
      );
    });

<<<<<<< HEAD
    // FR-B007 — no automatic re-billing anywhere in this flow.
    it('never calls anything resembling a charge/invoice on any transition', async () => {
=======
    // FR-B007 pre-T080: the `renewalCheck` sweep never charges anything —
    // that capability was, and remains, entirely absent from THIS path. T080
    // (spec 014, US5) deliberately adds automatic re-billing, but on a
    // SEPARATE job (`renewalBill`, see the describe block below) — this
    // still proves `renewalCheck` itself never reaches RenewalService.
    it('never calls RenewalService (billing) from the renewalCheck sweep', async () => {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      const sub = {
        id: 'sub-6',
        status: SubscriptionStatus.ACTIVE,
        ends_at: new Date(Date.now() - 86_400_000),
        tenant: TENANT,
        plan: {},
      };
<<<<<<< HEAD
      primeEmptyExcept({ 2: [sub] });
      await processor.process({} as any);
      // The only DI surface capable of billing (BillingService) was never
      // even injected into this processor — structurally impossible, not
      // just untested.
      expect(Object.getOwnPropertyNames(processor)).not.toContain('billing');
=======
      primeEmptyExcept({ 3: [sub] });
      await runCheck();
      expect(renewal.processDueBills).not.toHaveBeenCalled();
    });
  });

  describe('subscriptions.pendingPaymentExpiry job routing', () => {
    it('routes to PendingPaymentExpiryService, lock-guarded, and never runs the grace sweep or the bill run', async () => {
      pendingExpiry.expireAbandoned.mockResolvedValueOnce({
        scanned: 2,
        cancelled: 1,
        skipped: 1,
      });
      const result = await processor.process({
        name: 'subscriptions.pendingPaymentExpiry',
      } as any);
      expect(lock.acquire).toHaveBeenCalledWith(
        'lock:subscriptions-pending-payment-expiry',
        expect.any(Number),
      );
      expect(pendingExpiry.expireAbandoned).toHaveBeenCalledTimes(1);
      expect(renewal.processDueBills).not.toHaveBeenCalled();
      expect(subscriptions.find).not.toHaveBeenCalled();
      expect(lock.release).toHaveBeenCalledWith(
        'lock:subscriptions-pending-payment-expiry',
        'token',
      );
      expect(metrics.setWorkerHeartbeat).toHaveBeenCalledWith(
        'subscriptions.pendingPaymentExpiry',
      );
      expect(result).toEqual({ scanned: 2, cancelled: 1, skipped: 1 });
    });

    it('skips when the lock is already held', async () => {
      lock.acquire.mockResolvedValueOnce(null);
      const result = await processor.process({
        name: 'subscriptions.pendingPaymentExpiry',
      } as any);
      expect(result).toEqual({ skipped: true });
      expect(pendingExpiry.expireAbandoned).not.toHaveBeenCalled();
    });

    it('releases the lock even when the sweep throws', async () => {
      pendingExpiry.expireAbandoned.mockRejectedValueOnce(new Error('boom'));
      await expect(
        processor.process({
          name: 'subscriptions.pendingPaymentExpiry',
        } as any),
      ).rejects.toThrow('boom');
      expect(lock.release).toHaveBeenCalledWith(
        'lock:subscriptions-pending-payment-expiry',
        'token',
      );
    });
  });

  describe('T082 — renewalBill job routing', () => {
    it('routes subscriptions.renewalBill to RenewalService.processDueBills, lock-guarded', async () => {
      const result = await processor.process({
        name: 'subscriptions.renewalBill',
      } as any);
      expect(lock.acquire).toHaveBeenCalledWith(
        'lock:subscriptions-renewal-bill',
        expect.any(Number),
      );
      expect(renewal.processDueBills).toHaveBeenCalledTimes(1);
      expect(lock.release).toHaveBeenCalledWith(
        'lock:subscriptions-renewal-bill',
        'token',
      );
      expect(metrics.setWorkerHeartbeat).toHaveBeenCalledWith(
        'subscriptions.renewalBill',
      );
      expect(result).toMatchObject({
        due: 0,
        attempted: 0,
        settled: 0,
        declined: 0,
        skipped: 0,
      });
    });

    it('skips without calling RenewalService when the lock is already held', async () => {
      lock.acquire.mockResolvedValueOnce(null);
      const result = await processor.process({
        name: 'subscriptions.renewalBill',
      } as any);
      expect(renewal.processDueBills).not.toHaveBeenCalled();
      expect(result).toEqual({ skipped: true });
    });

    it('releases the lock even when RenewalService throws', async () => {
      renewal.processDueBills.mockRejectedValueOnce(new Error('boom'));
      await expect(
        processor.process({ name: 'subscriptions.renewalBill' } as any),
      ).rejects.toThrow('boom');
      expect(lock.release).toHaveBeenCalledWith(
        'lock:subscriptions-renewal-bill',
        'token',
      );
    });

    it('never re-runs the grace-check sweep for a renewalBill job', async () => {
      await processor.process({ name: 'subscriptions.renewalBill' } as any);
      expect(subscriptions.find).not.toHaveBeenCalled();
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  });
});
