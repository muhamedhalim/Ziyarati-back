/**
 * Subscription audit 2026-11-11, Phase 8 gate (SUB-01) — the one-time FREE → PAID
 * activation, over real HTTP, real Postgres + Redis.
 *
 * Proves what a unit test cannot:
 *   - the readiness report and the activation are super-admin only, and a bare
 *     `PUT /platform/billing/mode paid` is refused until the activation has run
 *     (it is the shortcut that would lock every existing clinic at once);
 *   - the activation gives every approved clinic that would be locked a fresh
 *     14-day window (windowless, spent, or still running), leaves clinics with paid
 *     access, a free-access grant, or no approval alone, never shortens a longer
 *     window, and clears the stale message rows that would swallow the new welcome;
 *   - it switches the mode, turns trial messaging on, stamps itself and audits — in
 *     one go: a stale picture, a missing plan or a second run changes NOTHING;
 *   - after it, no approved clinic is refused, and each new
 *     window's welcome (the ledger is cleared so it is not swallowed);
 *   - three simultaneous activations produce exactly one;
 *   - rolling back to free and forward again is allowed, and re-stamps nothing.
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
import {
  createSubscribedOwnerFixture,
  resetBillingMode,
  cleanupSubscriptionFixture,
} from './utils/subscription-e2e-fixtures';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { PAID_ACTIVATED_SETTING_KEY } from '../src/modules/subscription-billing/paid-activation.service';
import { FeatureKey } from '../src/modules/subscription-billing/feature-registry';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { BillingCycle, TenantApprovalStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const DAY = 86_400_000;
const CONFIRM = 'ACTIVATE PAID';
const REASON = 'Planned production switch to paid billing';

describe('Paid activation (SUB-01) — real guards, real Postgres', () => {
  let e2e: E2eApp;
  let plan: SubscriptionPlan;
  let superAdmin: { userId: string; token: string };
  const tenantIds: string[] = [];
  const subscribed: Awaited<ReturnType<typeof createSubscribedOwnerFixture>>[] =
    [];

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const body = (res: request.Response) => res.body.data ?? res.body;
  const admin = {
    get: (path: string) =>
      http()
        .get(`${API}/platform/billing${path}`)
        .set(...authHeader(superAdmin.token)),
    post: (path: string, payload: object = {}) =>
      http()
        .post(`${API}/platform/billing${path}`)
        .set(...authHeader(superAdmin.token))
        .send(payload),
    put: (path: string, payload: object = {}) =>
      http()
        .put(`${API}/platform/billing${path}`)
        .set(...authHeader(superAdmin.token))
        .send(payload),
  };
  const readiness = async () => body(await admin.get('/paid-activation'));
  const activate = (expectedClinics: number, extra: object = {}) =>
    admin.post('/paid-activation', {
      reason: REASON,
      confirm: CONFIRM,
      expectedClinics,
      ...extra,
    });
  const state = async (token: string) =>
    body(
      await http()
        .get(`${API}/subscriptions/access-state`)
        .set(...authHeader(token)),
    );
  const mode = async () => body(await admin.get('/mode')).mode;
  const windowOf = async (tenantId: string) =>
    (
      await db().query(
        `SELECT trial_started_at, trial_ends_at FROM tenants WHERE id = $1`,
        [tenantId],
      )
    )[0] as { trial_started_at: Date | null; trial_ends_at: Date | null };
  const setWindow = (
    tenantId: string,
    startOffsetDays: number,
    endOffsetDays: number,
  ) =>
    db().query(
      `UPDATE tenants SET trial_started_at = now() + make_interval(hours => $2::int * 24),
                          trial_ends_at   = now() + make_interval(hours => $3::int * 24)
        WHERE id = $1`,
      [tenantId, startOffsetDays, endOffsetDays],
    );
  async function clinic(label: string): Promise<OwnerFixture> {
    const c = await createOwnerFixture(e2e, `pa-${label}`);
    tenantIds.push(c.tenantId);
    return c;
  }
  /** Back to the pre-activation world: free mode, no stamp, messaging off. */
  async function resetPlatform() {
    await db().query(
      `DELETE FROM system_settings WHERE key = ANY($1::text[])`,
      [
        [
          PAID_ACTIVATED_SETTING_KEY,
          'billing.trial_messages_enabled',
          'billing.mode',
        ],
      ],
    );
    await resetBillingMode(e2e);
  }

  // The scenario clinics.
  let windowless: OwnerFixture; // existing clinic, never had a window
  let spent: OwnerFixture; // window ended 26 days ago
  let longer: OwnerFixture; // running window ending in 30 days (admin-extended)
  let granted: OwnerFixture; // admin free-access grant
  let paying: Awaited<ReturnType<typeof createSubscribedOwnerFixture>>; // usable paid plan
  let pending: OwnerFixture; // not approved yet
  let stale: OwnerFixture; // windowless, with a left-over WELCOME row

  beforeAll(async () => {
    e2e = await createE2eApp();
    await resetPlatform();

    const plans = db().getRepository(SubscriptionPlan);
    plan = await plans.save(
      plans.create({
        name: `PA Plan ${randomUUID().slice(0, 6)}`,
        price: '99.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
      }),
    );
    // GAP-10: paid mode is refused while NO plan→feature row exists (every plan would then include every feature
    // and the cheapest plan would unlock everything). A configured platform always has a matrix, so give this
    // suite's plan one real row, on a feature none of its scenarios exercises. Removed again in afterAll.
    await db().query(
      `INSERT INTO feature_plans (feature_key, plan_id) VALUES ($1, $2)`,
      [FeatureKey.REVIEWS, plan.id],
    );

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
        email: `pa-sa-${randomUUID().slice(0, 8)}@example.test`,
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

    windowless = await clinic('windowless');
    spent = await clinic('spent');
    await setWindow(spent.tenantId, -40, -26);
    longer = await clinic('longer');
    await setWindow(longer.tenantId, -5, 30);
    granted = await clinic('granted');
    await e2e.moduleRef
      .get(FreeAccessOverrideService, { strict: false })
      .grant(granted.tenantId, {
        durationDays: 30,
        reason: 'e2e SUB-01',
      } as never);
    paying = await createSubscribedOwnerFixture(e2e, 'pa-paying');
    subscribed.push(paying);
    tenantIds.push(paying.tenantId);
    pending = await clinic('pending');
    await db().query(
      `UPDATE tenants SET approval_status = $2, is_active = false WHERE id = $1`,
      [pending.tenantId, TenantApprovalStatus.PENDING_APPROVAL],
    );
    stale = await clinic('stale');
    await db().query(
      `INSERT INTO trial_engagement_messages
         (tenant_id, stage, sequence, due_at, trial_ends_at, status, processed_at)
       VALUES ($1, 'WELCOME', 0, now() - interval '40 days', now() - interval '26 days', 'SENT', now())`,
      [stale.tenantId],
    );
  }, 180_000);

  afterAll(async () => {
    for (const s of subscribed) {
      await cleanupSubscriptionFixture(e2e, s.tenantId, s.planId).catch(
        () => undefined,
      );
    }
    for (const id of tenantIds) {
      await db().query(
        `DELETE FROM trial_engagement_messages WHERE tenant_id = $1`,
        [id],
      );
      await cleanupTenant(e2e, id).catch(() => undefined);
    }
    await db().query(`DELETE FROM audit_logs WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM user_roles WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    await db().query(`DELETE FROM users WHERE id = $1`, [superAdmin.userId]);
    await db().query(`DELETE FROM feature_plans WHERE plan_id = $1`, [plan.id]);
    await db().query(`DELETE FROM subscription_plans WHERE id = $1`, [plan.id]);
    await resetPlatform();
    await e2e.app.close();
  }, 90_000);

  // ───────────────────────────── authorization ───────────────────────────── //

  it('is super-admin only (401 anonymous, 403 clinic owner) and validates the body (400)', async () => {
    for (const [method, send] of [
      ['get', {}],
      ['post', { reason: REASON, confirm: CONFIRM, expectedClinics: 0 }],
    ] as const) {
      const url = `${API}/platform/billing/paid-activation`;
      expect((await (http() as any)[method](url).send(send)).status).toBe(401);
      expect(
        (
          await (http() as any)
            [method](url)
            .set(...authHeader(windowless.token))
            .send(send)
        ).status,
      ).toBe(403);
    }
    for (const bad of [
      { confirm: CONFIRM, expectedClinics: 1 }, // no reason
      { reason: 'no', confirm: CONFIRM, expectedClinics: 1 },
      { reason: REASON, confirm: 'yes', expectedClinics: 1 }, // wrong phrase
      { reason: REASON, confirm: CONFIRM, expectedClinics: -1 },
      { reason: REASON, confirm: CONFIRM },
    ]) {
      expect((await admin.post('/paid-activation', bad)).status).toBe(400);
    }
    expect(await mode()).toBe('free');
  });

  it('refuses a bare switch to paid before the activation has run, and changes nothing', async () => {
    const res = await admin.put('/mode', { mode: 'paid' });
    expect(res.status).toBe(409);
    expect(await mode()).toBe('free');
    expect((await windowOf(windowless.tenantId)).trial_started_at).toBeNull();
    // Going to free is never blocked.
    expect((await admin.put('/mode', { mode: 'free' })).status).toBe(200);
  });

  // ─────────────────────────────── readiness ─────────────────────────────── //

  it('reports who would be locked, read-only', async () => {
    const r = await readiness();
    expect(r.mode).toBe('free');
    expect(r.activation).toBeNull();
    expect(r.trialDays).toBe(14);
    expect(r.activePlans).toBeGreaterThanOrEqual(1);
    expect(r.trialMessagesEnabled).toBe(false);
    // windowless + spent + longer + stale are locked-to-be; paying/granted are not.
    expect(r.clinics.needingWindow).toBeGreaterThanOrEqual(4);
    expect(r.clinics.needingWindowStillRunning).toBeGreaterThanOrEqual(1);
    expect(r.clinics.withPaidAccess).toBeGreaterThanOrEqual(1);
    expect(r.clinics.withFreeAccessGrant).toBeGreaterThanOrEqual(1);
    expect(r.clinics.notApproved).toBeGreaterThanOrEqual(1);
    expect(r.uncovered).toBe(
      r.clinics.needingWindow - r.clinics.needingWindowStillRunning,
    );
    expect(r.uncovered).toBeGreaterThanOrEqual(3); // windowless, spent, stale
    // Read-only.
    expect((await windowOf(windowless.tenantId)).trial_started_at).toBeNull();
  });

  // ────────────────────────── activation refusals ────────────────────────── //

  it('does nothing on a stale picture of the clinics (409)', async () => {
    const r = await readiness();
    const res = await activate(r.clinics.needingWindow + 1);
    expect(res.status).toBe(409);
    expect(await mode()).toBe('free');
    expect((await windowOf(windowless.tenantId)).trial_started_at).toBeNull();
    expect((await readiness()).activation).toBeNull();
  });

  it('does nothing when there is no active plan to buy (422)', async () => {
    const r = await readiness();
    const raw: any = await db().query(
      `UPDATE subscription_plans SET is_active = false WHERE is_active = true RETURNING id`,
    );
    const active: { id: string }[] = Array.isArray(raw[0]) ? raw[0] : raw;
    try {
      const res = await activate(r.clinics.needingWindow);
      expect(res.status).toBe(422);
      expect(await mode()).toBe('free');
      expect((await windowOf(windowless.tenantId)).trial_started_at).toBeNull();
    } finally {
      await db().query(
        `UPDATE subscription_plans SET is_active = true WHERE id = ANY($1::uuid[])`,
        [active.map((p) => p.id)],
      );
    }
  });

  it('does nothing when no plan/feature matrix is configured (422): every plan would include every feature (GAP-10)', async () => {
    const r = await readiness();
    const raw: any = await db().query(
      `DELETE FROM feature_plans RETURNING feature_key, plan_id`,
    );
    const removed: { feature_key: string; plan_id: string }[] = Array.isArray(
      raw[0],
    )
      ? raw[0]
      : raw;
    try {
      const res = await activate(r.clinics.needingWindow);
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/plan\/feature matrix/);
      expect(await mode()).toBe('free');
      expect((await windowOf(windowless.tenantId)).trial_started_at).toBeNull();
      expect((await readiness()).activation).toBeNull();
    } finally {
      for (const row of removed) {
        await db().query(
          `INSERT INTO feature_plans (feature_key, plan_id) VALUES ($1, $2)`,
          [row.feature_key, row.plan_id],
        );
      }
    }
  });

  // ─────────────────────────────── activation ─────────────────────────────── //

  describe('the activation', () => {
    let result: any;
    let expected: number;

    beforeAll(async () => {
      expected = (await readiness()).clinics.needingWindow;
      const res = await activate(expected);
      if (res.status !== 200)
        throw new Error(`activate ${res.status} ${JSON.stringify(res.body)}`);
      result = body(res);
    });

    it('switches to paid, stamps itself, turns messaging on and audits', async () => {
      expect(result.mode).toBe('paid');
      expect(result.clinicsGivenWindow).toBe(expected);
      expect(result.uncoveredAfter).toBe(0);
      expect(await mode()).toBe('paid');

      const r = await readiness();
      expect(r.mode).toBe('paid');
      expect(r.trialMessagesEnabled).toBe(true);
      expect(r.activation).toMatchObject({
        by: superAdmin.userId,
        reason: REASON,
        trialDays: 14,
        clinicsGivenWindow: expected,
        previousMode: 'free',
      });
      expect(r.uncovered).toBe(0);

      const audit = await db().query(
        `SELECT * FROM audit_logs WHERE "userId" = $1 AND action = 'platform_admin.billing_mode.paid_activate'`,
        [superAdmin.userId],
      );
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit[0])).toContain(REASON);
    });

    it('gives a windowless and a spent clinic a full fresh 14-day window', async () => {
      for (const c of [windowless, spent, stale]) {
        const w = await windowOf(c.tenantId);
        const started = new Date(w.trial_started_at!).getTime();
        const ends = new Date(w.trial_ends_at!).getTime();
        expect(Math.abs(started - Date.now())).toBeLessThan(5 * 60_000);
        expect(ends - started).toBe(14 * DAY);
      }
    });

    it('restarts a longer running window but never shortens it', async () => {
      const w = await windowOf(longer.tenantId);
      expect(
        Math.abs(new Date(w.trial_started_at!).getTime() - Date.now()),
      ).toBeLessThan(5 * 60_000);
      expect(new Date(w.trial_ends_at!).getTime() - Date.now()).toBeGreaterThan(
        29 * DAY,
      );
    });

    it('leaves clinics with paid access, a grant, or no approval untouched', async () => {
      for (const id of [paying.tenantId, granted.tenantId, pending.tenantId]) {
        expect((await windowOf(id)).trial_started_at).toBeNull();
      }
    });

    it('lets every locked-to-be clinic in under paid mode, and keeps the rest as they were', async () => {
      for (const c of [windowless, spent, longer, stale]) {
        expect(await state(c.token)).toMatchObject({ state: 'trial' });
      }
      expect(await state(paying.token)).toMatchObject({ state: 'active' });
      expect(await state(granted.token)).toMatchObject({ hasAccess: true });
    });

    it('clears the stale message row, so the new window can get its own welcome', async () => {
      const rows = await db().query(
        `SELECT status FROM trial_engagement_messages WHERE tenant_id = $1 AND subscription_id IS NULL`,
        [stale.tenantId],
      );
      expect(rows).toHaveLength(0);
    });

    it('cannot run twice (409) and writes nothing the second time', async () => {
      const before = await readiness();
      const res = await activate(0);
      expect(res.status).toBe(409);
      expect((await readiness()).activation).toEqual(before.activation);
    });

    it('allows rolling back to free and forward again, keeping the windows and the stamp', async () => {
      const w = await windowOf(windowless.tenantId);
      const stamp = (await readiness()).activation;

      expect((await admin.put('/mode', { mode: 'free' })).status).toBe(200);
      expect(await mode()).toBe('free');
      expect(await windowOf(windowless.tenantId)).toEqual(w);

      // Back in free mode the one-time stamp still stops a second activation (it
      // would restart every window).
      expect(
        (await activate((await readiness()).clinics.needingWindow)).status,
      ).toBe(409);
      expect(await windowOf(windowless.tenantId)).toEqual(w);

      expect((await admin.put('/mode', { mode: 'paid' })).status).toBe(200);
      expect(await mode()).toBe('paid');
      expect(await windowOf(windowless.tenantId)).toEqual(w);
      expect((await readiness()).activation).toEqual(stamp);
    });
  });

  // ─────────────────────────────── concurrency ─────────────────────────────── //

  it('lets exactly one of three simultaneous activations through', async () => {
    await resetPlatform();
    await db().query(`DELETE FROM audit_logs WHERE "userId" = $1`, [
      superAdmin.userId,
    ]);
    const fresh = await clinic('race');
    const r = await readiness();
    const results = await Promise.all(
      [1, 2, 3].map(() => activate(r.clinics.needingWindow)),
    );
    const ok = results.filter((x) => x.status === 200);
    expect(ok).toHaveLength(1);
    expect(results.filter((x) => x.status === 409)).toHaveLength(2);
    expect(await mode()).toBe('paid');
    const w = await windowOf(fresh.tenantId);
    expect(
      new Date(w.trial_ends_at!).getTime() -
        new Date(w.trial_started_at!).getTime(),
    ).toBe(14 * DAY);
    const audit = await db().query(
      `SELECT 1 FROM audit_logs WHERE "userId" = $1 AND action = 'platform_admin.billing_mode.paid_activate'`,
      [superAdmin.userId],
    );
    expect(audit).toHaveLength(1);
  });
});
