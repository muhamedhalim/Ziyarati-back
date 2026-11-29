/**
 * Subscription audit 2026-11-11, Phase 6 gate (SUB-07) — the super admin managing
 * a clinic's subscription and free trial, over real HTTP, real Postgres + Redis.
 *
 * Proves what a unit test cannot:
 *   - the routes are super-admin only (a clinic owner gets 403, no token 401) and a
 *     reason is mandatory (400);
 *   - every action changes what the CLINIC's own app is told (`/subscriptions/access-state`)
 *     at once, not at the next cache TTL, and refuses states it must not touch (409);
 *   - nothing invents money: an assigned subscription has no invoice;
 *   - each action leaves its audit row, with the reason;
 *   - extending a trial moves the end, never the start, and re-points the clinic's
 *     undelivered messages instead of losing them;
 *   - one clinic's action never touches another.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { resetBillingMode, setPaidMode } from './utils/subscription-e2e-fixtures';
import { BillingService } from '../src/modules/subscription-billing/billing.service';
import { Subscription } from '../src/entities/SaaS-Core/Subscription';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import {
  BillingCycle,
  InvoiceStatus,
  SubscriptionStatus,
  TenantApprovalStatus,
} from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const DAY = 86_400_000;

describe('Platform subscription admin (SUB-07) — real guards, real Postgres', () => {
  let e2e: E2eApp;
  let small: SubscriptionPlan;
  let big: SubscriptionPlan;
  let inactivePlan: SubscriptionPlan;
  let superAdmin: { userId: string; token: string };
  const tenantIds: string[] = [];

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const body = (res: request.Response) => res.body.data ?? res.body;
  const admin = {
    get: (path: string) =>
      http().get(`${API}/platform/billing${path}`).set(...authHeader(superAdmin.token)),
    post: (path: string, payload: object = {}) =>
      http()
        .post(`${API}/platform/billing${path}`)
        .set(...authHeader(superAdmin.token))
        .send(payload),
  };
  const state = async (clinic: OwnerFixture) =>
    body(
      await http().get(`${API}/subscriptions/access-state`).set(...authHeader(clinic.token)),
    );
  const REASON = 'Paid by bank transfer, ref 4471';

  async function clinic(label: string): Promise<OwnerFixture> {
    const c = await createOwnerFixture(e2e, `psa-${label}`);
    tenantIds.push(c.tenantId);
    return c;
  }
  const subRow = async (tenantId: string) =>
    (
      await db().query(
        `SELECT * FROM subscriptions WHERE "tenantId" = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [tenantId],
      )
    )[0];
  const auditRows = (tenantId: string, action: string) =>
    db().query(
      `SELECT * FROM audit_logs WHERE "tenantId" = $1 AND action = $2 ORDER BY created_at`,
      [tenantId, action],
    );
  const setSub = (tenantId: string, set: string) =>
    db().query(`UPDATE subscriptions SET ${set} WHERE "tenantId" = $1 AND deleted_at IS NULL`, [tenantId]);

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);

    const plans = db().getRepository(SubscriptionPlan);
    const mk = (name: string, price: string, active = true) =>
      plans.save(
        plans.create({
          name: `${name} ${randomUUID().slice(0, 6)}`,
          price,
          billing_cycle: BillingCycle.MONTHLY,
          is_active: active,
          is_custom: false,
        }),
      );
    small = await mk('PSA Small', '50.00');
    big = await mk('PSA Big', '500.00');
    inactivePlan = await mk('PSA Retired', '10.00', false);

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
        email: `psa-sa-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Super Admin',
        is_active: true,
      }),
    );
    await db()
      .getRepository(UserRole)
      .save({ user: { id: sa.id } as User, role: { id: adminRole.id } as Role });
    superAdmin = {
      userId: sa.id,
      token: await e2e.jwt.signAsync(
        { sub: sa.id, tenantId: null, type: 'access' },
        {
          secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
          expiresIn: '15m',
        },
      ),
    };
  }, 120_000);

  afterAll(async () => {
    for (const id of tenantIds) await cleanupTenant(e2e, id);
    await db().query(`DELETE FROM audit_logs WHERE "userId" = $1`, [superAdmin.userId]);
    await db().query(`DELETE FROM user_roles WHERE "userId" = $1`, [superAdmin.userId]);
    await db().query(`DELETE FROM users WHERE id = $1`, [superAdmin.userId]);
    await db().query(`DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`, [
      [small.id, big.id, inactivePlan.id],
    ]);
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 60_000);

  // ───────────────────────────── authorization ───────────────────────────── //

  describe('authorization & validation', () => {
    it('refuses an unauthenticated caller (401) and a clinic owner (403) on every route', async () => {
      const owner = await clinic('auth');
      const t = owner.tenantId;
      const routes: [string, string][] = [
        ['get', `/tenants/${t}/subscription`],
        ['post', `/tenants/${t}/subscription/assign`],
        ['post', `/tenants/${t}/subscription/change-plan`],
        ['post', `/tenants/${t}/subscription/renew`],
        ['post', `/tenants/${t}/subscription/cancel`],
        ['post', `/tenants/${t}/subscription/suspend`],
        ['post', `/tenants/${t}/subscription/unsuspend`],
        ['post', `/tenants/${t}/trial/extend`],
      ];
      for (const [method, path] of routes) {
        const url = `${API}/platform/billing${path}`;
        const anon = await (http() as any)[method](url).send({});
        expect([method, path, anon.status]).toEqual([method, path, 401]);
        const as = await (http() as any)[method](url)
          .set(...authHeader(owner.token))
          .send({ reason: REASON, planId: small.id, days: 3 });
        expect([method, path, as.status]).toEqual([method, path, 403]);
      }
      expect(await subRow(t)).toBeUndefined(); // the 403s changed nothing
    });

    it('requires a reason (400) and a valid body', async () => {
      const c = await clinic('valid');
      const t = c.tenantId;
      expect((await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id })).status).toBe(400);
      expect(
        (await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, reason: 'no' })).status,
      ).toBe(400);
      expect(
        (await admin.post(`/tenants/${t}/subscription/assign`, { reason: REASON, planId: 'nope' })).status,
      ).toBe(400);
      expect(
        (await admin.post(`/tenants/${t}/trial/extend`, { reason: REASON, days: 0 })).status,
      ).toBe(400);
      expect(
        (await admin.post(`/tenants/${t}/trial/extend`, { reason: REASON, days: 366 })).status,
      ).toBe(400);
      expect(
        (
          await admin.post(`/tenants/${t}/subscription/assign`, {
            reason: REASON,
            planId: small.id,
            periodDays: 99999,
          })
        ).status,
      ).toBe(400);
    });

    it('404 for an unknown clinic', async () => {
      const res = await admin.get(`/tenants/${randomUUID()}/subscription`);
      expect(res.status).toBe(404);
    });
  });

  // ─────────────────────────────── overview ──────────────────────────────── //

  it('the overview of a clinic with nothing says what can be done', async () => {
    const c = await clinic('overview');
    const res = await admin.get(`/tenants/${c.tenantId}/subscription`);
    expect(res.status).toBe(200);
    const o = body(res);
    expect(o.subscription).toBeNull();
    expect(o.tenant.approvalStatus).toBe('APPROVED');
    expect(o.actions).toEqual({
      assign: true,
      changePlan: false,
      renew: false,
      cancel: false,
      suspend: false,
      unsuspend: false,
      extendTrial: true,
    });
    expect(o.accessState.hasAccess).toBe(false);
  });

  // ──────────────────────────────── assign ───────────────────────────────── //

  describe('assign', () => {
    it('gives a subscription-less clinic ACTIVE access at once, with no invoice, and audits it', async () => {
      const c = await clinic('assign');
      expect((await state(c)).hasAccess).toBe(false);

      const res = await admin.post(`/tenants/${c.tenantId}/subscription/assign`, {
        planId: small.id,
        periodDays: 30,
        reason: REASON,
      });
      expect(res.status).toBe(200);
      const o = body(res);
      expect(o.subscription).toMatchObject({
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        autoRenew: false,
        plan: { id: small.id },
      });
      const days = (new Date(o.subscription.endsAt).getTime() - Date.now()) / DAY;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThan(30.1);
      expect(o.actions).toMatchObject({ assign: false, renew: true, suspend: true, changePlan: true });

      // The clinic's own app sees it immediately.
      expect(await state(c)).toMatchObject({ state: 'active', hasAccess: true });

      // A grant is not revenue: no invoice exists for it.
      const row = await subRow(c.tenantId);
      const invoices = await db().query(`SELECT 1 FROM subscription_invoices WHERE subscription_id = $1`, [row.id]);
      expect(invoices).toHaveLength(0);

      const audit = await auditRows(c.tenantId, 'platform_admin.subscription.assign');
      expect(audit).toHaveLength(1);
      expect(audit[0].userId ?? audit[0].user_id).toBe(superAdmin.userId);
      expect(audit[0].new_values).toMatchObject({ planId: small.id, reason: REASON, status: 'ACTIVE' });
    });

    it('defaults the term to one cycle of the plan', async () => {
      const c = await clinic('assign-cycle');
      const o = body(
        await admin.post(`/tenants/${c.tenantId}/subscription/assign`, { planId: small.id, reason: REASON }),
      );
      const days = (new Date(o.subscription.endsAt).getTime() - Date.now()) / DAY;
      expect(days).toBeGreaterThan(27);
      expect(days).toBeLessThan(32);
    });

    it('closes a running free trial (the plan’s limits apply from now) and never moves its start', async () => {
      const c = await clinic('assign-trial');
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
        [c.tenantId],
      );
      const before = (await db().query(`SELECT trial_started_at FROM tenants WHERE id = $1`, [c.tenantId]))[0];
      expect((await state(c)).state).toBe('trial');

      expect(
        (await admin.post(`/tenants/${c.tenantId}/subscription/assign`, { planId: small.id, reason: REASON })).status,
      ).toBe(200);

      const after = (await db().query(`SELECT trial_started_at, trial_ends_at FROM tenants WHERE id = $1`, [c.tenantId]))[0];
      expect(new Date(after.trial_ends_at).getTime()).toBeLessThanOrEqual(Date.now());
      expect(new Date(after.trial_started_at).getTime()).toBe(new Date(before.trial_started_at).getTime());
      expect((await state(c)).state).toBe('active');
    });

    it('409 when the clinic already has a subscription; 422 for a retired plan; 404 for no plan', async () => {
      const c = await clinic('assign-refuse');
      const t = c.tenantId;
      expect((await admin.post(`/tenants/${t}/subscription/assign`, { planId: inactivePlan.id, reason: REASON })).status).toBe(422);
      expect((await admin.post(`/tenants/${t}/subscription/assign`, { planId: randomUUID(), reason: REASON })).status).toBe(404);
      expect((await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, reason: REASON })).status).toBe(200);
      const again = await admin.post(`/tenants/${t}/subscription/assign`, { planId: big.id, reason: REASON });
      expect(again.status).toBe(409);
      expect(await auditRows(t, 'platform_admin.subscription.assign')).toHaveLength(1);
    });

    it('refuses a clinic the platform has not approved (it would also cost it its trial)', async () => {
      const c = await clinic('assign-pending');
      await db().getRepository(Tenant).update({ id: c.tenantId }, {
        approval_status: TenantApprovalStatus.PENDING_APPROVAL,
      });
      const res = await admin.post(`/tenants/${c.tenantId}/subscription/assign`, { planId: small.id, reason: REASON });
      expect(res.status).toBe(409);
      expect(await subRow(c.tenantId)).toBeUndefined();
    });

    it('two concurrent assigns create exactly one subscription', async () => {
      const c = await clinic('assign-race');
      const results = await Promise.all([
        admin.post(`/tenants/${c.tenantId}/subscription/assign`, { planId: small.id, reason: REASON }),
        admin.post(`/tenants/${c.tenantId}/subscription/assign`, { planId: big.id, reason: REASON }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const rows = await db().query(
        `SELECT 1 FROM subscriptions WHERE "tenantId" = $1 AND status <> 'CANCELLED' AND deleted_at IS NULL`,
        [c.tenantId],
      );
      expect(rows).toHaveLength(1);
    });
  });

  // ───────────────────────────── change plan ─────────────────────────────── //

  describe('change plan', () => {
    it('switches the plan at once, keeps the term, voids a stale unpaid invoice, audits both plans', async () => {
      const c = await clinic('change');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, periodDays: 20, reason: REASON });
      const row = await subRow(t);
      const invoice = await e2e.moduleRef
        .get(BillingService, { strict: false })
        .generateInvoice(t, row.id, 50, new Date(row.starts_at), new Date(row.ends_at), 'SAR', InvoiceStatus.OPEN);

      const res = await admin.post(`/tenants/${t}/subscription/change-plan`, { planId: big.id, reason: 'Upgraded on the call' });
      expect(res.status).toBe(200);
      const o = body(res);
      expect(o.subscription.plan.id).toBe(big.id);
      expect(new Date(o.subscription.endsAt).getTime()).toBe(new Date(row.ends_at).getTime());

      const inv = (await db().query(`SELECT status FROM subscription_invoices WHERE id = $1`, [invoice.id]))[0];
      expect(inv.status).toBe(InvoiceStatus.VOID);

      const audit = await auditRows(t, 'platform_admin.subscription.change_plan');
      expect(audit).toHaveLength(1);
      expect(audit[0].old_values).toMatchObject({ planId: small.id });
      expect(audit[0].new_values).toMatchObject({ planId: big.id, reason: 'Upgraded on the call' });
    });

    it('409 for the same plan and for a clinic with no subscription', async () => {
      const c = await clinic('change-refuse');
      const t = c.tenantId;
      expect((await admin.post(`/tenants/${t}/subscription/change-plan`, { planId: big.id, reason: REASON })).status).toBe(409);
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, reason: REASON });
      expect((await admin.post(`/tenants/${t}/subscription/change-plan`, { planId: small.id, reason: REASON })).status).toBe(409);
      expect((await admin.post(`/tenants/${t}/subscription/change-plan`, { planId: inactivePlan.id, reason: REASON })).status).toBe(422);
    });
  });

  // ──────────────────────────────── renew ────────────────────────────────── //

  describe('renew', () => {
    it('adds time to a running subscription at its END', async () => {
      const c = await clinic('renew-running');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, periodDays: 10, reason: REASON });
      const before = await subRow(t);
      const res = await admin.post(`/tenants/${t}/subscription/renew`, { periodDays: 30, reason: REASON });
      expect(res.status).toBe(200);
      const after = await subRow(t);
      expect(new Date(after.ends_at).getTime() - new Date(before.ends_at).getTime()).toBe(30 * DAY);
      expect(new Date(after.starts_at).getTime()).toBe(new Date(before.starts_at).getTime());
    });

    it('brings a lapsed (grace expired) clinic back with a fresh term — the D2 lock is lifted', async () => {
      const c = await clinic('renew-lapsed');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, autoRenew: true, reason: REASON });
      await setSub(t, `ends_at = now() - interval '40 days', starts_at = now() - interval '70 days'`);
      expect(await state(c)).toMatchObject({ state: 'lapsed', hasAccess: false });

      const res = await admin.post(`/tenants/${t}/subscription/renew`, { reason: REASON });
      expect(res.status).toBe(200);
      const after = await subRow(t);
      expect(after.status).toBe('ACTIVE');
      expect(after.grace_started_at).toBeNull();
      expect(after.grace_expired_at).toBeNull();
      expect(new Date(after.ends_at).getTime()).toBeGreaterThan(Date.now() + 25 * DAY);
      expect(await state(c)).toMatchObject({ state: 'active', hasAccess: true });
      expect(await auditRows(t, 'platform_admin.subscription.renew')).toHaveLength(1);
    });

    it('activates a payment-pending subscription whose money arrived elsewhere, and voids its invoice', async () => {
      const c = await clinic('renew-pending');
      const t = c.tenantId;
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
        [t],
      );
      const subs = db().getRepository(Subscription);
      const created = await subs.save(
        subs.create({
          tenant: { id: t },
          plan: { id: big.id },
          status: SubscriptionStatus.PENDING_PAYMENT,
          starts_at: new Date(),
          ends_at: new Date(Date.now() + 30 * DAY),
          auto_renew: true,
        }),
      );
      const invoice = await e2e.moduleRef
        .get(BillingService, { strict: false })
        .generateInvoice(t, created.id, 500, new Date(), new Date(Date.now() + 30 * DAY), 'SAR', InvoiceStatus.OPEN);

      expect((await admin.post(`/tenants/${t}/subscription/renew`, { reason: REASON })).status).toBe(200);
      expect((await subRow(t)).status).toBe('ACTIVE');
      expect((await db().query(`SELECT status FROM subscription_invoices WHERE id = $1`, [invoice.id]))[0].status).toBe('VOID');
      // A subscription closes the running trial, as a purchase would.
      expect((await state(c)).state).toBe('active');
    });
  });

  // ─────────────────────────── suspend / unsuspend ───────────────────────── //

  describe('suspend / unsuspend', () => {
    it('suspending locks the clinic at once; lifting it restores access; both are audited', async () => {
      const c = await clinic('suspend');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, reason: REASON });
      expect((await state(c)).hasAccess).toBe(true);

      const s = await admin.post(`/tenants/${t}/subscription/suspend`, { reason: 'Chargeback under review' });
      expect(s.status).toBe(200);
      expect(body(s).subscription.status).toBe('SUSPENDED');
      expect(body(s).actions).toMatchObject({ suspend: false, unsuspend: true, changePlan: false, renew: false });
      expect((await state(c)).hasAccess).toBe(false);

      // While suspended: nothing else but lifting (or cancelling) it.
      expect((await admin.post(`/tenants/${t}/subscription/renew`, { reason: REASON })).status).toBe(409);
      expect((await admin.post(`/tenants/${t}/subscription/change-plan`, { planId: big.id, reason: REASON })).status).toBe(409);
      expect((await admin.post(`/tenants/${t}/subscription/suspend`, { reason: REASON })).status).toBe(409);

      const u = await admin.post(`/tenants/${t}/subscription/unsuspend`, { reason: 'Cleared' });
      expect(u.status).toBe(200);
      expect(body(u).subscription.status).toBe('ACTIVE');
      expect(await state(c)).toMatchObject({ state: 'active', hasAccess: true });

      expect(await auditRows(t, 'platform_admin.subscription.suspend')).toHaveLength(1);
      expect(await auditRows(t, 'platform_admin.subscription.unsuspend')).toHaveLength(1);
      expect((await admin.post(`/tenants/${t}/subscription/unsuspend`, { reason: REASON })).status).toBe(409);
    });

    it('a suspension does not add time: a term that ran out meanwhile reads as over after the lift', async () => {
      const c = await clinic('suspend-expired');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, autoRenew: true, reason: REASON });
      await admin.post(`/tenants/${t}/subscription/suspend`, { reason: REASON });
      await setSub(t, `ends_at = now() - interval '40 days'`);
      await admin.post(`/tenants/${t}/subscription/unsuspend`, { reason: REASON });
      expect(await state(c)).toMatchObject({ state: 'lapsed', hasAccess: false });
    });
  });

  // ──────────────────────────────── cancel ───────────────────────────────── //

  describe('cancel', () => {
    it('cancels now: the clinic is locked, its unpaid invoice voided, and the clinic can be assigned again', async () => {
      const c = await clinic('cancel');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, autoRenew: true, reason: REASON });
      const row = await subRow(t);
      const invoice = await e2e.moduleRef
        .get(BillingService, { strict: false })
        .generateInvoice(t, row.id, 50, new Date(row.starts_at), new Date(row.ends_at), 'SAR', InvoiceStatus.OPEN);

      const res = await admin.post(`/tenants/${t}/subscription/cancel`, { reason: REASON });
      expect(res.status).toBe(200);
      expect(body(res).subscription.status).toBe('CANCELLED');
      expect(body(res).actions.assign).toBe(true);
      expect((await state(c)).hasAccess).toBe(false);
      expect((await db().query(`SELECT status FROM subscription_invoices WHERE id = $1`, [invoice.id]))[0].status).toBe('VOID');
      const audit = await auditRows(t, 'platform_admin.subscription.cancel');
      expect(audit).toHaveLength(1);
      expect(audit[0].new_values).toMatchObject({ cancelAtPeriodEnd: false, reason: REASON });

      expect((await admin.post(`/tenants/${t}/subscription/cancel`, { reason: REASON })).status).toBe(409);
      expect((await admin.post(`/tenants/${t}/subscription/assign`, { planId: big.id, reason: REASON })).status).toBe(200);
    });

    it('at period end keeps access until the term runs out', async () => {
      const c = await clinic('cancel-end');
      const t = c.tenantId;
      await admin.post(`/tenants/${t}/subscription/assign`, { planId: small.id, autoRenew: true, reason: REASON });
      const res = await admin.post(`/tenants/${t}/subscription/cancel`, { cancelAtPeriodEnd: true, reason: REASON });
      expect(res.status).toBe(200);
      expect(body(res).subscription).toMatchObject({ status: 'ACTIVE', autoRenew: false });
      expect((await state(c)).hasAccess).toBe(true);
    });
  });

  // ────────────────────────────── extend trial ───────────────────────────── //

  describe('extend trial', () => {
    const insertMessage = (tenantId: string, stage: string, status: string, endsAt: string) =>
      db().query(
        `INSERT INTO trial_engagement_messages (tenant_id, stage, sequence, due_at, trial_ends_at, status)
         VALUES ($1, $2, 0, now(), $3::timestamptz, $4)`,
        [tenantId, stage, endsAt, status],
      );
    const messages = (tenantId: string) =>
      db().query(
        `SELECT stage, status FROM trial_engagement_messages WHERE tenant_id = $1 AND subscription_id IS NULL ORDER BY stage`,
        [tenantId],
      );

    it('reopens an ended trial from now: the clinic is back in, the start never moves', async () => {
      const c = await clinic('trial-ended');
      const t = c.tenantId;
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '20 days', trial_ends_at = now() - interval '6 days' WHERE id = $1`,
        [t],
      );
      const before = (await db().query(`SELECT trial_started_at FROM tenants WHERE id = $1`, [t]))[0];
      expect(await state(c)).toMatchObject({ state: 'trial_ended', hasAccess: false });

      const res = await admin.post(`/tenants/${t}/trial/extend`, { days: 7, reason: 'Onboarding was delayed' });
      expect(res.status).toBe(200);
      const after = (await db().query(`SELECT trial_started_at, trial_ends_at FROM tenants WHERE id = $1`, [t]))[0];
      expect(new Date(after.trial_started_at).getTime()).toBe(new Date(before.trial_started_at).getTime());
      const left = (new Date(after.trial_ends_at).getTime() - Date.now()) / DAY;
      expect(left).toBeGreaterThan(6.9);
      expect(left).toBeLessThan(7.1);
      expect(await state(c)).toMatchObject({ state: 'trial', hasAccess: true });
      expect(body(res).trial.running).toBe(true);

      const audit = await auditRows(t, 'platform_admin.trial.extend');
      expect(audit).toHaveLength(1);
      expect(audit[0].new_values).toMatchObject({ days: 7, grantedNewWindow: false, reason: 'Onboarding was delayed' });
    });

    it('adds to a RUNNING trial at its end', async () => {
      const c = await clinic('trial-running');
      const t = c.tenantId;
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
        [t],
      );
      const before = (await db().query(`SELECT trial_ends_at FROM tenants WHERE id = $1`, [t]))[0];
      await admin.post(`/tenants/${t}/trial/extend`, { days: 5, reason: REASON });
      const after = (await db().query(`SELECT trial_ends_at FROM tenants WHERE id = $1`, [t]))[0];
      expect(new Date(after.trial_ends_at).getTime() - new Date(before.trial_ends_at).getTime()).toBe(5 * DAY);
    });

    it('gives an approved clinic that never had a window one starting now', async () => {
      const c = await clinic('trial-none');
      const t = c.tenantId;
      expect((await db().query(`SELECT trial_started_at FROM tenants WHERE id = $1`, [t]))[0].trial_started_at).toBeNull();
      const res = await admin.post(`/tenants/${t}/trial/extend`, { days: 14, reason: REASON });
      expect(res.status).toBe(200);
      expect(await state(c)).toMatchObject({ state: 'trial', hasAccess: true });
      expect((await auditRows(t, 'platform_admin.trial.extend'))[0].new_values).toMatchObject({ grantedNewWindow: true });
    });

    it('two concurrent extensions add up — neither overwrites the other', async () => {
      const c = await clinic('trial-race');
      const t = c.tenantId;
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
        [t],
      );
      const before = (await db().query(`SELECT trial_ends_at FROM tenants WHERE id = $1`, [t]))[0];
      const results = await Promise.all([
        admin.post(`/tenants/${t}/trial/extend`, { days: 5, reason: REASON }),
        admin.post(`/tenants/${t}/trial/extend`, { days: 5, reason: REASON }),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      const after = (await db().query(`SELECT trial_ends_at FROM tenants WHERE id = $1`, [t]))[0];
      expect(new Date(after.trial_ends_at).getTime() - new Date(before.trial_ends_at).getTime()).toBe(10 * DAY);
    });

    it('re-points the undelivered messages at the new end, and keeps the ones already sent', async () => {
      const c = await clinic('trial-msgs');
      const t = c.tenantId;
      await db().query(
        `UPDATE tenants SET trial_started_at = now() - interval '14 days', trial_ends_at = now() - interval '1 hour' WHERE id = $1`,
        [t],
      );
      const old = new Date(Date.now() - 3600_000).toISOString();
      await insertMessage(t, 'WELCOME', 'SENT', old);
      await insertMessage(t, 'DAY_7', 'SENT', old);
      await insertMessage(t, 'DAY_13', 'PENDING', old); // claimed, not yet picked up
      await insertMessage(t, 'ENDED', 'CANCELLED', old); // an unsent notice for the OLD end

      await admin.post(`/tenants/${t}/trial/extend`, { days: 7, reason: REASON });

      const left = await messages(t);
      // What the clinic already received stays (and is never re-sent); the unsent are claimable again.
      expect(left).toEqual([
        { stage: 'DAY_7', status: 'SENT' },
        { stage: 'WELCOME', status: 'SENT' },
      ]);
      expect((await auditRows(t, 'platform_admin.trial.extend'))[0].new_values).toMatchObject({ releasedMessages: 2 });
    });

    it('409 for a clinic that has a subscription (the trial would outrank its plan) and for an unapproved one', async () => {
      const withSub = await clinic('trial-sub');
      await admin.post(`/tenants/${withSub.tenantId}/subscription/assign`, { planId: small.id, reason: REASON });
      expect((await admin.post(`/tenants/${withSub.tenantId}/trial/extend`, { days: 7, reason: REASON })).status).toBe(409);

      const pending = await clinic('trial-pending');
      await db().getRepository(Tenant).update({ id: pending.tenantId }, {
        approval_status: TenantApprovalStatus.PENDING_APPROVAL,
      });
      expect((await admin.post(`/tenants/${pending.tenantId}/trial/extend`, { days: 7, reason: REASON })).status).toBe(409);
      expect((await db().query(`SELECT trial_started_at FROM tenants WHERE id = $1`, [pending.tenantId]))[0].trial_started_at).toBeNull();
    });
  });

  // ───────────────────────────────── isolation ───────────────────────────── //

  it('acting on one clinic never touches another', async () => {
    const a = await clinic('iso-a');
    const b = await clinic('iso-b');
    await admin.post(`/tenants/${a.tenantId}/subscription/assign`, { planId: small.id, reason: REASON });
    await admin.post(`/tenants/${a.tenantId}/subscription/suspend`, { reason: REASON });
    await admin.post(`/tenants/${b.tenantId}/trial/extend`, { days: 3, reason: REASON });
    expect(await subRow(b.tenantId)).toBeUndefined();
    expect((await state(a)).hasAccess).toBe(false);
    expect((await state(b)).state).toBe('trial');
  });

  // ─────────────────────────── the activation gate ───────────────────────── //

  it('holds assign and unsuspend to the plan fit, until a limit override covers the excess', async () => {
    const c = await clinic('fit');
    const plans = db().getRepository(SubscriptionPlan);
    const tiny = await plans.save(
      plans.create({
        name: `PSA Tiny ${randomUUID().slice(0, 6)}`,
        price: '20.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_branches: 1,
      }),
    );
    for (const name of ['One', 'Two']) {
      await db().query(`INSERT INTO branches (name, "tenantId") VALUES ($1, $2)`, [name, c.tenantId]);
    }
    const assign = () =>
      admin.post(`/tenants/${c.tenantId}/subscription/assign`, { planId: tiny.id, reason: REASON });

    const refused = await assign();
    expect(refused.status).toBe(422);
    expect(refused.body.context.exceeded).toEqual([{ limit: 'max_branches', current: 2, max: 1 }]);
    expect(await subRow(c.tenantId)).toBeUndefined();

    await db().query(
      `INSERT INTO tenant_usage_limit_overrides ("tenantId", metric, override_limit, is_active)
       VALUES ($1, 'branches', 2, true)`,
      [c.tenantId],
    );
    expect((await assign()).status).toBeLessThan(300);

    // Lifting a suspension puts the plan back in force, so it is checked again.
    expect((await admin.post(`/tenants/${c.tenantId}/subscription/suspend`, { reason: REASON })).status).toBeLessThan(300);
    await db().query(`DELETE FROM tenant_usage_limit_overrides WHERE "tenantId" = $1`, [c.tenantId]);
    expect((await admin.post(`/tenants/${c.tenantId}/subscription/unsuspend`, { reason: REASON })).status).toBe(422);
    expect((await subRow(c.tenantId)).status).toBe(SubscriptionStatus.SUSPENDED);

    await plans.update({ id: tiny.id }, { is_active: false });
  });

});
