/**
 * Free-trial messaging — owner and platform HTTP surfaces, real Postgres, real
 * guards. The unit/integration suites prove the logic; this proves the
 * boundaries a request actually crosses:
 *
 *   - authentication (401) and authorization (403) on every new route;
 *   - the trial can only be started in PAID mode, once per clinic (409);
 *   - feedback is bound to the caller's own trial — a body that names a tenant
 *     or subscription is refused (400), a foreign `messageId` is ignored, and
 *     one clinic can never read or overwrite another's answer;
 *   - the platform trial list/feedback list are super-admin only and expose no
 *     owner contact data.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  resetBillingMode,
  setPaidMode,
} from './utils/subscription-e2e-fixtures';
import { BillingModeService } from '../src/modules/subscription-billing/billing-mode.service';
import { BillingMode } from '../src/modules/subscription-billing/platform-billing.constants';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { BillingCycle } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';

describe('Free-trial messaging — owner & platform endpoints (real guards, real Postgres)', () => {
  let e2e: E2eApp;
  let planId: string;
  let ownerA: OwnerFixture;
  let ownerB: OwnerFixture;
  let receptionist: { userId: string; token: string };
  // Holds subscription.read but NOT subscription.manage — the boundary between the two permissions.
  let manager: { userId: string; token: string };
  let superAdmin: { userId: string; token: string };
  const tenantIds: string[] = [];

  const http = () => request(e2e.app.getHttpServer());
  const sign = (sub: string, tenantId: string | null) =>
    e2e.jwt.signAsync(
      { sub, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
  const setMode = (mode: BillingMode) =>
    e2e.moduleRef.get(BillingModeService, { strict: false }).set(mode);
  const startTrial = (o: OwnerFixture) =>
    http()
      .post(`${API}/subscriptions`)
      .set(...authHeader(o.token))
      .send({ planId, startTrial: true });
  const feedbackRows = (tenantId: string) =>
    e2e.dataSource.query(`SELECT * FROM trial_feedback WHERE tenant_id = $1`, [
      tenantId,
    ]);

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);

    const plans = e2e.dataSource.getRepository(SubscriptionPlan);
    planId = (
      await plans.save(
        plans.create({
          name: `E2E Trial Plan ${randomUUID().slice(0, 8)}`,
          price: '99.00',
          billing_cycle: BillingCycle.MONTHLY,
          is_active: true,
          is_custom: false,
        }),
      )
    ).id;

    ownerA = await createOwnerFixture(e2e, 'trial-a');
    ownerB = await createOwnerFixture(e2e, 'trial-b');
    tenantIds.push(ownerA.tenantId, ownerB.tenantId);

    // A staff account in clinic A that is NOT an owner: receptionists do not hold subscription.manage.
    const users = e2e.dataSource.getRepository(User);
    const staff = await users.save(
      users.create({
        tenant: { id: ownerA.tenantId } as Tenant,
        email: `reception-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Receptionist',
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, staff.id, 'receptionist');
    receptionist = {
      userId: staff.id,
      token: await sign(staff.id, ownerA.tenantId),
    };
    const mgr = await users.save(
      users.create({
        tenant: { id: ownerA.tenantId } as Tenant,
        email: `manager-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Manager',
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, mgr.id, 'manager');
    manager = { userId: mgr.id, token: await sign(mgr.id, ownerA.tenantId) };

    // A platform-scope super admin (no tenant).
    const adminRole = await e2e.dataSource
      .getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: ROLE.SUPER_ADMIN })
      .andWhere('r."tenantId" IS NULL')
      .getOneOrFail();
    const admin = await users.save(
      users.create({
        tenant: undefined,
        email: `sa-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Super Admin',
        is_active: true,
      }),
    );
    const userRoles = e2e.dataSource.getRepository(UserRole);
    await userRoles.save(
      userRoles.create({
        user: { id: admin.id } as User,
        role: { id: adminRole.id } as Role,
      }),
    );
    superAdmin = { userId: admin.id, token: await sign(admin.id, null) };
  }, 120_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    for (const id of tenantIds) await cleanupTenant(e2e, id);
    await e2e.dataSource.query(`DELETE FROM user_roles WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await e2e.dataSource.query(`DELETE FROM users WHERE id = $1`, [
      superAdmin.userId,
    ]);
    await e2e.dataSource.query(`DELETE FROM subscription_plans WHERE id = $1`, [
      planId,
    ]);
    await e2e.app.close();
  }, 60_000);

  // ───────────────────────────── authentication ───────────────────────────── //

  describe('unauthenticated callers (401)', () => {
    it.each([
      ['GET', '/subscriptions/trial-eligibility'],
      ['GET', '/subscriptions/trial-feedback'],
      ['PUT', '/subscriptions/trial-feedback'],
      ['GET', '/platform/billing/trial-engagement'],
      ['GET', '/platform/billing/trial-feedback'],
      ['GET', '/platform/billing/trial-messages'],
    ])('%s %s', async (method, path) => {
      const req = http()[method === 'PUT' ? 'put' : 'get'](`${API}${path}`);
      const res = method === 'PUT' ? await req.send({ rating: 5 }) : await req;
      expect(res.status).toBe(401);
    });
  });

  // ───────────────────────────── authorization ────────────────────────────── //

  describe('role boundaries (403)', () => {
    it('a clinic staff role without subscription.manage can neither read nor write feedback', async () => {
      const get = await http()
        .get(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(receptionist.token));
      const put = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(receptionist.token))
        .send({ rating: 5 });
      expect(get.status).toBe(403);
      expect(put.status).toBe(403);
    });

    it('a read-only role (subscription.read) may check eligibility but not touch feedback', async () => {
      const elig = await http()
        .get(`${API}/subscriptions/trial-eligibility`)
        .set(...authHeader(manager.token));
      const get = await http()
        .get(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(manager.token));
      const put = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(manager.token))
        .send({ rating: 1 });
      expect(elig.status).toBe(200);
      expect(get.status).toBe(403);
      expect(put.status).toBe(403);
    });

    it('a clinic owner is refused on every platform trial endpoint', async () => {
      for (const path of [
        '/platform/billing/trial-engagement',
        '/platform/billing/trial-feedback',
        '/platform/billing/trial-messages',
      ]) {
        const res = await http()
          .get(`${API}${path}`)
          .set(...authHeader(ownerA.token));
        expect(res.status).toBe(403);
      }
    });

    it('a clinic staff role is refused on the platform endpoints too', async () => {
      for (const path of [
        '/platform/billing/trial-engagement',
        '/platform/billing/trial-messages',
      ]) {
        const res = await http()
          .get(`${API}${path}`)
          .set(...authHeader(receptionist.token));
        expect(res.status).toBe(403);
      }
    });
  });

  // ─────────────────────────────── trial start ────────────────────────────── //

  describe('starting a trial', () => {
    it('is offered to a clinic with no subscription history', async () => {
      const res = await http()
        .get(`${API}/subscriptions/trial-eligibility`)
        .set(...authHeader(ownerA.token));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ eligible: true, reason: null });
      expect(res.body.durationDays).toBeGreaterThan(0);
    });

    it('is refused in FREE mode, with the reason, and creates nothing', async () => {
      await setMode(BillingMode.FREE);
      try {
        const elig = await http()
          .get(`${API}/subscriptions/trial-eligibility`)
          .set(...authHeader(ownerA.token));
        expect(elig.body).toMatchObject({
          eligible: false,
          reason: 'FREE_MODE',
        });

        const res = await startTrial(ownerA);
        expect(res.status).toBe(409);
        const [{ n }] = await e2e.dataSource.query(
          `SELECT count(*)::int AS n FROM subscriptions WHERE "tenantId" = $1`,
          [ownerA.tenantId],
        );
        expect(n).toBe(0);
      } finally {
        await setMode(BillingMode.PAID);
      }
    });

    it('starts a TRIAL in PAID mode — and a second attempt is a 409', async () => {
      const first = await startTrial(ownerA);
      expect(first.status).toBe(201);
      expect(first.body.subscription.status).toBe('TRIAL');

      const second = await startTrial(ownerA);
      expect(second.status).toBe(409);

      const elig = await http()
        .get(`${API}/subscriptions/trial-eligibility`)
        .set(...authHeader(ownerA.token));
      expect(elig.body).toMatchObject({
        eligible: false,
        reason: 'ALREADY_SUBSCRIBED',
      });
    });
  });

  // ───────────────────────────────── feedback ─────────────────────────────── //

  describe('feedback', () => {
    it('a clinic with no trial has nothing to answer (GET empty, PUT 409)', async () => {
      const get = await http()
        .get(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerB.token));
      expect(get.status).toBe(200);
      expect(get.body).toEqual({
        trial: null,
        feedback: null,
        canSubmit: false,
      });

      const put = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerB.token))
        .send({ rating: 5 });
      expect(put.status).toBe(409);
    });

    it("stores the answer for the caller's own trial and updates it in place", async () => {
      const first = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerA.token))
        .send({ rating: 2, comment: 'Slow at first' });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        canSubmit: true,
        feedback: { rating: 2, comment: 'Slow at first' },
      });
      expect(first.body.trial.daysRemaining).toBeGreaterThan(0);

      const second = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerA.token))
        .send({ rating: 5 });
      expect(second.body.feedback).toMatchObject({ rating: 5, comment: null });

      const rows = await feedbackRows(ownerA.tenantId);
      expect(rows).toHaveLength(1);
      expect(rows[0].submitted_by_user_id).toBe(ownerA.userId);

      const get = await http()
        .get(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerA.token));
      expect(get.body.feedback.rating).toBe(5);
    });

    it.each([
      ['rating 0', { rating: 0 }],
      ['rating 6', { rating: 6 }],
      ['fractional rating', { rating: 3.5 }],
      ['non-numeric rating', { rating: 'five' }],
      ['missing rating', { comment: 'x' }],
      ['comment over 1000 chars', { rating: 4, comment: 'a'.repeat(1001) }],
      ['structured comment', { rating: 4, comment: { a: 1 } }],
      ['non-UUID messageId', { rating: 4, messageId: 'nope' }],
    ])('rejects %s with 400', async (_label, body) => {
      const res = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerA.token))
        .send(body);
      expect(res.status).toBe(400);
    });

    it.each([
      'tenantId',
      'tenant_id',
      'subscriptionId',
      'subscription_id',
      'submitted_by_user_id',
    ])('a body naming %s is refused (mass assignment / IDOR)', async (key) => {
      const res = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerA.token))
        .send({ rating: 1, [key]: randomUUID() });
      expect(res.status).toBe(400);
      // and the stored answer is untouched
      const rows = await feedbackRows(ownerA.tenantId);
      expect(rows[0].rating).toBe(5);
    });

    it("clinic B cannot see A's answer, and B's own answer never touches A's", async () => {
      expect(await startTrial(ownerB).then((r) => r.status)).toBe(201);

      const peek = await http()
        .get(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerB.token));
      expect(peek.body.feedback).toBeNull();

      const put = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerB.token))
        .send({ rating: 1, comment: 'B says no' });
      expect(put.status).toBe(200);

      const a = await feedbackRows(ownerA.tenantId);
      const b = await feedbackRows(ownerB.tenantId);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ rating: 5, comment: null });
      expect(b).toHaveLength(1);
      expect(b[0]).toMatchObject({ rating: 1, comment: 'B says no' });
    });

    it("a messageId from another clinic's trial is ignored, not honoured and not an error", async () => {
      const [sub] = await e2e.dataSource.query(
        `SELECT id FROM subscriptions WHERE "tenantId" = $1`,
        [ownerA.tenantId],
      );
      const [msg] = await e2e.dataSource.query(
        `INSERT INTO trial_engagement_messages
           (tenant_id, subscription_id, stage, sequence, due_at, trial_ends_at, status)
         VALUES ($1, $2, 'WELCOME', 0, now(), now() + interval '14 days', 'SENT') RETURNING id`,
        [ownerA.tenantId, sub.id],
      );

      const res = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerB.token))
        .send({ rating: 3, messageId: msg.id });
      expect(res.status).toBe(200);
      expect(
        (await feedbackRows(ownerB.tenantId))[0].source_message_id,
      ).toBeNull();

      // …but A's own message id is kept.
      const own = await http()
        .put(`${API}/subscriptions/trial-feedback`)
        .set(...authHeader(ownerA.token))
        .send({ rating: 4, messageId: msg.id });
      expect(own.status).toBe(200);
      expect((await feedbackRows(ownerA.tenantId))[0].source_message_id).toBe(
        msg.id,
      );
    });
  });

  // ─────────────────────────── platform admin views ───────────────────────── //

  describe('platform admin views', () => {
    it('lists live trials with messaging status, ratings and the engine state', async () => {
      const res = await http()
        .get(`${API}/platform/billing/trial-engagement`)
        .query({ limit: 100 })
        .set(...authHeader(superAdmin.token));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 1, limit: 100 });
      expect(typeof res.body.messagingActive).toBe('boolean');

      const rowA = res.body.data.find(
        (r: { tenant: { id: string } }) => r.tenant.id === ownerA.tenantId,
      );
      expect(rowA).toBeDefined();
      expect(rowA).toMatchObject({
        rating: 4,
        daysRemaining: expect.any(Number),
      });
      expect(rowA.lastMessage.stage).toBe('WELCOME');
      expect(
        res.body.data.some(
          (r: { tenant: { id: string } }) => r.tenant.id === ownerB.tenantId,
        ),
      ).toBe(true);
    });

    it('exposes no owner contact data', async () => {
      const res = await http()
        .get(`${API}/platform/billing/trial-engagement`)
        .query({ limit: 100 })
        .set(...authHeader(superAdmin.token));
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('@example.test');
      expect(body).not.toContain('contact_email');
    });

    it('lists feedback newest-first with a summary, and filters by rating', async () => {
      const all = await http()
        .get(`${API}/platform/billing/trial-feedback`)
        .set(...authHeader(superAdmin.token));
      expect(all.status).toBe(200);
      expect(all.body.summary.count).toBeGreaterThanOrEqual(2);
      expect(all.body.summary.byRating).toHaveLength(5);
      expect(JSON.stringify(all.body)).not.toContain('@example.test');

      const threes = await http()
        .get(`${API}/platform/billing/trial-feedback`)
        .query({ rating: 3 }) // clinic B's final answer
        .set(...authHeader(superAdmin.token));
      expect(
        threes.body.data.every((r: { rating: number }) => r.rating === 3),
      ).toBe(true);
      expect(
        threes.body.data.some(
          (r: { tenant: { id: string } }) => r.tenant.id === ownerB.tenantId,
        ),
      ).toBe(true);
    });

    it('refuses bad paging and unknown query parameters (400)', async () => {
      for (const query of [
        { limit: 0 },
        { limit: 101 },
        { page: 0 },
        { rating: 9 },
        { tenantId: 'x' },
      ]) {
        const res = await http()
          .get(`${API}/platform/billing/trial-feedback`)
          .query(query)
          .set(...authHeader(superAdmin.token));
        expect(res.status).toBe(400);
      }
    });

    it('the message log lists a clinic\'s messages with their channel outcomes and filters them', async () => {
      const all = await http()
        .get(`${API}/platform/billing/trial-messages`)
        .query({ tenantId: ownerA.tenantId })
        .set(...authHeader(superAdmin.token));
      expect(all.status).toBe(200);
      expect(all.body.total).toBeGreaterThanOrEqual(1);
      expect(all.body.data[0]).toMatchObject({
        kind: 'PLAN',
        tenant: { id: ownerA.tenantId },
        stage: expect.any(String),
        status: expect.any(String),
        inAppStatus: expect.any(String),
        emailStatus: expect.any(String),
        attempts: expect.any(Number),
      });
      expect(all.body.summary.byStatus).toEqual(expect.any(Object));

      const welcome = await http()
        .get(`${API}/platform/billing/trial-messages`)
        .query({ tenantId: ownerA.tenantId, stage: 'WELCOME', kind: 'PLAN' })
        .set(...authHeader(superAdmin.token));
      expect(welcome.status).toBe(200);
      expect(
        welcome.body.data.every((m: { stage: string }) => m.stage === 'WELCOME'),
      ).toBe(true);

      const none = await http()
        .get(`${API}/platform/billing/trial-messages`)
        .query({ tenantId: ownerA.tenantId, kind: 'CLINIC' })
        .set(...authHeader(superAdmin.token));
      expect(none.body.total).toBe(0);
    });

    it('the message log exposes no owner contact data', async () => {
      const res = await http()
        .get(`${API}/platform/billing/trial-messages`)
        .query({ limit: 100 })
        .set(...authHeader(superAdmin.token));
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('@example.test');
      expect(body).not.toContain('contact_email');
    });

    it('the message log refuses unknown values, bad dates and an inverted range (400)', async () => {
      for (const query of [
        { stage: 'NOPE' },
        { status: 'NOPE' },
        { emailStatus: 'NOPE' },
        { kind: 'OTHER' },
        { tenantId: 'x' },
        { from: 'yesterday' },
        { limit: 101 },
        { from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' },
        { notAFilter: 1 },
      ]) {
        const res = await http()
          .get(`${API}/platform/billing/trial-messages`)
          .query(query)
          .set(...authHeader(superAdmin.token));
        expect(res.status).toBe(400);
      }
    });
  });
});
