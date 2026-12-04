/**
 * PAID-only platform + Insurance plan feature + super-admin free access — real
 * PostgreSQL, real AppModule (owner decisions 2026-12-04).
 *
 * The production condition is reproduced exactly: the PAID lock is ON
 * (`BILLING_MODE_LOCK_IN_TEST=true`, the switch that makes a Jest process behave
 * like production) while the stored `system_settings['billing.mode']` row says
 * FREE — the leftover a platform that was never activated still holds. Nothing
 * here calls `setPaidMode`: if the lock did not hold, every clinic below would be
 * admitted through FREE mode and the denials would fail.
 *
 * Five clinic shapes, each probed on every surface that consults the policy —
 * HTTP route (general + NPHIES), worker gate, WhatsApp send seam, appointment
 * meter, AI token meter, and the quota policy (`isEnforced`):
 *   1. paid subscription (plan without Insurance, then with it)
 *   2. no subscription
 *   3. super-admin free access (granted and revoked over HTTP)
 *   4. suspended clinic — with and without free access
 *   5. expired (grace-expired) subscription — with and without free access
 * plus a SUSPENDED subscription under a free-access grant, and the lock itself:
 * no HTTP or in-process caller can switch to FREE.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  cleanupSubscriptionFixture,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { User } from '../src/entities/Auth&RBAC/User';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { SubscriptionStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { BillingModeService } from '../src/modules/subscription-billing/billing-mode.service';
import { PlanAdminService } from '../src/modules/subscription-billing/plan-admin.service';
import { UsageService } from '../src/modules/subscription-billing/usage.service';
import { TenantService } from '../src/modules/tenant/tenant.service';
import { FeatureKey } from '../src/modules/subscription-billing/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../src/modules/subscription-billing/tenant-access-decision';
import { USAGE_METRIC } from '../src/modules/subscription-billing/usage-metric';
import { BillingMode } from '../src/modules/subscription-billing/platform-billing.constants';
import { WorkerAuthorizationService } from '../src/queue/worker-authorization.service';
import { JOB } from '../src/queue/queue.constants';
import { WhatsappMessagingService } from '../src/modules/whatsapp/whatsapp-messaging.service';

const API = '/api/v1';
const LOCK_ENV = 'BILLING_MODE_LOCK_IN_TEST';

jest.setTimeout(120_000);

interface Clinic {
  tenantId: string;
  userId: string;
  token: string;
  customerId: string;
  planId?: string;
  subscriptionId?: string;
}

interface Surfaces {
  generalRoute: number;
  nphiesDecision: boolean;
  nphiesRoute: number;
  worker: boolean;
  whatsapp: boolean;
  appointmentMeter: boolean;
  aiMeter: boolean;
  enforced: boolean;
}

describe('PAID-only platform, Insurance plan feature, free access — real Postgres', () => {
  let e2e: E2eApp;
  let access: AccessControlService;
  let mode: BillingModeService;
  let plans: PlanAdminService;
  let usage: UsageService;
  let tenants: TenantService;
  let workerAuth: WorkerAuthorizationService;
  let messaging: WhatsappMessagingService;
  let superAdmin: { userId: string; token: string };
  let savedLock: string | undefined;
  let savedModeRow: unknown[] = [];

  const subscribed: SubscribedOwnerFixture[] = [];
  const plain: OwnerFixture[] = [];
  const http = () => request(e2e.app.getHttpServer());

  beforeAll(async () => {
    savedLock = process.env[LOCK_ENV];
    process.env[LOCK_ENV] = 'true';
    e2e = await createE2eApp();
    const get = <T>(t: new (...a: never[]) => T): T =>
      e2e.moduleRef.get(t, { strict: false });
    access = get(AccessControlService);
    mode = get(BillingModeService);
    plans = get(PlanAdminService);
    usage = get(UsageService);
    tenants = get(TenantService);
    workerAuth = get(WorkerAuthorizationService);
    messaging = get(WhatsappMessagingService);

    // The leftover a never-activated platform holds: the row says FREE.
    savedModeRow = await e2e.dataSource.query(
      `SELECT value FROM system_settings WHERE key = 'billing.mode'`,
    );
    await e2e.dataSource.query(
      `INSERT INTO system_settings (key, value) VALUES ('billing.mode', '{"mode":"free"}'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    );

    superAdmin = await platformActor(ROLE.SUPER_ADMIN);
  }, 120_000);

  afterAll(async () => {
    if (e2e) {
      for (const f of subscribed) {
        await e2e.dataSource
          .query(`DELETE FROM free_access_overrides WHERE tenant_id = $1`, [
            f.tenantId,
          ])
          .catch(() => undefined);
        await cleanupSubscriptionFixture(e2e, f.tenantId, f.planId).catch(
          () => undefined,
        );
        await cleanupTenant(e2e, f.tenantId).catch(() => undefined);
      }
      for (const f of plain) {
        await e2e.dataSource
          .query(`DELETE FROM free_access_overrides WHERE tenant_id = $1`, [
            f.tenantId,
          ])
          .catch(() => undefined);
        await cleanupTenant(e2e, f.tenantId).catch(() => undefined);
      }
      if (superAdmin) {
        // The audit rows its grants/suspensions wrote reference it.
        await e2e.dataSource.query(
          `DELETE FROM audit_logs WHERE "userId" = $1`,
          [superAdmin.userId],
        );
        await e2e.dataSource.query(
          `DELETE FROM user_roles WHERE "userId" = $1`,
          [superAdmin.userId],
        );
        await e2e.dataSource.query(`DELETE FROM users WHERE id = $1`, [
          superAdmin.userId,
        ]);
      }
      // Put the mode row back exactly as found.
      if (savedModeRow.length) {
        await e2e.dataSource.query(
          `UPDATE system_settings SET value = $1::jsonb WHERE key = 'billing.mode'`,
          [JSON.stringify((savedModeRow[0] as { value: unknown }).value)],
        );
      } else {
        await e2e.dataSource.query(
          `DELETE FROM system_settings WHERE key = 'billing.mode'`,
        );
      }
      await e2e.app.close();
    }
    if (savedLock === undefined) delete process.env[LOCK_ENV];
    else process.env[LOCK_ENV] = savedLock;
  }, 60_000);

  // ───────────────────────────── helpers ───────────────────────────── //

  async function platformActor(roleSlug: string) {
    const role = await e2e.dataSource
      .getRepository(Role)
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: roleSlug })
      .andWhere('r."tenantId" IS NULL')
      .getOne();
    if (!role) throw new Error(`Seeded platform role "${roleSlug}" not found`);
    const users = e2e.dataSource.getRepository(User);
    const user = await users.save(
      users.create({
        tenant: undefined,
        email: `lock-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E lock super admin',
        is_active: true,
      }),
    );
    const ur = e2e.dataSource.getRepository(UserRole);
    await ur.save(
      ur.create({
        user: { id: user.id } as User,
        role: { id: role.id } as Role,
      }),
    );
    const token = await e2e.jwt.signAsync(
      { sub: user.id, tenantId: null, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
    return { userId: user.id, token };
  }

  async function customer(tenantId: string): Promise<string> {
    const phone = `+9665${randomUUID().replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
    const rows = await e2e.dataSource.query(
      `INSERT INTO customers ("tenantId", phone) VALUES ($1, $2) RETURNING id`,
      [tenantId, phone],
    );
    return rows[0].id as string;
  }

  /**
   * A paid clinic. By default WhatsApp + AI are granted so those seams are
   * exercised under the plan. Lock scenarios pass `[]`: a super-admin PER-FEATURE
   * grant (precedence rule 5) admits its capability whatever the subscription
   * state — a separate mechanism from free access, deliberately kept out of the
   * suspension/expiry assertions below.
   */
  async function paidClinic(
    label: string,
    features: string[] = [FeatureKey.WHATSAPP, FeatureKey.AI_ASSISTANT],
  ): Promise<Clinic> {
    const f = await createSubscribedOwnerFixture(e2e, label, {}, features);
    subscribed.push(f);
    return { ...f, customerId: await customer(f.tenantId) };
  }

  async function bareClinic(label: string): Promise<Clinic> {
    const f = await createOwnerFixture(e2e, label);
    plain.push(f);
    return { ...f, customerId: await customer(f.tenantId) };
  }

  async function probe(c: Clinic): Promise<Surfaces> {
    const [generalRoute, nphiesRoute] = await Promise.all([
      http()
        .get(`${API}/crm/customers`)
        .set(...authHeader(c.token)),
      http()
        .get(`${API}/nphies/customers/${c.customerId}/coverages`)
        .set(...authHeader(c.token)),
    ]);
    return {
      generalRoute: generalRoute.status,
      nphiesDecision: (await access.resolve(c.tenantId, FeatureKey.NPHIES))
        .allowed,
      nphiesRoute: nphiesRoute.status,
      worker: await workerAuth
        .assertAuthorized(JOB.REMINDERS_SCHEDULE, { tenantId: c.tenantId })
        .then(
          () => true,
          () => false,
        ),
      whatsapp: (
        await messaging.sendSession({
          tenantId: c.tenantId,
          accountId: 'acc-1',
          phoneNumberId: 'p1',
          mode: 'REAL',
          to: '966500000000',
          text: 'hello',
        } as never)
      ).success,
      appointmentMeter: await usage
        .incrementIfWithinLimit(c.tenantId, USAGE_METRIC.APPOINTMENTS, 1)
        .then(
          (r) => r.applied,
          () => false,
        ),
      aiMeter: await usage
        .incrementIfWithinLimit(c.tenantId, USAGE_METRIC.AI_TOKENS, 10)
        .then(
          (r) => r.applied,
          () => false,
        ),
      enforced: await access.isEnforced(c.tenantId),
    };
  }

  const DENIED_EVERYWHERE = {
    generalRoute: 403,
    nphiesDecision: false,
    nphiesRoute: 403,
    worker: false,
    whatsapp: false,
    appointmentMeter: false,
    aiMeter: false,
    enforced: true,
  };

  const grantFreeAccess = (tenantId: string) =>
    http()
      .post(`${API}/platform/billing/tenants/${tenantId}/override`)
      .set(...authHeader(superAdmin.token))
      .send({
        reason: 'e2e free access under the PAID lock',
        durationDays: 30,
      });

  const revokeFreeAccess = (tenantId: string) =>
    http()
      .post(`${API}/platform/billing/tenants/${tenantId}/override/revoke`)
      .set(...authHeader(superAdmin.token))
      .send({});

  // ═══════════════════════════ The lock itself ═══════════════════════════ //

  describe('the platform is locked to PAID', () => {
    it('reads PAID although the stored row says free', async () => {
      expect(await mode.get()).toBe(BillingMode.PAID);
      const res = await http()
        .get(`${API}/platform/billing/mode`)
        .set(...authHeader(superAdmin.token))
        .expect(200);
      const body = res.body.data ?? res.body;
      expect(body).toMatchObject({
        mode: 'paid',
        locked: true,
        configured: true,
      });
    });

    it('PUT free is refused (409) and nothing is written', async () => {
      const res = await http()
        .put(`${API}/platform/billing/mode`)
        .set(...authHeader(superAdmin.token))
        .send({ mode: 'free' });
      expect(res.status).toBe(409);
      const row = await e2e.dataSource.query(
        `SELECT value FROM system_settings WHERE key = 'billing.mode'`,
      );
      expect(row[0].value).toEqual({ mode: 'free' }); // untouched — and ignored
      expect(await mode.get()).toBe(BillingMode.PAID);
    });

    it('PUT paid is a harmless no-op', async () => {
      const res = await http()
        .put(`${API}/platform/billing/mode`)
        .set(...authHeader(superAdmin.token))
        .send({ mode: 'paid' })
        .expect(200);
      expect(res.body.data ?? res.body).toMatchObject({
        mode: 'paid',
        locked: true,
      });
    });

    it('no in-process caller can switch to FREE either', async () => {
      await expect(mode.set(BillingMode.FREE)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(await mode.get()).toBe(BillingMode.PAID);
    });

    it('the one-time activation reports the platform already paid and refuses to run', async () => {
      const report = await http()
        .get(`${API}/platform/billing/paid-activation`)
        .set(...authHeader(superAdmin.token))
        .expect(200);
      expect((report.body.data ?? report.body).mode).toBe('paid');
      const run = await http()
        .post(`${API}/platform/billing/paid-activation`)
        .set(...authHeader(superAdmin.token))
        .send({
          reason: 'e2e should be refused',
          expectedClinics: 0,
          confirm: 'ACTIVATE PAID',
        });
      expect(run.status).toBe(409);
    });
  });

  // ══════════════════ 1. Paid subscription + Insurance switch ═══════════════ //

  describe('paid subscription', () => {
    let clinic: Clinic;
    beforeAll(async () => {
      clinic = await paidClinic('lock-paid');
    });

    it('plan WITHOUT Insurance: everything works, plan-enforced, NPHIES blocked', async () => {
      const s = await probe(clinic);
      expect(s).toEqual({
        generalRoute: 200,
        nphiesDecision: false,
        nphiesRoute: 403,
        worker: true,
        whatsapp: true,
        appointmentMeter: true,
        aiMeter: true,
        enforced: true,
      });
      const d = await access.resolve(clinic.tenantId, FeatureKey.NPHIES);
      expect(d.notInPlan).toBe(true);
    });

    it('the super admin enables Insurance on the in-use plan: NPHIES opens, unlimited (no quota)', async () => {
      await plans.update(clinic.planId!, { insuranceEnabled: true });
      const s = await probe(clinic);
      expect(s.nphiesDecision).toBe(true);
      expect(s.nphiesRoute).toBe(200);
      const d = await access.resolve(clinic.tenantId, FeatureKey.NPHIES);
      expect(d.source).toBe(AccessSource.ACTIVE_SUBSCRIPTION);
      expect(d.quotaPolicy).toBe(QuotaPolicy.PLAN_ENFORCED); // the plan's quotas apply; insurance has none
      const view = await http()
        .get(`${API}/platform/billing/plans/${clinic.planId}`)
        .set(...authHeader(superAdmin.token))
        .expect(200);
      expect((view.body.data ?? view.body).insurance_enabled).toBe(true);
    });

    it('switching Insurance OFF on the in-use plan is refused (422) and changes nothing', async () => {
      const res = await http()
        .patch(`${API}/platform/billing/plans/${clinic.planId}`)
        .set(...authHeader(superAdmin.token))
        .send({ insuranceEnabled: false });
      expect(res.status).toBe(422);
      expect(
        (await access.resolve(clinic.tenantId, FeatureKey.NPHIES)).allowed,
      ).toBe(true);
    });

    it('an unused plan is created with Insurance over HTTP and switched off again', async () => {
      const created = await http()
        .post(`${API}/platform/billing/plans`)
        .set(...authHeader(superAdmin.token))
        .send({
          name: `Lock e2e ${randomUUID().slice(0, 6)}`,
          price: 10,
          billingCycle: 'MONTHLY',
          insuranceEnabled: true,
        })
        .expect((r) => expect(r.status).toBeLessThan(300));
      const plan = created.body.data ?? created.body;
      expect(plan.insurance_enabled).toBe(true);
      const off = await http()
        .patch(`${API}/platform/billing/plans/${plan.id}`)
        .set(...authHeader(superAdmin.token))
        .send({ insuranceEnabled: false })
        .expect(200);
      expect((off.body.data ?? off.body).insurance_enabled).toBe(false);
      await e2e.dataSource.query(
        `DELETE FROM subscription_plans WHERE id = $1`,
        [plan.id],
      );
    });
  });

  // ══════════════════════════ 2. No subscription ══════════════════════════ //

  describe('approved clinic with no subscription', () => {
    it('is denied on every surface — FREE mode no longer admits it', async () => {
      const clinic = await bareClinic('lock-nosub');
      expect(await probe(clinic)).toEqual(DENIED_EVERYWHERE);
    });
  });

  // ═════════════════════ 3. Super-admin free access ═════════════════════ //

  describe('super-admin free access', () => {
    let clinic: Clinic;
    beforeAll(async () => {
      clinic = await bareClinic('lock-free');
    });

    it('grant (HTTP): every surface opens, unmetered, including NPHIES', async () => {
      await grantFreeAccess(clinic.tenantId).expect((r) =>
        expect(r.status).toBeLessThan(300),
      );
      const s = await probe(clinic);
      expect(s).toEqual({
        generalRoute: 200,
        nphiesDecision: true,
        nphiesRoute: 200,
        worker: true,
        whatsapp: true,
        appointmentMeter: true,
        aiMeter: true,
        enforced: false,
      });
      const d = await access.resolve(clinic.tenantId, null);
      expect(d.source).toBe(AccessSource.ADMIN_FREE_ACCESS);
      expect(d.quotaPolicy).toBe(QuotaPolicy.UNMETERED_ADMIN_GRANT);
    });

    it('revoke (HTTP): denied again at once (cache invalidated)', async () => {
      await revokeFreeAccess(clinic.tenantId).expect((r) =>
        expect(r.status).toBeLessThan(300),
      );
      expect(await probe(clinic)).toEqual(DENIED_EVERYWHERE);
    });

    it('a clinic admin cannot grant itself free access', async () => {
      const res = await http()
        .post(`${API}/platform/billing/tenants/${clinic.tenantId}/override`)
        .set(...authHeader(clinic.token))
        .send({ reason: 'self grant attempt', durationDays: 30 });
      expect(res.status).toBe(403);
    });
  });

  // ════════════════════════ 4. Suspended clinic ════════════════════════ //

  describe('suspended clinic', () => {
    it('is denied everywhere, and a free-access grant does not reopen it', async () => {
      const clinic = await paidClinic('lock-susp', []);
      await tenants.suspend(
        clinic.tenantId,
        superAdmin.userId,
        'e2e suspension',
      );
      await grantFreeAccess(clinic.tenantId).expect((r) =>
        expect(r.status).toBeLessThan(300),
      );
      const s = await probe(clinic);
      expect(s.nphiesDecision).toBe(false);
      expect(s.worker).toBe(false);
      expect(s.whatsapp).toBe(false);
      expect(s.appointmentMeter).toBe(false);
      expect(s.aiMeter).toBe(false);
      expect(s.enforced).toBe(true);
      expect(s.generalRoute).toBe(403);
      expect(
        (await access.resolve(clinic.tenantId, null)).tenantBlock,
      ).toBeDefined();
    });

    it('a SUSPENDED subscription is not reopened by a free-access grant either', async () => {
      const clinic = await paidClinic('lock-subsusp', []);
      await e2e.dataSource.query(
        `UPDATE subscriptions SET status = $1 WHERE id = $2`,
        [SubscriptionStatus.SUSPENDED, clinic.subscriptionId],
      );
      access.invalidate(clinic.tenantId);
      await grantFreeAccess(clinic.tenantId).expect((r) =>
        expect(r.status).toBeLessThan(300),
      );
      expect(await probe(clinic)).toEqual(DENIED_EVERYWHERE);
    });
  });

  // ═════════════════════ 5. Expired subscription ═════════════════════ //

  describe('expired subscription (past its grace window)', () => {
    let clinic: Clinic;
    beforeAll(async () => {
      clinic = await paidClinic('lock-expired', []);
      await e2e.dataSource.query(
        `UPDATE subscriptions SET starts_at = now() - interval '400 days', ends_at = now() - interval '60 days' WHERE id = $1`,
        [clinic.subscriptionId],
      );
      access.invalidate(clinic.tenantId);
    });

    it('is fully locked (lapsed)', async () => {
      expect(await probe(clinic)).toEqual(DENIED_EVERYWHERE);
      expect((await access.resolve(clinic.tenantId, null)).lapsed).toBe(true);
    });

    it('a super-admin free-access grant restores it (rule 3 outranks a lapsed plan)', async () => {
      await grantFreeAccess(clinic.tenantId).expect((r) =>
        expect(r.status).toBeLessThan(300),
      );
      const s = await probe(clinic);
      expect(s.generalRoute).toBe(200);
      expect(s.worker).toBe(true);
      expect(s.whatsapp).toBe(true);
      expect(s.appointmentMeter).toBe(true);
      expect(s.enforced).toBe(false);
    });
  });
});
