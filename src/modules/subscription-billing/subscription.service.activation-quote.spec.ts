import { SubscriptionService } from './subscription.service';
import { SubscriptionStatus } from '../../entities/enums';
import type { ActivationQuote } from './trial-usage.service';

/**
 * SUB-04 / D3 — the first invoice of a clinic leaving its free trial is the plan
 * price PLUS the trial overage, computed on the server when the invoice is issued,
 * itemised in `subscription_invoice_lines`, and never from a client figure.
 */
describe('SubscriptionService.create — activation quote on the first invoice', () => {
  const plan = {
    id: 'p1',
    is_active: true,
    price: '300.00',
    name: 'Pro',
    billing_cycle: 'MONTHLY',
  };

  const quote = (over: Partial<ActivationQuote> = {}): ActivationQuote => ({
    plan: { id: 'p1', name: 'Pro', priceMinor: 30000 },
    currency: 'SAR',
    trial: {
      startedAt: '2026-11-01T00:00:00.000Z',
      endsAt: '2026-11-15T00:00:00.000Z',
      measuredUntil: '2026-11-10T00:00:00.000Z',
    },
    overageSkipped: null,
    lines: [
      {
        itemKey: 'customers',
        kind: 'capacity',
        used: 15,
        included: 10,
        overage: 5,
        units: 5,
        unitSize: 1,
        unitPriceMinor: 300,
        amountMinor: 1500,
      },
    ],
    notCharged: [],
    overageMinor: 1500,
    totalMinor: 31500,
    ...over,
  });

  const build = (opts: {
    supportsCheckout: boolean;
    quote?: ActivationQuote;
    insertFails?: boolean;
  }) => {
    const query = jest.fn(async (sql: string, _params?: unknown[]) => {
      if (
        opts.insertFails &&
        /INSERT INTO "subscription_invoice_lines"/.test(sql)
      )
        throw new Error('db down');
      return [];
    });
    const subscriptions: any = {
      findOne: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      save: jest.fn(async (s: any) => ({ id: 'sub1', ...s })),
      create: jest.fn((s: any) => s),
      delete: jest.fn().mockResolvedValue({}),
      manager: { query },
    };
    const billing: any = {
      supportsCheckout: opts.supportsCheckout,
      providerName: 'tap',
      // the real service stores the amount as a 2-decimal string
      generateInvoice: jest.fn(
        async (_t: string, _s: string, amount: number) => ({
          id: 'inv1',
          tenant_id: 't1',
          amount: amount.toFixed(2),
        }),
      ),
    };
    const trialUsage: any = {
      quote: jest.fn().mockResolvedValue(opts.quote ?? quote()),
    };
    const svc = new SubscriptionService(
      subscriptions,
      { findOne: jest.fn().mockResolvedValue(plan) } as any,
      billing,
      { invalidate: jest.fn() } as any,
      { getTyped: jest.fn().mockResolvedValue('SAR') } as any,
      { emit: jest.fn() } as any,
      {
        get: jest.fn((k: string) => (k === 'NODE_ENV' ? 'production' : 14)),
      } as any,
      { isPaidMode: jest.fn().mockResolvedValue(true) } as any,
      { awaitsFirstApproval: jest.fn().mockResolvedValue(false) } as any,
      trialUsage,
      {
        assertActivatable: jest.fn().mockResolvedValue(undefined),
        report: jest.fn().mockResolvedValue({ fits: true }),
      } as any,
    );
    (svc as any).getActivePlan = jest.fn().mockResolvedValue(plan);
    (svc as any).findLiveSubscription = jest.fn().mockResolvedValue(null);
    (svc as any).withBilling = jest.fn(async (v: unknown) => v);
    (svc as any).loadWithPlan = jest.fn().mockResolvedValue({});
    (svc as any).view = jest
      .fn()
      .mockReturnValue({ status: SubscriptionStatus.PENDING_PAYMENT });
    return { svc, subscriptions, billing, trialUsage, query };
  };

  it('invoices the plan price plus the trial overage, and writes the matching lines', async () => {
    const { svc, billing, trialUsage, query } = build({
      supportsCheckout: true,
    });
    await svc.create('t1', { planId: 'p1' } as any);

    expect(trialUsage.quote).toHaveBeenCalledTimes(1);
    expect(billing.generateInvoice.mock.calls[0][2]).toBe(315); // 300.00 + 15.00
    expect(billing.generateInvoice.mock.calls[0][7]).toMatchObject({
      kind: 'INITIAL',
      targetPlanId: 'p1',
    });

    const inserts = query.mock.calls.filter(([sql]) =>
      /INSERT INTO "subscription_invoice_lines"/.test(sql as string),
    );
    expect(inserts).toHaveLength(2); // the PLAN line and one overage line
    expect(inserts[0][1]).toEqual(['inv1', 't1', 30000]);
    expect(inserts[1][1]).toEqual(
      expect.arrayContaining(['inv1', 't1', 'customers', 1500]),
    );
  });

  it('charges the plan price alone when the clinic stayed within the plan', async () => {
    const { svc, billing } = build({
      supportsCheckout: true,
      quote: quote({ lines: [], overageMinor: 0, totalMinor: 30000 }),
    });
    await svc.create('t1', { planId: 'p1' } as any);
    expect(billing.generateInvoice.mock.calls[0][2]).toBe(300);
  });

  it('takes nothing extra where no payment is taken (no checkout provider): no quote, plan price, no lines', async () => {
    const { svc, billing, trialUsage, query } = build({
      supportsCheckout: false,
    });
    // a paid plan with no checkout is refused in production by the paid-plan guard; allow the local opt-in
    (svc as any).assertPaidPlanChargeable = jest
      .fn()
      .mockResolvedValue(undefined);
    await svc.create('t1', { planId: 'p1' } as any);
    expect(trialUsage.quote).not.toHaveBeenCalled();
    expect(billing.generateInvoice.mock.calls[0][2]).toBe(300);
    expect(query).not.toHaveBeenCalled();
  });

  it('never leaves a subscription behind when the breakdown cannot be written (FIN-S8)', async () => {
    const { svc, subscriptions } = build({
      supportsCheckout: true,
      insertFails: true,
    });
    await expect(svc.create('t1', { planId: 'p1' } as any)).rejects.toThrow(
      'db down',
    );
    expect(subscriptions.delete).toHaveBeenCalledWith({ id: 'sub1' });
  });

  it('does not price a trial overage when the clinic starts a plan trial', async () => {
    const { svc, trialUsage } = build({ supportsCheckout: true });
    (svc as any).trialBlockReason = jest.fn().mockResolvedValue(null);
    await svc.create('t1', { planId: 'p1', startTrial: true } as any);
    expect(trialUsage.quote).not.toHaveBeenCalled();
  });

  it('getActivationQuote prices the plan the caller names for the caller’s own clinic', async () => {
    const { svc, trialUsage } = build({ supportsCheckout: true });
    const q = await svc.getActivationQuote('t1', 'p1');
    expect(trialUsage.quote).toHaveBeenCalledWith('t1', plan);
    expect(q.totalMinor).toBe(31500);
  });
});
