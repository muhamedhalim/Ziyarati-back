import { SubscriptionService } from './subscription.service';
import { SubscriptionStatus } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';

/**
 * Starting a free trial: the PAID-mode guard and the single eligibility rule
 * that both `create` and `GET /subscriptions/trial-eligibility` use.
 */
describe('SubscriptionService — free-trial start rules', () => {
  const plan = {
    id: 'p1',
    is_active: true,
    price: 300,
    billing_cycle: 'MONTHLY',
  };

  const build = (opts: {
    paidMode?: boolean;
    live?: boolean;
    history?: number;
    withBillingMode?: boolean;
  }) => {
    const subscriptions: any = {
      findOne: jest.fn().mockResolvedValue(opts.live ? { id: 'live' } : null),
      count: jest.fn().mockResolvedValue(opts.history ?? 0),
      save: jest.fn(async (s: any) => ({ id: 'sub1', ...s })),
      create: jest.fn((s: any) => s),
    };
    const isPaidMode = jest.fn().mockResolvedValue(opts.paidMode ?? true);
    const getTyped = jest.fn().mockResolvedValue(14);
    const svc = new SubscriptionService(
      subscriptions,
      { findOne: jest.fn().mockResolvedValue(plan) } as any,
      { supportsCheckout: false, generateInvoice: jest.fn() } as any,
      { invalidate: jest.fn() } as any,
      { getTyped } as any,
      { emit: jest.fn() } as any,
      { get: jest.fn((k: string) => (k === 'NODE_ENV' ? 'test' : 14)) } as any,
      opts.withBillingMode === false ? undefined : ({ isPaidMode } as any),
    );
    (svc as any).getActivePlan = jest.fn().mockResolvedValue(plan);
    (svc as any).withBilling = jest.fn(async (v: unknown) => v);
    (svc as any).loadWithPlan = jest.fn().mockResolvedValue({});
    (svc as any).view = jest
      .fn()
      .mockReturnValue({ status: SubscriptionStatus.TRIAL });
    return { svc, subscriptions, isPaidMode, getTyped };
  };

  describe('create({ startTrial: true })', () => {
    it('is refused with 409 in FREE mode and writes nothing', async () => {
      const { svc, subscriptions } = build({ paidMode: false });
      await expect(
        svc.create('t1', { planId: 'p1', startTrial: true } as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(subscriptions.save).not.toHaveBeenCalled();
    });

    it('starts a TRIAL in PAID mode', async () => {
      const { svc, subscriptions } = build({ paidMode: true });
      await svc.create('t1', { planId: 'p1', startTrial: true } as any);
      expect(subscriptions.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubscriptionStatus.TRIAL }),
      );
    });

    it('is refused when the tenant already has a live subscription', async () => {
      const { svc, subscriptions } = build({ live: true });
      await expect(
        svc.create('t1', { planId: 'p1', startTrial: true } as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(subscriptions.save).not.toHaveBeenCalled();
    });

    it('FIN-005: is refused when any earlier subscription exists, deleted ones included', async () => {
      const { svc, subscriptions } = build({ history: 1 });
      await expect(
        svc.create('t1', { planId: 'p1', startTrial: true } as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(subscriptions.count).toHaveBeenCalledWith(
        expect.objectContaining({ withDeleted: true }),
      );
    });
  });

  describe('create without startTrial', () => {
    it('is not subject to the FREE-mode trial guard', async () => {
      const { svc, isPaidMode, subscriptions } = build({ paidMode: false });
      await svc.create('t1', { planId: 'p1' } as any);
      expect(isPaidMode).not.toHaveBeenCalled();
      expect(subscriptions.save).toHaveBeenCalled();
    });

    it('still refuses a second live subscription', async () => {
      const { svc } = build({ live: true });
      await expect(
        svc.create('t1', { planId: 'p1' } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    });
  });

  describe('trialBlockReason / getTrialEligibility', () => {
    it('reports each reason, FREE_MODE first', async () => {
      expect(
        await build({
          paidMode: false,
          live: true,
          history: 3,
        }).svc.trialBlockReason('t1'),
      ).toBe('FREE_MODE');
      expect(
        await build({ live: true, history: 3 }).svc.trialBlockReason('t1'),
      ).toBe('ALREADY_SUBSCRIBED');
      expect(await build({ history: 1 }).svc.trialBlockReason('t1')).toBe(
        'TRIAL_USED',
      );
      expect(await build({}).svc.trialBlockReason('t1')).toBeNull();
    });

    it('returns eligibility with the configured trial length', async () => {
      const { svc, getTyped } = build({});
      await expect(svc.getTrialEligibility('t1')).resolves.toEqual({
        eligible: true,
        durationDays: 14,
        reason: null,
      });
      expect(getTyped).toHaveBeenCalledWith('billing.trial_duration_days');
    });

    it('is not eligible, with the reason, when blocked', async () => {
      const { svc } = build({ history: 1 });
      await expect(svc.getTrialEligibility('t1')).resolves.toEqual({
        eligible: false,
        durationDays: 14,
        reason: 'TRIAL_USED',
      });
    });
  });
});
