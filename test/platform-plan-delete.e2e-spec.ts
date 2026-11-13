/**
 * Permanently deleting a subscription plan (`DELETE /platform/billing/plans/:id`),
 * over real HTTP, real guards, real Postgres + Redis.
 *
 * Proves what the unit tests (mocked repositories) cannot:
 *   - the route is super-admin only (clinic owner 403, anonymous 401);
 *   - the MFA step-up is enforced by the real guard: no code → 403 with the
 *     `mfaStepUp` hint, a wrong code → 401, and in both cases the plan is untouched;
 *   - the decision table against the REAL schema and foreign keys:
 *       live subscription / scheduled change / any invoice → 409, nothing changes
 *       only cancelled history                              → archived (row kept)
 *       nothing references it                               → row physically gone
 *   - financial and historical rows survive every outcome;
 *   - who + why land in `audit_logs` (success and refusal);
 *   - an archived plan disappears from the admin list and can no longer be edited;
 *   - `feature_plans` cleanup never widens a feature that was restricted to the plan alone;
 *   - two concurrent deletes of one plan produce exactly one winner.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

// The guard is OFF unless this is set; it must be in the environment before the app boots.
process.env.MFA_STEP_UP_ENABLED = 'true';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { MfaService } from '../src/modules/auth/mfa/mfa.service';
import { currentStep, totpAt } from '../src/modules/auth/mfa/totp';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { BillingCycle } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const REASON = 'Retired product line, replaced by Pro';

describe('Delete subscription plan — real guards, MFA step-up, real Postgres', () => {
  let e2e: E2eApp;
  let superAdmin: { userId: string; token: string };
  let totpSecret: string;
  const tenantIds: string[] = [];
  const planIds: string[] = [];
  const featureKeys: string[] = [];

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const body = (res: request.Response) => res.body.data ?? res.body;

  /** A fresh, valid TOTP. `last_used_step` is rewound first so back-to-back calls are not "replays". */
  const mfaCode = async () => {
    await db().query(
      `UPDATE user_mfa SET last_used_step = NULL, failed_attempts = 0, locked_until = NULL WHERE user_id = $1`,
      [superAdmin.userId],
    );
    return totpAt(totpSecret, currentStep());
  };

  const del = async (
    id: string,
    payload: Record<string, unknown> | undefined,
    opts: { token?: string | null; code?: string | null } = {},
  ) => {
    const token = opts.token === undefined ? superAdmin.token : opts.token;
    const code = opts.code === undefined ? await mfaCode() : opts.code;
    let req = http().delete(`${API}/platform/billing/plans/${id}`);
    if (token) req = req.set(...authHeader(token));
    if (code) req = req.set('x-mfa-code', code);
    return req.send(payload);
  };
  const adminList = async () =>
    body(
      await http()
        .get(`${API}/platform/billing/plans`)
        .set(...authHeader(superAdmin.token)),
    ) as Array<{ id: string }>;

  const plan = async (
    name: string,
    price = '75.00',
  ): Promise<SubscriptionPlan> => {
    const repo = db().getRepository(SubscriptionPlan);
    const p = await repo.save(
      repo.create({
        name: `${name} ${randomUUID().slice(0, 6)}`,
        price,
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
      }),
    );
    planIds.push(p.id);
    return p;
  };
  const planRow = async (id: string) =>
    (
      await db().query(`SELECT * FROM subscription_plans WHERE id = $1`, [id])
    )[0];
  const clinic = async (label: string): Promise<OwnerFixture> => {
    const c = await createOwnerFixture(e2e, `pdel-${label}`);
    tenantIds.push(c.tenantId);
    return c;
  };
  const subscribe = async (
    tenantId: string,
    planId: string,
    status: 'ACTIVE' | 'CANCELLED',
    pendingPlanId: string | null = null,
  ): Promise<string> => {
    const [row] = await db().query(
      `INSERT INTO subscriptions ("tenantId", "planId", pending_plan_id, status, starts_at, ends_at, auto_renew)
       VALUES ($1, $2, $3, $4, now() - interval '30 days', now() + interval '30 days', false)
       RETURNING id`,
      [tenantId, planId, pendingPlanId, status],
    );
    return row.id;
  };
  const invoice = async (
    tenantId: string,
    subscriptionId: string,
    targetPlanId: string | null,
  ) => {
    const [row] = await db().query(
      `INSERT INTO subscription_invoices
         (tenant_id, subscription_id, amount, status, issued_at, paid_at, period_start, period_end, currency, target_plan_id, kind)
       VALUES ($1, $2, '75.00', 'PAID', now() - interval '20 days', now() - interval '20 days',
               now() - interval '30 days', now(), 'SAR', $3, 'RENEWAL')
       RETURNING id`,
      [tenantId, subscriptionId, targetPlanId],
    );
    return row.id as string;
  };
  const audit = (entityId: string, action: string) =>
    db().query(
      `SELECT * FROM audit_logs WHERE entity_id = $1 AND action = $2 ORDER BY created_at`,
      [entityId, action],
    );

  beforeAll(async () => {
    e2e = await createE2eApp();

    const users = db().getRepository(User);
    const adminRole = await db()
      .getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: ROLE.SUPER_ADMIN })
      .andWhere('r."tenantId" IS NULL')
      .getOneOrFail();
    const saEmail = `pdel-sa-${randomUUID().slice(0, 8)}@example.test`;
    const sa = await users.save(
      users.create({
        tenant: undefined,
        email: saEmail,
        full_name: 'E2E Plan Delete Admin',
        is_active: true,
      }),
    );
    await db()
      .getRepository(UserRole)
      .save({
        user: { id: sa.id } as User,
        role: { id: adminRole.id } as Role,
      });

    // Enrol the super admin's second factor through the real service, so the REAL guard has one to check.
    const mfa = e2e.moduleRef.get(MfaService, { strict: false });
    const setup = await mfa.startSetup(sa.id, saEmail);
    totpSecret = setup.secret;
    await mfa.confirmSetup(sa.id, totpAt(totpSecret, currentStep()));

    // Enrolment revokes earlier sessions, so the token is minted AFTER it.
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
    await db().query(
      `DELETE FROM subscription_invoices WHERE tenant_id = ANY($1::text[])`,
      [tenantIds],
    );
    for (const id of tenantIds) await cleanupTenant(e2e, id);
    await db().query(
      `DELETE FROM feature_plans WHERE feature_key = ANY($1::text[])`,
      [featureKeys],
    );
    await db().query(`DELETE FROM audit_logs WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM user_mfa_recovery_codes WHERE user_id = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM user_mfa WHERE user_id = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM user_roles WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM users WHERE id = $1`, [superAdmin.userId]);
    await db().query(
      `DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`,
      [planIds],
    );
    await e2e.app.close();
  }, 60_000);

  // ───────────────────────── authorization + MFA ───────────────────────── //

  describe('who may call it', () => {
    it('refuses an anonymous caller (401) and a clinic owner (403); the plan survives both', async () => {
      const p = await plan('Authz');
      const owner = await clinic('authz');

      const anon = await del(
        p.id,
        { reason: REASON, confirmName: p.name },
        { token: null },
      );
      expect(anon.status).toBe(401);
      const asOwner = await del(
        p.id,
        { reason: REASON, confirmName: p.name },
        { token: owner.token },
      );
      expect(asOwner.status).toBe(403);

      expect(await planRow(p.id)).toBeDefined();
    });
  });

  describe('MFA step-up (real guard, real enrolled factor)', () => {
    it('refuses without a code (403 + mfaStepUp hint) and changes nothing', async () => {
      const p = await plan('Mfa none');
      const res = await del(
        p.id,
        { reason: REASON, confirmName: p.name },
        { code: null },
      );

      expect(res.status).toBe(403);
      expect(res.body.context).toMatchObject({ mfaStepUp: true });
      expect(await planRow(p.id)).toBeDefined();
      expect(await audit(p.id, 'platform_admin.plan.delete')).toHaveLength(0);
    });

    it('refuses a wrong code (401) and changes nothing', async () => {
      const p = await plan('Mfa wrong');
      const wrong = totpAt(totpSecret, currentStep() + 50); // far outside the ±1 window
      const res = await del(
        p.id,
        { reason: REASON, confirmName: p.name },
        { code: wrong },
      );

      expect(res.status).toBe(401);
      expect(await planRow(p.id)).toBeDefined();
    });

    it('a recovery-code-shaped garbage value is refused too', async () => {
      const p = await plan('Mfa garbage');
      const res = await del(
        p.id,
        { reason: REASON, confirmName: p.name },
        { code: 'not-a-code' },
      );
      expect([401, 403]).toContain(res.status);
      expect(await planRow(p.id)).toBeDefined();
    });

    it('a correct code lets the delete through', async () => {
      const p = await plan('Mfa ok');
      const res = await del(p.id, { reason: REASON, confirmName: p.name });
      expect(res.status).toBe(200);
      expect(await planRow(p.id)).toBeUndefined();
    });
  });

  // ──────────────────────────────── validation ─────────────────────────── //

  describe('request validation', () => {
    it('400 without a reason, with a too-short reason, or without the confirmation name', async () => {
      const p = await plan('Valid');
      expect((await del(p.id, { confirmName: p.name })).status).toBe(400);
      expect(
        (await del(p.id, { reason: 'no', confirmName: p.name })).status,
      ).toBe(400);
      expect((await del(p.id, { reason: REASON })).status).toBe(400);
      expect(
        (await del(p.id, { reason: 'x'.repeat(501), confirmName: p.name }))
          .status,
      ).toBe(400);
      expect(await planRow(p.id)).toBeDefined();
    });

    it('422 when the typed name does not match, and the plan survives', async () => {
      const p = await plan('Mismatch');
      const res = await del(p.id, {
        reason: REASON,
        confirmName: `${p.name}x`,
      });
      expect(res.status).toBe(422);
      expect(await planRow(p.id)).toBeDefined();
    });

    it('400 for a malformed id, 404 for an unknown plan', async () => {
      expect(
        (await del('not-a-uuid', { reason: REASON, confirmName: 'x' })).status,
      ).toBe(400);
      expect(
        (await del(randomUUID(), { reason: REASON, confirmName: 'x' })).status,
      ).toBe(404);
    });
  });

  // ───────────────────────────── the decision table ────────────────────── //

  describe('a plan nothing references → physically deleted', () => {
    it('removes the row, drops it from the admin list, and audits who and why', async () => {
      const p = await plan('Unused');
      expect((await adminList()).some((x) => x.id === p.id)).toBe(true);

      const res = await del(p.id, {
        reason: `  ${REASON}  `,
        confirmName: p.name,
      });

      expect(res.status).toBe(200);
      expect(body(res)).toEqual({ id: p.id, name: p.name, mode: 'deleted' });
      expect(await planRow(p.id)).toBeUndefined();
      expect((await adminList()).some((x) => x.id === p.id)).toBe(false);

      const [row] = await audit(p.id, 'platform_admin.plan.delete');
      expect(row).toBeDefined();
      expect(row.userId).toBe(superAdmin.userId);
      expect(row.entity_type).toBe('subscription_plan');
      expect(row.old_values).toMatchObject({ name: p.name, price: '75.00' });
      expect(row.new_values).toMatchObject({
        result: 'deleted',
        reason: REASON,
      });
    });

    it('is not repeatable: a second delete is a clean 404', async () => {
      const p = await plan('Twice');
      expect(
        (await del(p.id, { reason: REASON, confirmName: p.name })).status,
      ).toBe(200);
      expect(
        (await del(p.id, { reason: REASON, confirmName: p.name })).status,
      ).toBe(404);
    });

    it('two concurrent deletes of one plan: exactly one wins', async () => {
      const p = await plan('Race');
      const a = await mfaCode();
      const results = await Promise.all([
        http()
          .delete(`${API}/platform/billing/plans/${p.id}`)
          .set(...authHeader(superAdmin.token))
          .set('x-mfa-code', a)
          .send({ reason: REASON, confirmName: p.name }),
        http()
          .delete(`${API}/platform/billing/plans/${p.id}`)
          .set(...authHeader(superAdmin.token))
          .set('x-mfa-code', a)
          .send({ reason: REASON, confirmName: p.name }),
      ]);
      const statuses = results.map((r) => r.status).sort();
      // One request deletes it. The other is refused as a replay of the same one-time code (401) or finds
      // the plan already gone (404) — never a second success, never a 5xx.
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.every((s) => [200, 401, 404].includes(s))).toBe(true);
      expect(await planRow(p.id)).toBeUndefined();
    });

    it('keeps a feature restricted to ONLY this plan restricted; drops this plan from a feature that lists others', async () => {
      const gone = await plan('Feature gone');
      const stays = await plan('Feature stays');
      const onlyKey = `e2e_only_${randomUUID().slice(0, 6)}`;
      const sharedKey = `e2e_shared_${randomUUID().slice(0, 6)}`;
      featureKeys.push(onlyKey, sharedKey);
      await db().query(
        `INSERT INTO feature_plans (feature_key, plan_id) VALUES ($1,$2), ($3,$2), ($3,$4)`,
        [onlyKey, gone.id, sharedKey, stays.id],
      );

      expect(
        (await del(gone.id, { reason: REASON, confirmName: gone.name })).status,
      ).toBe(200);

      const rows = await db().query(
        `SELECT feature_key, plan_id FROM feature_plans WHERE feature_key = ANY($1::text[]) ORDER BY feature_key`,
        [[onlyKey, sharedKey]],
      );
      // `onlyKey` still has a row: dropping it would turn "restricted" into "available on every plan".
      expect(
        rows.filter((r: { feature_key: string }) => r.feature_key === onlyKey),
      ).toHaveLength(1);
      // `sharedKey` kept the other plan and lost the deleted one.
      expect(
        rows.filter(
          (r: { feature_key: string }) => r.feature_key === sharedKey,
        ),
      ).toEqual([{ feature_key: sharedKey, plan_id: stays.id }]);
    });
  });

  describe('a plan with only history → archived, nothing historical is lost', () => {
    it('keeps the row and the cancelled subscription, hides the plan, and audits it', async () => {
      const p = await plan('History');
      const c = await clinic('history');
      const subId = await subscribe(c.tenantId, p.id, 'CANCELLED');

      const res = await del(p.id, { reason: REASON, confirmName: p.name });

      expect(res.status).toBe(200);
      expect(body(res)).toEqual({ id: p.id, name: p.name, mode: 'archived' });

      const row = await planRow(p.id);
      expect(row).toBeDefined(); // still there for the FK + every historical report
      expect(row.deleted_at).not.toBeNull();
      expect(row.is_active).toBe(false);
      const sub = (
        await db().query(
          `SELECT "planId", status FROM subscriptions WHERE id = $1`,
          [subId],
        )
      )[0];
      expect(sub).toEqual({ planId: p.id, status: 'CANCELLED' });

      // Gone from the admin surface …
      expect((await adminList()).some((x) => x.id === p.id)).toBe(false);
      const get = await http()
        .get(`${API}/platform/billing/plans/${p.id}`)
        .set(...authHeader(superAdmin.token));
      expect(get.status).toBe(404);
      // … and can no longer be reactivated or edited.
      const act = await http()
        .post(`${API}/platform/billing/plans/${p.id}/activate`)
        .set(...authHeader(superAdmin.token))
        .set('x-mfa-code', await mfaCode());
      expect(act.status).toBe(404);
      const patch = await http()
        .patch(`${API}/platform/billing/plans/${p.id}`)
        .set(...authHeader(superAdmin.token))
        .set('x-mfa-code', await mfaCode())
        .send({ name: 'Revived' });
      expect(patch.status).toBe(404);
      // A second delete of an already-archived plan is a 404, not a second audit row.
      expect(
        (await del(p.id, { reason: REASON, confirmName: p.name })).status,
      ).toBe(404);

      const [a] = await audit(p.id, 'platform_admin.plan.archive');
      expect(a.userId).toBe(superAdmin.userId);
      expect(a.new_values).toMatchObject({
        result: 'archived',
        reason: REASON,
        subscriptionHistory: 1,
      });
      expect(await audit(p.id, 'platform_admin.plan.delete')).toHaveLength(0);
    });

    it('a soft-deleted subscription (deleted_at set) also forces archive, not a hard delete', async () => {
      const p = await plan('SoftSub');
      const c = await clinic('softsub');
      const subId = await subscribe(c.tenantId, p.id, 'CANCELLED');
      await db().query(
        `UPDATE subscriptions SET deleted_at = now() WHERE id = $1`,
        [subId],
      );

      const res = await del(p.id, { reason: REASON, confirmName: p.name });

      expect(body(res).mode).toBe('archived');
      expect(await planRow(p.id)).toBeDefined();
      expect(
        (await db().query(`SELECT 1 FROM subscriptions WHERE id = $1`, [subId]))
          .length,
      ).toBe(1);
    });
  });

  describe('a plan still in use → refused (409), nothing changes', () => {
    it('refuses while an ACTIVE subscription uses it and says how many', async () => {
      const p = await plan('Active');
      const c = await clinic('active');
      const subId = await subscribe(c.tenantId, p.id, 'ACTIVE');

      const res = await del(p.id, { reason: REASON, confirmName: p.name });

      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/1 active subscription/);
      expect(res.body.context).toMatchObject({
        reason: 'PLAN_IN_USE',
        reasons: ['ACTIVE_SUBSCRIPTIONS'],
        activeSubscriptions: 1,
      });
      expect(await planRow(p.id)).toMatchObject({
        is_active: true,
        deleted_at: null,
      });
      expect(
        (
          await db().query(`SELECT status FROM subscriptions WHERE id = $1`, [
            subId,
          ])
        )[0].status,
      ).toBe('ACTIVE');

      const [rej] = await audit(p.id, 'platform_admin.plan.delete_rejected');
      expect(rej.userId).toBe(superAdmin.userId);
      expect(rej.new_values).toMatchObject({
        result: 'rejected',
        reason: REASON,
      });
      expect(await audit(p.id, 'platform_admin.plan.delete')).toHaveLength(0);
    });

    it('refuses when the plan is only the SCHEDULED next plan of a live subscription', async () => {
      const current = await plan('Current');
      const next = await plan('Scheduled next');
      const c = await clinic('scheduled');
      await subscribe(c.tenantId, current.id, 'ACTIVE', next.id);

      const res = await del(next.id, {
        reason: REASON,
        confirmName: next.name,
      });

      expect(res.status).toBe(409);
      expect(res.body.context.reasons).toContain('ACTIVE_SUBSCRIPTIONS');
      expect(await planRow(next.id)).toBeDefined();
    });

    it('refuses on FINANCIAL RECORDS alone: every subscription cancelled, an invoice remains', async () => {
      const p = await plan('Invoiced');
      const c = await clinic('invoiced');
      const subId = await subscribe(c.tenantId, p.id, 'CANCELLED');
      const invId = await invoice(c.tenantId, subId, p.id);

      const res = await del(p.id, { reason: REASON, confirmName: p.name });

      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/1 subscription invoice/);
      expect(res.body.context).toMatchObject({
        reasons: ['FINANCIAL_RECORDS'],
        activeSubscriptions: 0,
        invoices: 1,
      });
      expect(await planRow(p.id)).toMatchObject({ deleted_at: null });
      expect(
        (
          await db().query(
            `SELECT 1 FROM subscription_invoices WHERE id = $1`,
            [invId],
          )
        ).length,
      ).toBe(1);
    });

    it('refuses on an invoice whose target_plan_id is the plan, even from a subscription on another plan', async () => {
      const other = await plan('Other');
      const target = await plan('Billed target');
      const c = await clinic('target');
      const subId = await subscribe(c.tenantId, other.id, 'CANCELLED');
      await invoice(c.tenantId, subId, target.id);

      const res = await del(target.id, {
        reason: REASON,
        confirmName: target.name,
      });

      expect(res.status).toBe(409);
      expect(res.body.context.reasons).toEqual(['FINANCIAL_RECORDS']);
      expect(await planRow(target.id)).toBeDefined();
    });

    it('reports both reasons when both apply', async () => {
      const p = await plan('Both');
      const c = await clinic('both');
      const subId = await subscribe(c.tenantId, p.id, 'ACTIVE');
      await invoice(c.tenantId, subId, p.id);

      const res = await del(p.id, { reason: REASON, confirmName: p.name });

      expect(res.status).toBe(409);
      expect(res.body.context.reasons).toEqual([
        'ACTIVE_SUBSCRIPTIONS',
        'FINANCIAL_RECORDS',
      ]);
    });

    it('once the subscription is cancelled AND its invoices are gone from the picture, history alone archives it', async () => {
      // Sanity of the table's order: a cancelled subscription without invoices is archivable.
      const p = await plan('Archivable');
      const c = await clinic('archivable');
      await subscribe(c.tenantId, p.id, 'CANCELLED');
      expect(
        body(await del(p.id, { reason: REASON, confirmName: p.name })).mode,
      ).toBe('archived');
    });
  });
});
