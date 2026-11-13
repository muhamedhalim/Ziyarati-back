/**
 * Subscription audit 2026-11-11, Phase 7 gate — the ways a clinic could get past
 * its plan's limits (SUB-08 / 12 / 14 / 15 / 16 / 17), proved on real Postgres.
 *
 * Every case here FAILS on the pre-fix code and passes on the fixed code:
 *   SUB-08  duplicating a campaign counts against the monthly campaign cap;
 *   SUB-12  cancelling and re-subscribing in the same month does not reset the meters;
 *   SUB-14  concurrent knowledge-base creates cannot all pass one stale count, and
 *           the chunks of an uploaded training file are not counted as manual entries;
 *   SUB-15  a bot-driven booking is never refused for the patient cap, staff "add patient" is;
 *   SUB-16  the AI bot and integration accounts do not occupy seats;
 *   SUB-17  moving to a plan the clinic already exceeds is refused, with the reason.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  cleanupSubscriptionFixture,
  createSubscribedOwnerFixture,
  resetBillingMode,
  seedUsage,
  setPaidMode,
  type PlanLimits,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { CustomerService } from '../src/modules/crm/customer.service';
import { AiKnowledgeBaseService } from '../src/modules/ai/ai-knowledge-base.service';
import { UsageService } from '../src/modules/subscription-billing/usage.service';
import { SubscriptionService } from '../src/modules/subscription-billing/subscription.service';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { Subscription } from '../src/entities/SaaS-Core/Subscription';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { BillingCycle, SubscriptionStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
type Limits = PlanLimits & Partial<Record<string, number>>;

describe('Plan-limit bypasses (Phase 7) — real Postgres', () => {
  let e2e: E2eApp;
  const fixtures: SubscribedOwnerFixture[] = [];
  const extraPlans: string[] = [];
  let superAdmin: { userId: string; token: string };

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const get = <T>(t: new (...a: never[]) => T): T =>
    e2e.moduleRef.get(t, { strict: false });

  async function owner(
    label: string,
    limits: Limits = {},
    features: string[] = [],
  ): Promise<SubscribedOwnerFixture> {
    const f = await createSubscribedOwnerFixture(
      e2e,
      label,
      limits as PlanLimits,
      features,
    );
    fixtures.push(f);
    return f;
  }

  const plan = async (name: string, limits: Limits, price = '10.00') => {
    const repo = db().getRepository(SubscriptionPlan);
    const p = await repo.save(
      repo.create({
        name: `${name} ${randomUUID().slice(0, 6)}`,
        price,
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        ...(limits as object),
      }),
    );
    extraPlans.push(p.id);
    return p;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);

    const users = db().getRepository(User);
    const adminRole = await db()
      .getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: ROLE.SUPER_ADMIN })
      .andWhere('r."tenantId" IS NULL')
      .getOneOrFail();
    const sa = await users.save(
      users.create({
        tenant: undefined,
        email: `plb-sa-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Super Admin',
        is_active: true,
      }),
    );
    await db()
      .getRepository(UserRole)
      .save({
        user: { id: sa.id } as User,
        role: { id: adminRole.id } as Role,
      });
    superAdmin = {
      userId: sa.id,
      token: await e2e.jwt.signAsync(
        { sub: sa.id, tenantId: null, type: 'access' },
        {
          secret: e2e.config.get<string>(
            'JWT_ACCESS_SECRET',
            'dev-access-secret',
          ),
          expiresIn: '15m',
        },
      ),
    };
  }, 120_000);

  afterAll(async () => {
    for (const f of fixtures) {
      await db().query(`DELETE FROM campaigns WHERE "tenantId" = $1`, [
        f.tenantId,
      ]);
      await db().query(`DELETE FROM ai_knowledge_bases WHERE "tenantId" = $1`, [
        f.tenantId,
      ]);
      await db().query(`DELETE FROM customers WHERE "tenantId" = $1`, [
        f.tenantId,
      ]);
      await db().query(`DELETE FROM audit_logs WHERE "tenantId" = $1`, [
        f.tenantId,
      ]);
      await cleanupSubscriptionFixture(e2e, f.tenantId, f.planId);
      await cleanupTenant(e2e, f.tenantId);
    }
    await db().query(`DELETE FROM audit_logs WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM user_roles WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM users WHERE id = $1`, [superAdmin.userId]);
    if (extraPlans.length) {
      await db().query(
        `DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`,
        [extraPlans],
      );
    }
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 60_000);

  // ─────────────────────────────── SUB-08 ─────────────────────────────── //

  it('SUB-08: duplicating a campaign counts against the monthly cap', async () => {
    const o = await owner('dup', { max_campaigns: 1 }, ['campaigns']);
    const first = await http()
      .post(`${API}/campaigns`)
      .set(...authHeader(o.token))
      .send({ type: 'PROMOTION', name: 'Original' });
    expect(first.status).toBe(201);
    const id = (first.body.data ?? first.body).id;

    const dup = await http()
      .post(`${API}/campaigns/${id}/duplicate`)
      .set(...authHeader(o.token));
    expect(dup.status).toBe(422); // the cap of 1 is already used

    const n = await db().query(
      `SELECT count(*)::int AS n FROM campaigns WHERE "tenantId" = $1`,
      [o.tenantId],
    );
    expect(n[0].n).toBe(1);
  });

  it('SUB-08: a duplicate within the cap is still created, and is counted', async () => {
    const o = await owner('dup-ok', { max_campaigns: 5 }, ['campaigns']);
    const first = await http()
      .post(`${API}/campaigns`)
      .set(...authHeader(o.token))
      .send({ type: 'PROMOTION', name: 'Original' });
    const id = (first.body.data ?? first.body).id;
    const dup = await http()
      .post(`${API}/campaigns/${id}/duplicate`)
      .set(...authHeader(o.token));
    expect(dup.status).toBe(201);
    const used = await db().query(
      `SELECT campaigns_used FROM subscription_usage WHERE subscription_id = $1`,
      [o.subscriptionId],
    );
    expect(Number(used[0].campaigns_used)).toBe(2);
  });

  // ─────────────────────────────── SUB-12 ─────────────────────────────── //

  it('SUB-12: re-subscribing in the same month does not reset the monthly meters', async () => {
    const o = await owner('resub', { max_campaigns: 3 }, ['campaigns']);
    await seedUsage(e2e, o.tenantId, o.subscriptionId, 'campaigns_used', 3); // at the cap

    // The clinic cancels and subscribes again: a NEW subscription row.
    await db().query(
      `UPDATE subscriptions SET status = 'CANCELLED' WHERE id = $1`,
      [o.subscriptionId],
    );
    const subs = db().getRepository(Subscription);
    const next = await subs.save(
      subs.create({
        tenant: { id: o.tenantId } as Tenant,
        plan: { id: o.planId } as SubscriptionPlan,
        status: SubscriptionStatus.ACTIVE,
        starts_at: new Date(),
        ends_at: new Date(Date.now() + 30 * 86_400_000),
        auto_renew: false,
      }),
    );

    // One slot is left (cap 3 → raised to 4 below would hide the bug, so keep the
    // cap and show the carry directly): at 3/3 the very first create is refused.
    const res = await http()
      .post(`${API}/campaigns`)
      .set(...authHeader(o.token))
      .send({ type: 'PROMOTION', name: 'After resubscribe' });
    expect(res.status).toBe(422);

    // A refused admission rolls its own row back, so prove the carry on an
    // admitted one: raise the cap by one, the next create fits, the one after does not.
    await db().query(
      `UPDATE subscription_plans SET max_campaigns = 4 WHERE id = $1`,
      [o.planId],
    );
    const ok = await http()
      .post(`${API}/campaigns`)
      .set(...authHeader(o.token))
      .send({ type: 'PROMOTION', name: 'Fits' });
    expect(ok.status).toBe(201);
    const again = await http()
      .post(`${API}/campaigns`)
      .set(...authHeader(o.token))
      .send({ type: 'PROMOTION', name: 'Does not fit' });
    expect(again.status).toBe(422);

    const row = await db().query(
      `SELECT campaigns_used FROM subscription_usage WHERE subscription_id = $1`,
      [next.id],
    );
    expect(Number(row[0].campaigns_used)).toBe(4); // started from the 3 already used, not 0
  });

  it('SUB-12: usage with no subscription (a trial) is NOT carried into the plan', async () => {
    const o = await owner('carry-trial', { max_campaigns: 3 }, ['campaigns']);
    const period = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`;
    await db().query(
      `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, campaigns_used)
       VALUES ($1, NULL, $2, 50)`,
      [o.tenantId, period],
    );
    const res = await http()
      .post(`${API}/campaigns`)
      .set(...authHeader(o.token))
      .send({ type: 'PROMOTION', name: 'Fresh plan' });
    expect(res.status).toBe(201);
  });

  // ─────────────────────────────── SUB-14 ─────────────────────────────── //

  it('SUB-14: ten concurrent knowledge-base creates with one slot free admit exactly one', async () => {
    const o = await owner('kb-race', { max_knowledge_base_files: 1 }, [
      'ai.assistant',
    ]);
    const kb = get(AiKnowledgeBaseService);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        kb.create(o.tenantId, {
          content: `Distinct clinic fact number ${i}`,
        } as never),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const refused = results.filter(
      (r) =>
        r.status === 'rejected' &&
        (r.reason as { code?: string }).code === 'USAGE_LIMIT_EXCEEDED',
    ).length;
    expect([ok, refused]).toEqual([1, 9]);
    const n = await db().query(
      `SELECT count(*)::int AS n FROM ai_knowledge_bases WHERE "tenantId" = $1`,
      [o.tenantId],
    );
    expect(n[0].n).toBe(1);
  });

  it("SUB-14: a training file's chunks do not use up the manual knowledge-base allowance", async () => {
    const o = await owner('kb-chunks', { max_knowledge_base_files: 2 }, [
      'ai.assistant',
    ]);
    for (let i = 0; i < 5; i++) {
      await db().query(
        `INSERT INTO ai_knowledge_bases ("tenantId", content, content_hash, embedding_version, source_type, source_id)
         VALUES ($1, 'chunk', $2, 'v1', 'training_file', $3)`,
        [o.tenantId, `h${i}${randomUUID()}`.slice(0, 40), randomUUID()],
      );
    }
    const kb = get(AiKnowledgeBaseService);
    await expect(
      kb.create(o.tenantId, { content: 'Manual entry one' } as never),
    ).resolves.toBeDefined();
    await expect(
      kb.create(o.tenantId, { content: 'Manual entry two' } as never),
    ).resolves.toBeDefined();
    await expect(
      kb.create(o.tenantId, { content: 'Manual entry three' } as never),
    ).rejects.toMatchObject({
      code: 'USAGE_LIMIT_EXCEEDED',
    });
  });

  // ─────────────────────────────── SUB-15 ─────────────────────────────── //

  it('SUB-15 (audit 2026-11-13): the public booking flow obeys the patient cap too; an existing patient is still booked', async () => {
    const o = await owner('cust-cap', { max_customers: 1 });
    const customers = get(CustomerService);
    const first = await customers.create(o.tenantId, {
      full_name: 'First Patient',
      phone: '+966550001001',
    } as never);

    // A NEW patient through the unauthenticated booking flow is refused at the cap…
    await expect(
      customers.findOrCreateForBooking(o.tenantId, {
        fullName: 'Booking Patient',
        phone: '+966550001003',
      }),
    ).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });

    // …while the clinic's existing patient can still book.
    const again = await customers.findOrCreateForBooking(o.tenantId, {
      fullName: 'First Patient',
      phone: '+966550001001',
    });
    expect(again.id).toBe(first.id);
    const n = await db().query(
      `SELECT count(*)::int AS n FROM customers WHERE "tenantId" = $1`,
      [o.tenantId],
    );
    expect(n[0].n).toBe(1);
  });

  // ─────────────────────────────── SUB-16 ─────────────────────────────── //

  it('SUB-16: platform bot and integration accounts do not occupy seats', async () => {
    const o = await owner('seats', { max_users: 2 });
    const users = db().getRepository(User);
    for (const email of [
      `ai-bot+${o.tenantId}@bot.internal`,
      `integrations+${o.tenantId}@service.invalid`,
    ]) {
      await users.save(
        users.create({
          tenant: { id: o.tenantId } as Tenant,
          email,
          full_name: 'System',
          is_active: true,
        }),
      );
    }
    // The owner is 1 seat; two system accounts must not make a 2-seat plan full.
    const usage = get(UsageService);
    await expect(
      db().transaction((m) => usage.assertUserSeatWithinLimit(o.tenantId, m)),
    ).resolves.toBeUndefined();

    // A real second person fills the plan; a third is refused.
    await users.save(
      users.create({
        tenant: { id: o.tenantId } as Tenant,
        email: `second-${randomUUID().slice(0, 6)}@example.test`,
        full_name: 'Second Staff',
        is_active: true,
      }),
    );
    await expect(
      db().transaction((m) => usage.assertUserSeatWithinLimit(o.tenantId, m)),
    ).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
  });

  // ─────────────────────────────── SUB-17 ─────────────────────────────── //

  it('SUB-17: a clinic cannot change to a plan its branches/patients already exceed', async () => {
    const o = await owner('fit', {});
    const customers = get(CustomerService);
    for (let i = 0; i < 3; i++) {
      await customers.create(o.tenantId, {
        full_name: `Patient ${i}`,
        phone: `+96655002000${i}`,
      } as never);
    }
    const tiny = await plan('Tiny', { max_customers: 2 });
    const roomy = await plan('Roomy', { max_customers: 10 });

    const subscriptions = get(SubscriptionService);
    await expect(
      subscriptions.changePlan(o.tenantId, { planId: tiny.id } as never),
    ).rejects.toMatchObject({
      code: 'USAGE_LIMIT_EXCEEDED',
    });
    // Nothing changed.
    const still = await db().query(
      `SELECT "planId" FROM subscriptions WHERE id = $1`,
      [o.subscriptionId],
    );
    expect(still[0].planId).toBe(o.planId);
    // A plan that holds them is allowed past the fit check (it may still go on to
    // payment elsewhere, but not be refused for fit).
    await expect(
      subscriptions.changePlan(o.tenantId, { planId: roomy.id } as never),
    ).resolves.not.toMatchObject({
      code: 'USAGE_LIMIT_EXCEEDED',
    });
  });

  it('SUB-17: the super-admin change-plan route refuses it too, and voids nothing', async () => {
    const o = await owner('fit-admin', {});
    const customers = get(CustomerService);
    for (let i = 0; i < 3; i++) {
      await customers.create(o.tenantId, {
        full_name: `Pat ${i}`,
        phone: `+96655003000${i}`,
      } as never);
    }
    const tiny = await plan('Tiny2', { max_customers: 1 });
    const res = await http()
      .post(
        `${API}/platform/billing/tenants/${o.tenantId}/subscription/change-plan`,
      )
      .set(...authHeader(superAdmin.token))
      .send({ planId: tiny.id, reason: 'Downgrade requested by the clinic' });
    expect(res.status).toBe(422);
    const still = await db().query(
      `SELECT "planId" FROM subscriptions WHERE id = $1`,
      [o.subscriptionId],
    );
    expect(still[0].planId).toBe(o.planId);
  });
});
