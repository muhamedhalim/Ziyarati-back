import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { TenantUsageLimitOverride } from '../../entities/SaaS-Core/TenantUsageLimitOverride';
import { ErrorCode } from '../../common/errors';
import { SettingKey } from '../platform/settings.registry';

import { PlanFitService } from './plan-fit.service';

const plan = (
  id: string,
  price: number,
  limits: Record<string, number | null>,
  extra: Record<string, unknown> = {},
) =>
  ({
    id,
    name: id,
    price: String(price),
    billing_cycle: 'MONTHLY',
    is_active: true,
    is_custom: false,
    ...limits,
    ...extra,
  }) as unknown as SubscriptionPlan;

const GB = 1024 ** 3;

describe('PlanFitService.report', () => {
  let counts: Record<string, number>;
  let catalogue: SubscriptionPlan[];
  let buyable: string[];
  let pending: Array<{ item_key: string; units: string }>;
  let plansFind: jest.Mock;
  let planById: jest.Mock;
  let invoiceLines: Array<{ item_key: string; units: string }>;
  let query: jest.Mock;
  let service: PlanFitService;

  beforeEach(() => {
    counts = { branches: 2, users: 4 };
    buyable = ['branches', 'employees'];
    pending = [];
    catalogue = [];
    invoiceLines = [];
    query = jest.fn(async (sql: string) => {
      if (sql.includes('tenant_entitlement_ledger')) return [];
      if (sql.includes('resource_price_catalog')) {
        return buyable.map((item_key) => ({ item_key }));
      }
      if (sql.includes('resource_purchases')) return pending;
      if (sql.includes('subscription_invoice_lines')) return invoiceLines;
      const table = /FROM "(\w+)"/.exec(sql)![1];
      return [{ n: String(counts[table] ?? 0) }];
    });
    plansFind = jest.fn(async () => catalogue);
    planById = jest.fn(async () => start);
    const dataSource = {
      query,
      getRepository: (entity: unknown) =>
        entity === TenantUsageLimitOverride
          ? { find: jest.fn(async () => []) }
          : { find: plansFind, findOne: planById },
    };
    const settings = {
      getTyped: jest.fn(async (key: SettingKey) =>
        key === SettingKey.TENANT_QUOTA_GB ? 10 : 'SAR',
      ),
    };
    service = new PlanFitService(dataSource as never, settings as never);
  });

  const start = plan('start', 100, { max_branches: 1, max_users: 2 });

  it('lists every exceeded resource and recommends only plans that fit them all', async () => {
    catalogue = [
      plan('free', 0, { max_branches: null, max_users: null }),
      start,
      plan('half', 200, { max_branches: 5, max_users: 2 }),
      plan('pro', 300, { max_branches: 5, max_users: 10 }),
    ];

    const report = await service.report('t', start);

    expect(report.fits).toBe(false);
    expect(report.exceeded).toEqual(['branches', 'employees']);
    // Not `start` itself, not `half` (seats), not the unflagged price-0 plan.
    expect(report.upgradeCandidates.map((c) => c.planId)).toEqual(['pro']);
    expect(report.upgradeCandidates[0]).toMatchObject({
      price: 300,
      currency: 'SAR',
      limits: { branches: 5, employees: 10 },
    });
    // The catalogue query itself excludes custom and inactive plans.
    expect(plansFind.mock.calls[0][0].where).toEqual({
      is_active: true,
      is_custom: false,
    });

    const branches = report.resources.find((r) => r.resource === 'branches')!;
    expect(branches).toMatchObject({
      current: 2,
      effectiveLimit: 1,
      excess: 1,
      resolutions: ['upgrade', 'addon', 'reduce'],
    });
    expect(branches).not.toHaveProperty('limitColumn');
  });

  it('offers no add-on that is not on sale and no upgrade when no plan raises the limit', async () => {
    buyable = [];
    const report = await service.report('t', start);
    expect(
      report.resources.find((r) => r.resource === 'branches')!.resolutions,
    ).toEqual(['reduce']);
    expect(report.upgradeCandidates).toEqual([]);
  });

  it('shows a purchase awaiting payment without counting it', async () => {
    pending = [{ item_key: 'branches', units: '1' }];
    const report = await service.report('t', start);
    expect(
      report.resources.find((r) => r.resource === 'branches'),
    ).toMatchObject({
      pendingAddonUnits: 1,
      addonEntitlement: 0,
      status: 'exceeded',
    });
  });

  it('a fitting plan needs no candidates and queries none', async () => {
    counts = { branches: 1, users: 2 };
    const report = await service.report('t', start);
    expect(report).toMatchObject({
      fits: true,
      exceeded: [],
      upgradeCandidates: [],
    });
    expect(plansFind).not.toHaveBeenCalled();
    expect(
      report.resources.find((r) => r.resource === 'storageBytes'),
    ).toMatchObject({ effectiveLimit: 10 * GB, bindingCap: 'platformCeiling' });
  });

  it('reads only the tenant it was given', async () => {
    await service.report('tenant-a', start);
    for (const [sql, params] of query.mock.calls) {
      if (sql.includes('resource_price_catalog')) continue;
      expect(params).toEqual(['tenant-a']);
    }
  });

  describe('the activation gate', () => {
    const invoice = (kind: string) => ({
      id: 'inv-1',
      kind: kind as never,
      target_plan_id: 'start',
      subscription_id: 'sub-1',
    });

    it('refuses with PLAN_USAGE_EXCEEDED, naming each resource over its limit', async () => {
      await expect(service.assertActivatable('t', start)).rejects.toMatchObject(
        {
          code: ErrorCode.PLAN_USAGE_EXCEEDED,
          publicContext: {
            planId: 'start',
            exceeded: [
              expect.objectContaining({ resource: 'branches', excess: 1 }),
              expect.objectContaining({ resource: 'employees', excess: 2 }),
            ],
          },
        },
      );
    });

    it('lets usage that equals the limits through', async () => {
      counts = { branches: 1, users: 2 };
      await expect(
        service.assertActivatable('t', start),
      ).resolves.toBeUndefined();
    });

    it.each(['INITIAL', 'UPGRADE', 'REACTIVATION'])(
      'checks a payment for a %s invoice',
      async (kind) => {
        await expect(
          service.assertInvoiceActivatable('t', invoice(kind)),
        ).rejects.toMatchObject({ code: ErrorCode.PLAN_USAGE_EXCEEDED });
      },
    );

    it('never blocks a renewal: it bills the plan already in force', async () => {
      await expect(
        service.assertInvoiceActivatable('t', invoice('RENEWAL')),
      ).resolves.toBeUndefined();
      expect(query).not.toHaveBeenCalled();
    });

    it('counts the capacity an older invoice is about to grant', async () => {
      invoiceLines = [
        { item_key: 'branches', units: '1' },
        { item_key: 'employees', units: '2' },
      ];
      await expect(
        service.assertInvoiceActivatable('t', invoice('INITIAL')),
      ).resolves.toBeUndefined();
      const [, params] = query.mock.calls.find(([sql]) =>
        sql.includes('subscription_invoice_lines'),
      )!;
      expect(params).toEqual(['inv-1', 't']);
    });

    it('takes no payment for a plan it cannot find', async () => {
      planById.mockResolvedValueOnce(null);
      await expect(
        service.assertInvoiceActivatable('t', invoice('INITIAL')),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });
  });
});
