import { SubscriptionStatus } from '../../entities/enums';

import { AccessControlService } from './access-control.service';
import { FeatureKey } from '../entitlements/feature-registry';
import { findHeldPayment } from './held-payment';
import { AccessSource } from '../entitlements/tenant-access-decision';

jest.mock('./held-payment', () => ({ findHeldPayment: jest.fn() }));

const TENANT = 'tenant-1';
const CHOSEN = { id: 'plan-chosen' };
const PAID_FOR = { id: 'plan-paid-for' };

describe('AccessControlService — plan reconciliation', () => {
  const held = findHeldPayment as jest.Mock;
  let exceeded: jest.Mock;
  let current: Record<string, unknown> | null;
  let suspended: Map<string, { suspended: boolean }>;
  let access: AccessControlService;
  let decision: Record<string, unknown>;

  beforeEach(() => {
    held.mockReset().mockResolvedValue(null);
    exceeded = jest.fn().mockResolvedValue([{ resource: 'branches' }]);
    suspended = new Map();
    current = {
      id: 'sub-1',
      status: SubscriptionStatus.PENDING_PAYMENT,
      plan: CHOSEN,
    };
    decision = { allowed: false, source: AccessSource.DENIED };

    const subscriptions = {
      findOne: jest.fn(async () => current),
      manager: {
        getRepository: () => ({
          findOne: jest.fn(async ({ where }) =>
            where.id === PAID_FOR.id ? PAID_FOR : { id: 'invoice-open' },
          ),
        }),
      },
    };
    access = new AccessControlService(
      subscriptions as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { getStates: jest.fn(async () => suspended) } as never,
      { get: jest.fn().mockReturnValue(14) } as never,
      {} as never,
      {} as never,
      {} as never,
      { exceeded } as never,
    );
    jest
      .spyOn(access, 'resolve')
      .mockImplementation(async () => decision as never);
  });

  it('reports what a locked clinic is over against the plan awaiting payment', async () => {
    await expect(access.planReconciliation(TENANT)).resolves.toEqual({
      planId: CHOSEN.id,
      exceeded: ['branches'],
    });
    expect(exceeded).toHaveBeenCalledWith(TENANT, CHOSEN, {
      invoiceId: 'invoice-open',
    });
  });

  it('judges a held payment against the plan it paid for', async () => {
    current = { id: 'sub-1', status: SubscriptionStatus.GRACE_EXPIRED };
    held.mockResolvedValue({
      subscriptionId: 'sub-1',
      planId: PAID_FOR.id,
      invoiceId: 'invoice-held',
    });

    await expect(access.planReconciliation(TENANT)).resolves.toMatchObject({
      planId: PAID_FOR.id,
    });
    expect(exceeded).toHaveBeenCalledWith(TENANT, PAID_FOR, {
      invoiceId: 'invoice-held',
    });
  });

  it.each([
    ['has access', { allowed: true }],
    ['is not in good standing', { allowed: false, tenantBlock: {} }],
  ])('opens nothing when the clinic %s', async (_label, value) => {
    decision = value;
    await expect(access.planReconciliation(TENANT)).resolves.toBeNull();
    expect(exceeded).not.toHaveBeenCalled();
  });

  it.each([
    ['no subscription', null],
    [
      'a cancelled one',
      { id: 's', status: SubscriptionStatus.CANCELLED, plan: CHOSEN },
    ],
    [
      'a suspended one',
      { id: 's', status: SubscriptionStatus.SUSPENDED, plan: CHOSEN },
    ],
  ])('opens nothing with %s', async (_label, row) => {
    current = row;
    await expect(access.planReconciliation(TENANT)).resolves.toBeNull();
  });

  it('opens nothing once the clinic fits', async () => {
    exceeded.mockResolvedValue([]);
    await expect(access.planReconciliation(TENANT)).resolves.toBeNull();
  });

  it('permits only a route that reduces something exceeded', async () => {
    await expect(
      access.permitsPlanReconciliation(TENANT, ['employees', 'branches']),
    ).resolves.toBe(true);
    await expect(
      access.permitsPlanReconciliation(TENANT, ['customers']),
    ).resolves.toBe(false);
  });

  it('keeps a platform-suspended feature closed', async () => {
    suspended.set(FeatureKey.BRANCHES, { suspended: true });
    await expect(
      access.permitsPlanReconciliation(
        TENANT,
        ['branches'],
        FeatureKey.BRANCHES,
      ),
    ).resolves.toBe(false);
  });
});
