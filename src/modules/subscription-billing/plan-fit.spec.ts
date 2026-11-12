import { AppError, ErrorCode } from '../../common/errors';
import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';

import { assertPlanFits, findPlanMisfits } from './plan-fit';

/** A db whose answer depends on which table the query reads. */
const dbWith = (counts: {
  branches: number;
  users: number;
  customers: number;
}) =>
  ({
    query: jest.fn(async (sql: string) => {
      if (sql.includes('"branches"')) return [{ n: String(counts.branches) }];
      if (sql.includes('"users"')) return [{ n: String(counts.users) }];
      return [{ n: String(counts.customers) }];
    }),
  }) as never;

const plan = (limits: Record<string, number | null>) =>
  ({ id: 'p1', name: 'Tiny', ...limits }) as unknown as SubscriptionPlan;

/** SUB-17 — a plan only refuses NEW rows, so moving to a smaller one needs its own check. */
describe('plan-fit (SUB-17)', () => {
  it('fits when every count is within the plan', async () => {
    const db = dbWith({ branches: 1, users: 2, customers: 10 });
    await expect(
      findPlanMisfits(
        db,
        't',
        plan({ max_branches: 1, max_users: 2, max_customers: 10 }),
      ),
    ).resolves.toEqual([]);
  });

  it('names each limit the clinic already exceeds', async () => {
    const db = dbWith({ branches: 3, users: 2, customers: 50 });
    await expect(
      findPlanMisfits(
        db,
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
        db,
        't',
        plan({ max_branches: null, max_users: null, max_customers: null }),
      ),
    ).resolves.toEqual([]);
    expect(
      (db as unknown as { query: jest.Mock }).query,
    ).not.toHaveBeenCalled();
  });

  it('seats exclude the platform bot and integration accounts', async () => {
    const db = dbWith({ branches: 0, users: 0, customers: 0 });
    await findPlanMisfits(db, 't', plan({ max_users: 1 }));
    const sql = (db as unknown as { query: jest.Mock }).query.mock
      .calls[0][0] as string;
    expect(sql).toContain("NOT LIKE '%@bot.internal'");
    expect(sql).toContain("NOT LIKE 'integrations+%@service.invalid'");
  });

  it('assertPlanFits throws a 422 that says which limits and by how much', async () => {
    const db = dbWith({ branches: 3, users: 1, customers: 1 });
    const err = await assertPlanFits(db, 't', plan({ max_branches: 1 })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.USAGE_LIMIT_EXCEEDED);
    expect((err as AppError).message).toMatch(/max_branches 3\/1/);
  });
});
