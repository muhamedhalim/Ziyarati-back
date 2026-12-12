/**
 * SQL NULL semantics of the SCHEDULED_FROM_OTHER_PLAN blocker, against REAL Postgres.
 *
 * The blocker counts subscriptions that have the plan as their scheduled next plan
 * (`pending_plan_id`) and are NOT themselves being deleted. It used to be written
 *   s."planId" <> ALL($going)
 * which, like `NOT IN`, is NULL (not TRUE) when `s."planId"` is NULL. `subscriptions."planId"`
 * IS nullable in the schema, so a subscription with no current plan that scheduled the plan was
 * silently left out: the plan was deleted and `ON DELETE SET NULL` erased that subscription's
 * scheduled change. The predicate is now `(s."planId" = ANY($going)) IS NOT TRUE`, which is
 * TRUE for NULL on either side and FALSE only for a subscription whose plan is really going.
 *
 * Synthetic data only; removes everything it creates. Needs a migrated Postgres reachable through
 * `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../seed/data-source';
import {
  analysePlans,
  CLEANUP_ISOLATION,
  runCleanup,
} from './trial-plan-cleanup';

describe('trial-plan cleanup — NULL semantics of the scheduled-plan blocker (real Postgres)', () => {
  let ds: DataSource;
  const tag = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  const planIds: string[] = [];

  const tenant = async (label: string) => {
    const slug = `tpc-null-${label}-${tag}`;
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, 'APPROVED', true, now() at time zone 'utc') RETURNING id`,
      [`TPC null ${label}`, slug, `${slug}@example.test`],
    );
    tenantIds.push(t.id);
    return t.id as string;
  };
  const plan = async (name: string) => {
    const [p] = await ds.query(
      `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
       VALUES ($1, '0.00', 'MONTHLY', true, false) RETURNING id`,
      [`${name} ${tag}`],
    );
    planIds.push(p.id);
    return p.id as string;
  };
  const sub = async (
    tenantId: string,
    planId: string | null,
    pending: string | null,
  ) =>
    (
      await ds.query(
        `INSERT INTO subscriptions ("tenantId","planId",pending_plan_id,status,starts_at,ends_at,auto_renew)
         VALUES ($1,$2,$3,'ACTIVE', now() - interval '5 days', now() + interval '9 days', false)
         RETURNING id`,
        [tenantId, planId, pending],
      )
    )[0].id as string;
  const pendingOf = async (subId: string) =>
    (
      await ds.query(
        `SELECT pending_plan_id FROM subscriptions WHERE id = $1`,
        [subId],
      )
    )[0]?.pending_plan_id ?? null;
  const planExists = async (id: string) =>
    (
      await ds.query(
        `SELECT count(*)::int n FROM subscription_plans WHERE id = $1`,
        [id],
      )
    )[0].n === 1;
  const blockersOf = async (selected: string[], id: string) =>
    (await analysePlans(ds, selected)).verdicts.find((v) => v.id === id)!;

  beforeAll(async () => {
    ds = SeedDataSource.isInitialized
      ? SeedDataSource
      : await SeedDataSource.initialize();
  }, 60_000);

  afterEach(async () => {
    await ds.query(
      `DELETE FROM subscriptions WHERE "tenantId" = ANY($1::uuid[])`,
      [tenantIds],
    );
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await ds.query(
      `DELETE FROM subscriptions WHERE "tenantId" = ANY($1::uuid[])`,
      [tenantIds],
    );
    await ds.query(
      `DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`,
      [planIds],
    );
    await ds.query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [
      tenantIds,
    ]);
    await ds.destroy();
  });

  // ── the database's own semantics, which the old predicate depended on ─────────────────────────
  describe('Postgres semantics the fix relies on', () => {
    const one = async (sql: string) =>
      (await ds.query(sql))[0].v as boolean | null;
    const A = `'11111111-1111-1111-1111-111111111111'::uuid`;
    const B = `'22222222-2222-2222-2222-222222222222'::uuid`;

    it('<> ALL / NOT IN: NULL on the outer side or inside the list is NULL, never TRUE', async () => {
      expect(
        await one(`SELECT NULL::uuid <> ALL(ARRAY[${A}]) AS v`),
      ).toBeNull();
      expect(
        await one(`SELECT ${B} <> ALL(ARRAY[${A}, NULL]) AS v`),
      ).toBeNull();
      expect(
        await one(
          `SELECT ${B} NOT IN (SELECT ${A} UNION ALL SELECT NULL) AS v`,
        ),
      ).toBeNull();
      expect(await one(`SELECT NULL::uuid <> ALL('{}'::uuid[]) AS v`)).toBe(
        true,
      ); // empty list
    });

    it('(x = ANY(list)) IS NOT TRUE: TRUE unless x is really in the list', async () => {
      const f = (x: string, list: string) =>
        one(`SELECT (${x} = ANY(${list})) IS NOT TRUE AS v`);
      expect(await f(B, `ARRAY[${A}]`)).toBe(true); // list without NULL, no match
      expect(await f(A, `ARRAY[${A}]`)).toBe(false); // match
      expect(await f(B, `ARRAY[${A}, NULL]`)).toBe(true); // list containing NULL, no match
      expect(await f(A, `ARRAY[${A}, NULL]`)).toBe(false); // list containing NULL, match
      expect(await f(B, `'{}'::uuid[]`)).toBe(true); // empty list
      expect(await f(`NULL::uuid`, `ARRAY[${A}]`)).toBe(true); // outer NULL
      expect(await f(`NULL::uuid`, `'{}'::uuid[]`)).toBe(true); // outer NULL, empty list
    });
  });

  // ── the business query ────────────────────────────────────────────────────────────────────────
  it('a subscription on a plan that stays holds the plan it scheduled (non-NULL outer, no match)', async () => {
    const t = await tenant('a');
    const target = await plan('Target A');
    const kept = await plan('Kept A');
    await sub(t, kept, target);
    const v = await blockersOf([target], target);
    expect(v.verdict).toBe('HELD');
    expect(v.blockers).toEqual([
      { code: 'SCHEDULED_FROM_OTHER_PLAN', count: 1 },
    ]);
  });

  it('a subscription whose own plan is going too does not hold it (match)', async () => {
    const t = await tenant('b');
    const target = await plan('Target B');
    const going = await plan('Going B');
    await sub(t, going, target);
    const analysis = await analysePlans(ds, [target, going]);
    expect(analysis.deletable.sort()).toEqual([target, going].sort());
    expect(analysis.verdicts.every((v) => v.blockers.length === 0)).toBe(true);
  });

  it('a plan nobody scheduled has no blocker (no matching rows at all)', async () => {
    const target = await plan('Target C');
    const v = await blockersOf([target], target);
    expect(v.verdict).toBe('DELETE');
    expect(v.blockers).toEqual([]);
  });

  it('a subscription with NO current plan (planId NULL) that scheduled the plan holds it (outer NULL)', async () => {
    const t = await tenant('d');
    const target = await plan('Target D');
    await sub(t, null, target);
    const v = await blockersOf([target], target);
    expect(v.verdict).toBe('HELD');
    expect(v.blockers).toEqual([
      { code: 'SCHEDULED_FROM_OTHER_PLAN', count: 1 },
    ]);
  });

  it('counts every clinic exactly, and only rows that schedule THIS plan (several tenants)', async () => {
    const t1 = await tenant('e1');
    const t2 = await tenant('e2');
    const t3 = await tenant('e3');
    const t4 = await tenant('e4'); // one live subscription per clinic (UQ_subscriptions_live_per_tenant)
    const target = await plan('Target E');
    const other = await plan('Other E');
    const kept = await plan('Kept E');
    await sub(t1, null, target); // counts: NULL plan
    await sub(t2, kept, target); // counts: plan stays
    await sub(t3, kept, other); // another plan's schedule: not this plan's blocker
    await sub(t4, target, null); // on the plan itself, nothing scheduled: deleted with it
    const v = await blockersOf([target], target);
    expect(v.blockers).toEqual([
      { code: 'SCHEDULED_FROM_OTHER_PLAN', count: 2 },
    ]);
  });

  it('applying the cleanup keeps the plan and the NULL-plan subscription’s scheduled change', async () => {
    const tA = await tenant('f1');
    const tB = await tenant('f2');
    const target = await plan('Target F');
    const free = await plan('Free F');
    const scheduledSub = await sub(tA, null, target);
    const otherTenantSub = await sub(tB, free, null);

    const report = await runCleanup(ds.manager, {
      planIds: [target, free],
      apply: true,
    });

    // Before the fix: target was deleted and scheduledSub.pending_plan_id silently became NULL.
    expect(await planExists(target)).toBe(true);
    expect(await pendingOf(scheduledSub)).toBe(target);
    expect(report.retained.heldPlans.map((p) => p.id)).toEqual([target]);
    // The unrelated plan still goes, with its own clinic's subscription — nothing else changes.
    expect(await planExists(free)).toBe(false);
    expect(await pendingOf(otherTenantSub)).toBeNull();
    expect(
      (
        await ds.query(
          `SELECT count(*)::int n FROM subscriptions WHERE id = $1`,
          [otherTenantSub],
        )
      )[0].n,
    ).toBe(0);
    expect(Object.values(report.orphans).every((n) => n === 0)).toBe(true);
  });

  // ── the protected-table guard vs. OTHER sessions ──────────────────────────────────────────────
  // CI run 48969167780: other suites sharing the database committed tenant/user deletes while this
  // spec's cleanup ran, and the guard (whole-table counts before vs after) rolled a correct run
  // back. In production the same happens whenever a clinic signs up mid-run. The guard must see
  // only what the cleanup itself changed.
  it('a commit by ANOTHER session mid-run does not trip the protected-table guard', async () => {
    const t = await tenant('g1');
    const free = await plan('Free G');
    await sub(t, free, null);

    // Commit a new tenant from a separate pooled connection right before the plan delete, i.e.
    // between the guard's "before" and "after" counts. Deterministic, unlike a real race.
    const realTransaction = ds.manager.transaction.bind(ds.manager);
    let injected = false;
    // `transaction(work)` or `transaction(isolation, work)`: pass through whichever was used.
    const spy = jest
      .spyOn(ds.manager, 'transaction')
      .mockImplementation((async (...args: any[]) => {
        const work = args[args.length - 1];
        const wrapped = (tx: any) =>
          work({
            query: async (sql: string, params?: unknown[]) => {
              if (!injected && /\bDELETE FROM subscription_plans\b/.test(sql)) {
                injected = true;
                await tenant('g-concurrent');
              }
              return tx.query(sql, params);
            },
          });
        return args.length > 1
          ? realTransaction(args[0], wrapped)
          : realTransaction(wrapped);
      }) as any);

    try {
      const report = await runCleanup(ds.manager, {
        planIds: [free],
        apply: true,
      });
      expect(injected).toBe(true);
      expect(report.retained.protectedTablesUnchanged).toBe(true);
      expect(await planExists(free)).toBe(false);
      expect(spy).toHaveBeenCalledWith(CLEANUP_ISOLATION, expect.any(Function));
    } finally {
      spy.mockRestore();
    }
  });
});
