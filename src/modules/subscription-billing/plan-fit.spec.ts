import { AppError, ErrorCode } from '../../common/errors';
import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';

import {
  PlanFitHoldings,
  assertPlanFits,
  evaluatePlanFit,
  findPlanMisfits,
} from './plan-fit';
import type { PlanFitResourceKey } from './plan-fit.resources';

/** A db whose answer depends on which table the query reads. */
const dbWith = (
  counts: Partial<Record<string, number>>,
  entitlements: {
    overrides?: Record<string, number>;
    addons?: Record<string, number>;
  } = {},
) => {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('tenant_entitlement_ledger')) {
      return Object.entries(entitlements.addons ?? {}).map(
        ([metric, capacity]) => ({ metric, capacity: String(capacity) }),
      );
    }
    const table = /FROM "(\w+)"/.exec(sql)![1];
    return [{ n: String(counts[table] ?? 0) }];
  });
  const find = jest.fn(async (options: { where: { metric: string } }) => {
    const limit = entitlements.overrides?.[options.where.metric];
    return limit === undefined ? [] : [{ override_limit: String(limit) }];
  });
  return { query, find, getRepository: () => ({ find }) };
};

type FakeDb = ReturnType<typeof dbWith>;
const as = (db: FakeDb) => db as never;

const plan = (limits: Record<string, number | null>) =>
  ({ id: 'p1', name: 'Tiny', ...limits }) as unknown as SubscriptionPlan;

/** SUB-17 — a plan only refuses NEW rows, so moving to a smaller one needs its own check. */
describe('plan-fit (SUB-17)', () => {
  it('fits when every count is within the plan, usage equal to the limit included', async () => {
    const db = dbWith({ branches: 1, users: 2, customers: 10 });
    await expect(
      findPlanMisfits(
        as(db),
        't',
        plan({ max_branches: 1, max_users: 2, max_customers: 10 }),
      ),
    ).resolves.toEqual([]);
    // Nothing is over the bare columns, so no entitlement is read.
    expect(db.find).not.toHaveBeenCalled();
  });

  it('names each limit the clinic already exceeds', async () => {
    const db = dbWith({ branches: 3, users: 2, customers: 50 });
    await expect(
      findPlanMisfits(
        as(db),
        't',
        plan({ max_branches: 1, max_users: 5, max_customers: 20 }),
      ),
    ).resolves.toEqual([
      { limit: 'max_branches', current: 3, max: 1 },
      { limit: 'max_customers', current: 50, max: 20 },
    ]);
  });

  it('an unlimited (null) column is never a misfit and is not even queried', async () => {
    const db = dbWith({ branches: 99, users: 99, customers: 99 });
    await expect(
      findPlanMisfits(
        as(db),
        't',
        plan({ max_branches: null, max_users: null, max_customers: null }),
      ),
    ).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('purchased capacity raises the limit', async () => {
    const db = dbWith({ branches: 2 }, { addons: { branches: 1 } });
    await expect(
      findPlanMisfits(as(db), 't', plan({ max_branches: 1 })),
    ).resolves.toEqual([]);
  });

  it('an admin override raises the limit and purchases add on top of it', async () => {
    const db = dbWith(
      { users: 9 },
      { overrides: { employees: 5 }, addons: { employees: 2 } },
    );
    await expect(
      findPlanMisfits(as(db), 't', plan({ max_users: 2 })),
    ).resolves.toEqual([{ limit: 'max_users', current: 9, max: 7 }]);
  });

  it('checks the knowledge-base and training-file caps too', async () => {
    const db = dbWith({ ai_knowledge_bases: 4, ai_training_files: 2048 });
    await expect(
      findPlanMisfits(
        as(db),
        't',
        plan({ max_knowledge_base_files: 3, max_training_files: 1024 }),
      ),
    ).resolves.toEqual([
      { limit: 'max_knowledge_base_files', current: 4, max: 3 },
      { limit: 'max_training_files', current: 2048, max: 1024 },
    ]);
  });

  it('seats exclude the platform bot and integration accounts', async () => {
    const db = dbWith({ users: 0 });
    await findPlanMisfits(as(db), 't', plan({ max_users: 1 }));
    const sql = db.query.mock.calls[0][0];
    expect(sql).toContain("NOT LIKE '%@bot.internal'");
    expect(sql).toContain("NOT LIKE 'integrations+%@service.invalid'");
  });

  it('assertPlanFits throws a 422 that says which limits and by how much', async () => {
    const db = dbWith({ branches: 3 });
    const err = await assertPlanFits(
      as(db),
      't',
      plan({ max_branches: 1 }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.USAGE_LIMIT_EXCEEDED);
    expect((err as AppError).message).toMatch(/max_branches 3\/1/);
  });
});

describe('evaluatePlanFit', () => {
  const holdings = (
    current: Partial<Record<PlanFitResourceKey, number>>,
    extra: Partial<PlanFitHoldings> = {},
  ): PlanFitHoldings => ({
    current: new Map(Object.entries(current) as [PlanFitResourceKey, number][]),
    override: new Map(),
    addon: new Map(),
    ...extra,
  });
  const of = (
    rows: ReturnType<typeof evaluatePlanFit>,
    resource: PlanFitResourceKey,
  ) => rows.find((r) => r.resource === resource)!;

  it('reports within, at_limit, exceeded and unlimited', () => {
    const rows = evaluatePlanFit(
      plan({ max_branches: 1, max_users: 3, max_customers: 10 }),
      holdings({ branches: 2, employees: 3, customers: 4 }),
    );
    expect(of(rows, 'branches')).toMatchObject({
      status: 'exceeded',
      excess: 1,
      effectiveLimit: 1,
    });
    expect(of(rows, 'employees')).toMatchObject({
      status: 'at_limit',
      excess: 0,
    });
    expect(of(rows, 'customers')).toMatchObject({ status: 'within' });
    expect(of(rows, 'trainingFiles')).toMatchObject({
      status: 'unlimited',
      effectiveLimit: null,
    });
  });

  it('never lowers a limit with a smaller override, nor caps an unlimited one', () => {
    const rows = evaluatePlanFit(
      plan({ max_branches: 5, max_users: null }),
      holdings(
        { branches: 5, employees: 50 },
        {
          override: new Map([
            ['branches', 2],
            ['employees', 3],
          ]),
          addon: new Map([['employees', 1]]),
        },
      ),
    );
    expect(of(rows, 'branches').effectiveLimit).toBe(5);
    expect(of(rows, 'employees').status).toBe('unlimited');
  });

  it('storage takes the lower of its two byte caps and says which one binds', () => {
    const lower = (
      limits: Record<string, number | null>,
      platformStorageBytes?: number,
    ) =>
      of(
        evaluatePlanFit(
          plan(limits),
          holdings({ storageBytes: 500 }, { platformStorageBytes }),
        ),
        'storageBytes',
      );

    expect(
      lower({ max_storage_bytes: 1000, max_uploaded_files: 400 }),
    ).toMatchObject({
      effectiveLimit: 400,
      bindingCap: 'uploadedFiles',
      limitColumn: 'max_uploaded_files',
      excess: 100,
    });
    expect(lower({ max_storage_bytes: 1000 }, 2000)).toMatchObject({
      effectiveLimit: 1000,
      bindingCap: 'plan',
    });
    // The platform ceiling binds even a plan with no byte cap.
    expect(lower({}, 450)).toMatchObject({
      effectiveLimit: 450,
      planLimit: null,
      bindingCap: 'platformCeiling',
      status: 'exceeded',
    });
  });
});
