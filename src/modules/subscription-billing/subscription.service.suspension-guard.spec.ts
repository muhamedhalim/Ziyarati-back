import { SubscriptionService } from './subscription.service';
import { SubscriptionStatus } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';

/**
 * GAP-02 (gap audit 2026-11-16) — a clinic must not be able to lift a platform
 * suspension, or erase an unpaid renewal, by moving to / reactivating on a
 * zero-price plan. Both used to go straight to ACTIVE.
 */
describe('SubscriptionService — suspension and debt guards (GAP-02)', () => {
  const freePlan = { id: 'free', is_active: true, price: 0, name: 'Free' };
  const paidPlan = { id: 'paid', is_active: true, price: 300, name: 'Paid' };

  const build = (opts: {
    supportsCheckout: boolean;
    overdueRenewal?: boolean;
  }) => {
    const subscriptions: any = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn(async (s: any) => s),
      update: jest.fn(),
      manager: { query: jest.fn().mockResolvedValue([]) },
    };
    const billing: any = {
      supportsCheckout: opts.supportsCheckout,
      providerName: 'tap',
      generateInvoice: jest.fn().mockResolvedValue({ id: 'inv' }),
      voidOpenInvoices: jest.fn().mockResolvedValue(1),
      hasOverdueRenewalInvoice: jest
        .fn()
        .mockResolvedValue(opts.overdueRenewal === true),
    };
    const access: any = { invalidate: jest.fn() };
    const svc = new SubscriptionService(
      subscriptions,
      { findOne: jest.fn() } as any,
      billing,
      access,
      { getTyped: jest.fn().mockResolvedValue('SAR') } as any,
      { emit: jest.fn() } as any,
      { get: jest.fn(() => 14) } as any,
      { isPaidMode: jest.fn().mockResolvedValue(true) } as any,
    );
    (svc as any).getActivePlan = jest.fn().mockResolvedValue(freePlan);
    (svc as any).withBilling = jest.fn(async (v: unknown) => v);
    (svc as any).loadWithPlan = jest.fn().mockResolvedValue({});
    (svc as any).view = jest.fn().mockReturnValue({});
    (svc as any).patch = jest.fn().mockResolvedValue(true);
    // The same guarded write, taken under the row lock.
    (svc as any).patchUnlessHeld = (svc as any).patch;
    (svc as any).closeIfEnded = jest.fn().mockResolvedValue(false);
    return { svc, subscriptions, billing, access };
  };

  const suspended = (plan: object) => ({
    id: 'sub1',
    status: SubscriptionStatus.SUSPENDED,
    plan,
    pending_plan: null,
    auto_renew: false,
    starts_at: new Date('2026-01-01'),
    ends_at: new Date('2026-02-01'),
  });

  describe.each([
    ['with a checkout provider', true],
    ['without a checkout provider', false],
  ])('%s', (_label, supportsCheckout) => {
    it('refuses change-plan to a free plan while SUSPENDED', async () => {
      const { svc, subscriptions, billing } = build({ supportsCheckout });
      (svc as any).getActiveSubscription = jest
        .fn()
        .mockResolvedValue(suspended(paidPlan));
      await expect(
        svc.changePlan('t1', { planId: 'free' } as any),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(billing.voidOpenInvoices).not.toHaveBeenCalled();
      expect(subscriptions.save).not.toHaveBeenCalled();
      expect((svc as any).patch).not.toHaveBeenCalled();
    });

    it('refuses reactivate on a free plan while SUSPENDED', async () => {
      const { svc, subscriptions, access } = build({ supportsCheckout });
      subscriptions.findOne.mockResolvedValue(suspended(freePlan));
      await expect(svc.reactivate('t1')).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      expect(subscriptions.save).not.toHaveBeenCalled();
      expect(access.invalidate).not.toHaveBeenCalled();
    });
  });

  it('refuses a free switch while a renewal for the running term is unpaid, and keeps the invoice', async () => {
    const { svc, billing } = build({
      supportsCheckout: true,
      overdueRenewal: true,
    });
    (svc as any).getActiveSubscription = jest.fn().mockResolvedValue({
      id: 'sub1',
      status: SubscriptionStatus.PAST_DUE,
      plan: paidPlan,
      pending_plan: null,
    });
    await expect(
      svc.changePlan('t1', { planId: 'free' } as any),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(billing.voidOpenInvoices).not.toHaveBeenCalled();
    expect((svc as any).patch).not.toHaveBeenCalled();
  });

  it('still lets a clinic with no overdue renewal move to a free plan', async () => {
    const { svc, billing } = build({
      supportsCheckout: true,
      overdueRenewal: false,
    });
    (svc as any).getActiveSubscription = jest.fn().mockResolvedValue({
      id: 'sub1',
      status: SubscriptionStatus.ACTIVE,
      plan: paidPlan,
      pending_plan: null,
    });
    const result = await svc.changePlan('t1', { planId: 'free' } as any);
    expect(result).toMatchObject({ mode: 'switched' });
    expect(billing.voidOpenInvoices).toHaveBeenCalledTimes(1);
  });
});
