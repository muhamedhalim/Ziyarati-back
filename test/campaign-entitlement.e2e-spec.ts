/**
 * Campaigns entitlement and the monthly campaign allowance, end to end
 * (patient-messaging audit 2026-12-12): real HTTP, real Postgres + Redis.
 *
 * ROOT CAUSE pinned here: every plan sells campaigns (`max_campaigns`, shown as
 * "Campaigns / month": Starter 5, Silver 10, Gold 30), but `campaigns` ships
 * default-off and was not tied to that allowance, so a paying clinic with 0 of
 * 10 used got 403 FEATURE_NOT_IN_PLAN on every `/campaigns` route (seen live on
 * production). `plan-limit-bypass.e2e-spec.ts` never saw it: its fixtures grant
 * the capability per clinic. Every clinic below is an ORDINARY subscriber with
 * no per-clinic grant unless the test says otherwise.
 *
 * The billing policy under test (unchanged by the fix): one unit per campaign
 * CREATED (create or duplicate) per UTC calendar month and subscription; edit and
 * schedule are free; delete gives nothing back; the meter carries across a
 * re-subscription in the same month (SUB-12).
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  createE2eApp,
  grantSystemRole,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  resetBillingMode,
  seedUsage,
  setPaidMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { Subscription } from '../src/entities/SaaS-Core/Subscription';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { BillingCycle, SubscriptionStatus } from '../src/entities/enums';

const API = '/api/v1';

describe('Campaigns allowance — ordinary subscribers, real Postgres + Redis', () => {
  let e2e: E2eApp;

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const data = (res: request.Response) => res.body.data ?? res.body;
  const invalidate = (tenantId: string) =>
    e2e.app.get(AccessControlService).invalidate(tenantId);

  /** A plan selling `n` campaigns a month (`null` = column left undecided); NO grant. */
  const plain = (label: string, n: number | null, features: string[] = []) =>
    createSubscribedOwnerFixture(
      e2e,
      label,
      n === null ? {} : { max_campaigns: n },
      features,
    );

  const create = (token: string, name = 'Campaign') =>
    http()
      .post(`${API}/campaigns`)
      .set(...authHeader(token))
      .send({ type: 'PROMOTION', name });
  const duplicate = (token: string, id: string) =>
    http()
      .post(`${API}/campaigns/${id}/duplicate`)
      .set(...authHeader(token));
  const list = (token: string) =>
    http()
      .get(`${API}/campaigns?page=1&limit=10`)
      .set(...authHeader(token));

  /** Campaign rows the clinic owns (archived ones included). */
  const rows = async (tenantId: string): Promise<number> =>
    (
      await db().query(
        `SELECT count(*)::int AS n FROM campaigns WHERE "tenantId" = $1`,
        [tenantId],
      )
    )[0].n;
  /** This month's meter for one subscription. */
  const used = async (subscriptionId: string): Promise<number> =>
    (
      await db().query(
        `SELECT COALESCE(SUM(campaigns_used), 0)::int AS n
           FROM subscription_usage
          WHERE subscription_id = $1 AND period_month = $2`,
        [subscriptionId, periodMonth(new Date())],
      )
    )[0].n;
  const periodMonth = (d: Date) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

  /** A second plan row, for the plan-change cases. */
  const planSelling = async (label: string, n: number) => {
    const plans = db().getRepository(SubscriptionPlan);
    return plans.save(
      plans.create({
        name: `E2E Plan ${label}-${randomUUID().slice(0, 8)}`,
        price: '99.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_campaigns: n,
      }),
    );
  };
  /** Cancel the current subscription and subscribe again on `planId`, same month. */
  const resubscribe = async (c: SubscribedOwnerFixture, planId: string) => {
    await db().query(
      `UPDATE subscriptions SET status = 'CANCELLED' WHERE id = $1`,
      [c.subscriptionId],
    );
    const subs = db().getRepository(Subscription);
    const next = await subs.save(
      subs.create({
        tenant: { id: c.tenantId } as Tenant,
        plan: { id: planId } as SubscriptionPlan,
        status: SubscriptionStatus.ACTIVE,
        starts_at: new Date(),
        ends_at: new Date(Date.now() + 30 * 86_400_000),
        auto_renew: false,
      }),
    );
    invalidate(c.tenantId);
    return next.id;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
  }, 90_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  describe('ROOT CAUSE: a Silver subscriber (10 a month) with no grant', () => {
    let c: SubscribedOwnerFixture;
    beforeAll(async () => {
      c = await plain('cmp-root', 10);
    });

    it('lists its campaigns instead of 403 FEATURE_NOT_IN_PLAN', async () => {
      const res = await list(c.token);
      expect(res.status).toBe(200);
    });

    it('sees Campaigns as available, included and metered at 0 of 10', async () => {
      const effective = data(
        await http()
          .get(`${API}/feature-flags/effective`)
          .set(...authHeader(c.token)),
      );
      const campaigns = (effective.features ?? effective).find(
        (f: { featureKey: string }) => f.featureKey === 'campaigns',
      );
      expect(campaigns).toMatchObject({
        available: true,
        planIncluded: true,
        blockedReason: null,
        usage: { used: 0, limit: 10 },
      });
    });

    it('the public catalogue lists Campaigns on a plan that sells them', async () => {
      const res = await http().get(`${API}/public/plans`);
      expect(res.status).toBe(200);
      const mine = data(res).plans.find(
        (p: { id: string }) => p.id === c.planId,
      );
      expect(mine.features.map((f: { key: string }) => f.key)).toContain(
        'campaigns',
      );
    });
  });

  describe('boundaries by plan: every campaign up to the allowance, then a structured 422', () => {
    it.each([
      ['Starter', 5],
      ['Silver', 10],
      ['Gold', 30],
    ])(
      '%s (%i a month)',
      async (name, n) => {
        // Fixture emails must be lowercase (ck_user_email_lowercase).
        const c = await plain(`cmp-${name.toLowerCase()}`, n);
        for (let i = 1; i <= n; i++) {
          const res = await create(c.token, `${name} ${i}`);
          expect(res.status).toBe(201);
        }
        const over = await create(c.token, `${name} over`);
        expect(over.status).toBe(422);
        expect(over.body).toMatchObject({
          code: 'USAGE_LIMIT_EXCEEDED',
          context: { metric: 'CAMPAIGNS', used: n, limit: n, requested: 1 },
        });
        expect(await rows(c.tenantId)).toBe(n);
        expect(await used(c.subscriptionId)).toBe(n);
      },
      90_000,
    );
  });

  describe('what counts against the month', () => {
    it('a duplicate is a new campaign: it consumes a unit and is refused at the cap', async () => {
      const c = await plain('cmp-dup', 2);
      const first = await create(c.token);
      expect(first.status).toBe(201);
      expect((await duplicate(c.token, data(first).id)).status).toBe(201);
      expect(await used(c.subscriptionId)).toBe(2);

      const over = await duplicate(c.token, data(first).id);
      expect(over.status).toBe(422);
      expect(over.body.code).toBe('USAGE_LIMIT_EXCEEDED');
      expect(await rows(c.tenantId)).toBe(2);
    });

    it('deleting a draft gives no unit back (delete, then create, is still refused)', async () => {
      const c = await plain('cmp-del', 1);
      const first = await create(c.token);
      expect(first.status).toBe(201);
      const del = await http()
        .delete(`${API}/campaigns/${data(first).id}`)
        .set(...authHeader(c.token));
      expect(del.status).toBe(204);
      expect(await rows(c.tenantId)).toBe(0);

      const again = await create(c.token);
      expect(again.status).toBe(422);
      expect(await used(c.subscriptionId)).toBe(1);
    });

    it('only a draft can be deleted: a scheduled or active campaign gets 409 and is kept', async () => {
      const c = await plain('cmp-delguard', 2);
      const first = await create(c.token);
      expect(first.status).toBe(201);
      const id = data(first).id;
      const del = () =>
        http()
          .delete(`${API}/campaigns/${id}`)
          .set(...authHeader(c.token));

      const schedule = await http()
        .post(`${API}/campaigns/${id}/schedule`)
        .set(...authHeader(c.token))
        .send({
          scheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        });
      expect(schedule.status).toBe(200);
      const scheduled = await del();
      expect(scheduled.status).toBe(409);
      expect(scheduled.body.code).toBe('CONFLICT');

      // A launched campaign (its delivery history must survive).
      await db().query(
        `UPDATE campaigns SET lifecycle = 'ACTIVE' WHERE id = $1`,
        [id],
      );
      expect((await del()).status).toBe(409);
      expect(await rows(c.tenantId)).toBe(1);

      // Archive is the way out, and it keeps the row.
      const archive = await http()
        .post(`${API}/campaigns/${id}/archive`)
        .set(...authHeader(c.token));
      expect([200, 201]).toContain(archive.status);
      expect(await rows(c.tenantId)).toBe(1);
    });

    it('edit and schedule are free: both still work at the cap and use nothing', async () => {
      const c = await plain('cmp-edit', 1);
      const first = await create(c.token);
      expect(first.status).toBe(201);
      const id = data(first).id;

      const edit = await http()
        .patch(`${API}/campaigns/${id}`)
        .set(...authHeader(c.token))
        .send({ name: 'Renamed at the cap' });
      expect(edit.status).toBe(200);

      const schedule = await http()
        .post(`${API}/campaigns/${id}/schedule`)
        .set(...authHeader(c.token))
        .send({
          scheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        });
      expect(schedule.status).toBe(200);
      expect(data(schedule).lifecycle).toBe('SCHEDULED');
      expect(await used(c.subscriptionId)).toBe(1);
    });
  });

  describe('concurrency (the admission is one atomic guarded UPDATE)', () => {
    it('two parallel creates at N−1 admit exactly one', async () => {
      const c = await plain('cmp-race2', 5);
      await seedUsage(e2e, c.tenantId, c.subscriptionId, 'campaigns_used', 4);
      const results = await Promise.all([
        create(c.token, 'race a'),
        create(c.token, 'race b'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      expect(await used(c.subscriptionId)).toBe(5);
      expect(await rows(c.tenantId)).toBe(1);
    });

    it('ten parallel creates at N−5 admit exactly five', async () => {
      const c = await plain('cmp-race10', 10);
      await seedUsage(e2e, c.tenantId, c.subscriptionId, 'campaigns_used', 5);
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => create(c.token, `race ${i}`)),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(5);
      expect(statuses.filter((s) => s === 422)).toHaveLength(5);
      expect(await used(c.subscriptionId)).toBe(10);
      expect(await rows(c.tenantId)).toBe(5);
    }, 60_000);
  });

  describe('months and plan changes', () => {
    it('last month at the cap does not block this month', async () => {
      const c = await plain('cmp-month', 1);
      const now = new Date();
      const lastMonth = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15),
      );
      await db().query(
        `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, campaigns_used)
         VALUES ($1, $2, $3, 1)`,
        [c.tenantId, c.subscriptionId, periodMonth(lastMonth)],
      );
      expect((await create(c.token)).status).toBe(201);
      expect((await create(c.token)).status).toBe(422);
    });

    it('upgrading mid-month (5 used → a 10 plan) leaves exactly 5 more', async () => {
      const c = await plain('cmp-up', 5);
      for (let i = 0; i < 5; i++)
        expect((await create(c.token)).status).toBe(201);
      const silver = await planSelling('silver', 10);
      await resubscribe(c, silver.id);

      for (let i = 0; i < 5; i++) {
        expect((await create(c.token, `after upgrade ${i}`)).status).toBe(201);
      }
      const over = await create(c.token, 'after upgrade over');
      expect(over.status).toBe(422);
      expect(over.body.context).toMatchObject({ used: 10, limit: 10 });
    }, 60_000);

    it('downgrading mid-month (8 used → a 5 plan) refuses further creates', async () => {
      const c = await plain('cmp-down', 10);
      await seedUsage(e2e, c.tenantId, c.subscriptionId, 'campaigns_used', 8);
      const starter = await planSelling('starter', 5);
      await resubscribe(c, starter.id);

      const res = await create(c.token);
      expect(res.status).toBe(422);
      expect(res.body.context).toMatchObject({ used: 8, limit: 5 });
    });
  });

  describe('overrides, declarations and grants', () => {
    it('a support override raises the cap (7 on a 5 plan)', async () => {
      const c = await plain('cmp-ovr', 5);
      await seedUsage(e2e, c.tenantId, c.subscriptionId, 'campaigns_used', 5);
      await db().query(
        `INSERT INTO tenant_usage_limit_overrides ("tenantId", metric, override_limit, is_active)
         VALUES ($1, 'CAMPAIGNS', 7, true)`,
        [c.tenantId],
      );
      invalidate(c.tenantId);
      expect((await create(c.token, 'override 6')).status).toBe(201);
      expect((await create(c.token, 'override 7')).status).toBe(201);
      const over = await create(c.token, 'override 8');
      expect(over.status).toBe(422);
      expect(over.body.context).toMatchObject({ used: 7, limit: 7 });
    });

    it('a plan selling 0 campaigns: not in the plan (403), never a quota error', async () => {
      const c = await plain('cmp-zero', 0);
      const res = await list(c.token);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FEATURE_NOT_IN_PLAN');
      const write = await create(c.token);
      expect(write.status).toBe(403);
      expect(write.body.code).toBe('FEATURE_NOT_IN_PLAN');
      expect(await rows(c.tenantId)).toBe(0);
    });

    it('an undecided allowance (NULL, undeclared) keeps the old rule: no grant, no campaigns', async () => {
      const c = await plain('cmp-null', null);
      const res = await list(c.token);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FEATURE_NOT_IN_PLAN');
    });

    it('a declared "unlimited" allowance includes campaigns, unmetered', async () => {
      const c = await plain('cmp-unl', null);
      await db().query(
        `UPDATE subscription_plans
            SET limit_declarations = '{"max_campaigns":"unlimited"}'::jsonb
          WHERE id = $1`,
        [c.planId],
      );
      invalidate(c.tenantId);
      for (let i = 0; i < 3; i++) {
        expect((await create(c.token, `unlimited ${i}`)).status).toBe(201);
      }
      expect(await rows(c.tenantId)).toBe(3);
    });

    it('a per-clinic grant on a plan selling 0: the screens open, but the plan still caps creating at 0', async () => {
      // The grant switches the capability ON; with no `feature_plans` row the plan
      // still INCLUDES it (rule 4), so the plan's own allowance meters it — the
      // same policy as WhatsApp's "allowance 0 with a per-clinic grant". Access is
      // not quota: a grant opens the feature, the plan decides how many.
      const c = await plain('cmp-grant', 0, ['campaigns']);
      expect((await list(c.token)).status).toBe(200);
      const res = await create(c.token);
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: 'USAGE_LIMIT_EXCEEDED',
        context: { metric: 'CAMPAIGNS', used: 0, limit: 0 },
      });
      expect(await rows(c.tenantId)).toBe(0);
    });

    it('an administrative suspension of Campaigns outranks the plan', async () => {
      const c = await plain('cmp-susp', 10);
      await db().query(
        `INSERT INTO feature_flags ("tenantId", feature_key, is_enabled, is_suspended, source)
         VALUES ($1, 'campaigns', false, true, 'PLATFORM_ADMIN')`,
        [c.tenantId],
      );
      invalidate(c.tenantId);
      expect((await list(c.token)).status).toBe(403);
      expect((await create(c.token)).status).toBe(403);
      expect(await rows(c.tenantId)).toBe(0);
    });

    it.each([
      ['grace ended (GRACE_EXPIRED)', `status = 'GRACE_EXPIRED'`],
      [
        'cancelled and past its end',
        `status = 'CANCELLED', ends_at = now() - interval '40 days'`,
      ],
    ])(
      'a lapsed subscription (%s) is not rescued by the campaigns its plan sold',
      async (_label, set) => {
        const c = await plain('cmp-lapsed', 10);
        await db().query(`UPDATE subscriptions SET ${set} WHERE id = $1`, [
          c.subscriptionId,
        ]);
        invalidate(c.tenantId);
        const res = await create(c.token);
        expect([403, 422]).toContain(res.status);
        expect([
          'SUBSCRIPTION_GRACE_EXPIRED',
          'NO_ACTIVE_SUBSCRIPTION',
        ]).toContain(res.body.code);
        expect(await rows(c.tenantId)).toBe(0);
      },
    );
  });

  describe('isolation and authorization', () => {
    it('one clinic at its cap does not affect another on the same plan size', async () => {
      const a = await plain('cmp-iso-a', 1);
      const b = await plain('cmp-iso-b', 1);
      expect((await create(a.token)).status).toBe(201);
      expect((await create(a.token)).status).toBe(422);
      expect((await create(b.token)).status).toBe(201);
    });

    it("another clinic cannot read, edit, delete or duplicate this clinic's campaign (404), and pays nothing", async () => {
      const a = await plain('cmp-idor-a', 5);
      const b = await plain('cmp-idor-b', 5);
      const id = data(await create(a.token)).id;

      const asB = (r: request.Test) => r.set(...authHeader(b.token));
      expect((await asB(http().get(`${API}/campaigns/${id}`))).status).toBe(
        404,
      );
      expect(
        (await asB(http().patch(`${API}/campaigns/${id}`).send({ name: 'x' })))
          .status,
      ).toBe(404);
      expect((await asB(http().delete(`${API}/campaigns/${id}`))).status).toBe(
        404,
      );
      expect(
        (await asB(http().post(`${API}/campaigns/${id}/duplicate`))).status,
      ).toBe(404);

      expect(await rows(a.tenantId)).toBe(1);
      expect(await used(b.subscriptionId)).toBe(0);
    });

    it('a receptionist (campaigns.read only) can list but not create', async () => {
      const c = await plain('cmp-rbac', 5);
      const users = db().getRepository(User);
      const reception = await users.save(
        users.create({
          tenant: { id: c.tenantId } as Tenant,
          email: `reception-${randomUUID().slice(0, 8)}@example.test`,
          full_name: 'E2E Receptionist',
          is_active: true,
        }),
      );
      await grantSystemRole(e2e, reception.id, 'receptionist');
      const token = await e2e.jwt.signAsync(
        { sub: reception.id, tenantId: c.tenantId, type: 'access' },
        {
          secret: e2e.config.get<string>(
            'JWT_ACCESS_SECRET',
            'dev-access-secret',
          ),
          expiresIn: '15m',
        },
      );

      expect((await list(token)).status).toBe(200);
      expect((await create(token)).status).toBe(403);
      expect(await used(c.subscriptionId)).toBe(0);
    });
  });
});
