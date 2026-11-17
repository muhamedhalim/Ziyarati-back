import { SubscriptionService } from './subscription.service';
import { ErrorCode } from '../../common/errors';

/**
 * GAP-24 (gap audit 2026-11-16) — a negotiated (custom) plan was readable by id
 * by any clinic user, exposing another clinic's private price and limits.
 */
describe('SubscriptionService.getPlanForTenant (GAP-24)', () => {
  const publicPlan = { id: 'p-public', is_custom: false, price: 100 };
  const customPlan = { id: 'p-custom', is_custom: true, price: 42 };

  const build = (plan: object | null, holdsIt: boolean) => {
    const plans: any = { findOne: jest.fn().mockResolvedValue(plan) };
    const subscriptions: any = {
      findOne: jest.fn().mockResolvedValue(holdsIt ? { id: 'sub-1' } : null),
    };
    const svc = new SubscriptionService(
      subscriptions,
      plans,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { get: jest.fn(() => 14) } as any,
      { isPaidMode: jest.fn() } as any,
    );
    return { svc, subscriptions };
  };

  it('returns a public plan to any clinic without looking at its subscriptions', async () => {
    const { svc, subscriptions } = build(publicPlan, false);
    await expect(svc.getPlanForTenant('t1', 'p-public')).resolves.toBe(
      publicPlan,
    );
    expect(subscriptions.findOne).not.toHaveBeenCalled();
  });

  it('returns a custom plan to the clinic that holds a subscription to it', async () => {
    const { svc, subscriptions } = build(customPlan, true);
    await expect(svc.getPlanForTenant('t1', 'p-custom')).resolves.toBe(
      customPlan,
    );
    expect(subscriptions.findOne.mock.calls[0][0].where).toMatchObject({
      tenant: { id: 't1' },
      plan: { id: 'p-custom' },
    });
  });

  it('answers 404 — not 403 — to any other clinic, so the plan is not confirmed to exist', async () => {
    const { svc } = build(customPlan, false);
    await expect(
      svc.getPlanForTenant('t-other', 'p-custom'),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('an unknown plan id is the same 404', async () => {
    const { svc } = build(null, false);
    await expect(svc.getPlanForTenant('t1', 'nope')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });
});

/** Owner decision "lock both": a price-0 plan is self-subscribable only when flagged. */
describe('price-0 plan lock (is_public_free_tier)', () => {
  const build = (found: object[], one: object | null = null) => {
    const plans: any = {
      find: jest.fn().mockResolvedValue(found),
      findOne: jest.fn().mockResolvedValue(one),
    };
    const svc = new SubscriptionService(
      {} as any,
      plans,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { get: jest.fn(() => 14) } as any,
      { isPaidMode: jest.fn() } as any,
    );
    return svc;
  };
  const paid = { id: 'paid', is_active: true, is_custom: false, price: 100 };
  const freeFlagged = {
    id: 'ff',
    is_active: true,
    is_custom: false,
    price: '0.00',
    is_public_free_tier: true,
  };
  const freeHidden = {
    id: 'fh',
    is_active: true,
    is_custom: false,
    price: '0.00',
    is_public_free_tier: false,
  };

  it('lists paid plans and the flagged free tier, never an unflagged price-0 plan', async () => {
    const svc = build([freeHidden, freeFlagged, paid]);
    const ids = (await svc.listPlans()).map((p: any) => p.id);
    expect(ids).toEqual(['ff', 'paid']);
  });

  it('subscribing to an unflagged price-0 plan is refused (422), the flagged one and a paid one are allowed', async () => {
    await expect(
      (build([], freeHidden) as any).getActivePlan('fh'),
    ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    await expect(
      (build([], freeFlagged) as any).getActivePlan('ff'),
    ).resolves.toBe(freeFlagged);
    await expect((build([], paid) as any).getActivePlan('paid')).resolves.toBe(
      paid,
    );
  });
});
