/**
 * CUSTOM billing cycles, end to end on real PostgreSQL.
 *
 * A super admin creates plans "every 1 / 3 / 6 / 12 months" through the SAME
 * route `/platform/subscriptions` calls, a clinic is put on each plan through
 * the platform's assign route, and the test then reads what was actually
 * stored and what the access gate actually decides. The expected end dates are
 * computed HERE with an independent calendar rule, not with
 * `computeNextPeriodEnd`, so a bug in the shared helper fails this test.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  setPaidMode,
  resetBillingMode,
} from './utils/subscription-e2e-fixtures';

import { User } from '../src/entities/Auth&RBAC/User';
import { UserRole } from '../src/entities/Auth&RBAC/UserRole';
import { Role } from '../src/entities/Auth&RBAC/Role';
import { ROLE } from '../src/rbac/rbac.constants';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { AccessCacheService } from '../src/modules/subscription-billing/access-cache.service';
import { planMonthlyPriceSql } from '../src/modules/subscription-billing/subscription-period.util';

const API = '/api/v1';
const DAY_MS = 86_400_000;

/** Independent oracle: add calendar months in UTC, clamping to the month's last day. */
function addMonthsUtc(from: Date, months: number): Date {
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      y,
      m,
      Math.min(from.getUTCDate(), lastDay),
      from.getUTCHours(),
      from.getUTCMinutes(),
      from.getUTCSeconds(),
      from.getUTCMilliseconds(),
    ),
  );
}

describe('CUSTOM billing cycles — real Postgres', () => {
  let e2e: E2eApp;
  let superAdmin: { userId: string; token: string };
  const owners: OwnerFixture[] = [];
  /** months → the clinic subscribed to that plan */
  const ownerOn = new Map<number, OwnerFixture>();
  const createdPlanIds: string[] = [];
  const createdUserIds: string[] = [];
  /** months → plan id */
  const plans = new Map<number, string>();

  const http = () => request(e2e.app.getHttpServer());

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    superAdmin = await createSuperAdmin();
    createdUserIds.push(superAdmin.userId);
  }, 90_000);

  afterAll(async () => {
    if (!e2e) return;
    for (const o of owners) {
      await e2e.dataSource
        .query(`DELETE FROM subscriptions WHERE "tenantId" = $1`, [o.tenantId])
        .catch(() => undefined);
      await cleanupTenant(e2e, o.tenantId).catch(() => undefined);
    }
    if (createdPlanIds.length) {
      await e2e.dataSource
        .query(`DELETE FROM subscription_plans WHERE id = ANY($1)`, [
          createdPlanIds,
        ])
        .catch(() => undefined);
    }
    if (createdUserIds.length) {
      await e2e.dataSource
        .query(`DELETE FROM user_roles WHERE "userId" = ANY($1)`, [
          createdUserIds,
        ])
        .catch(() => undefined);
      await e2e.dataSource
        .query(`DELETE FROM users WHERE id = ANY($1)`, [createdUserIds])
        .catch(() => undefined);
    }
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 60_000);

  async function createSuperAdmin() {
    const users = e2e.dataSource.getRepository(User);
    const roles = e2e.dataSource.getRepository(Role);
    const userRoles = e2e.dataSource.getRepository(UserRole);
    const role = await roles
      .createQueryBuilder('r')
      .where('r.slug = :slug', { slug: ROLE.SUPER_ADMIN })
      .andWhere('r."tenantId" IS NULL')
      .getOne();
    if (!role) throw new Error('Seeded super_admin role not found');
    const suffix = `cc-sa-${randomUUID().slice(0, 8)}`;
    const user = await users.save(
      users.create({
        tenant: undefined,
        email: `${suffix}@example.test`,
        full_name: `E2E ${suffix}`,
        is_active: true,
      }),
    );
    await userRoles.save(
      userRoles.create({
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

  const admin = (method: 'post' | 'patch', path: string, body: object) =>
    http()
      [method](`${API}${path}`)
      .set(...authHeader(superAdmin.token))
      .send(body);

  async function subRow(tenantId: string) {
    const [row] = await e2e.dataSource.query(
      `SELECT id, status, starts_at, ends_at, auto_renew, "planId" AS plan_id
         FROM subscriptions WHERE "tenantId" = $1 AND deleted_at IS NULL`,
      [tenantId],
    );
    return row as {
      id: string;
      status: string;
      starts_at: Date;
      ends_at: Date;
      auto_renew: boolean;
      plan_id: string;
    };
  }

  async function decide(tenantId: string) {
    e2e.app.get(AccessCacheService).invalidate(tenantId);
    return e2e.app.get(AccessControlService).resolve(tenantId);
  }

  // ──────────────────────────────── plans ──────────────────────────────── //

  it.each([1, 3, 6, 12])(
    'creates a CUSTOM %i-month plan and stores its value + unit exactly',
    async (months) => {
      const res = await admin('post', '/platform/billing/plans', {
        name: `E2E Custom ${months}m ${randomUUID().slice(0, 8)}`,
        price: 100 * months,
        billingCycle: 'CUSTOM',
        customCycleValue: months,
        customCycleUnit: 'MONTH',
        isActive: true,
      });
      expect([200, 201]).toContain(res.status);
      const id = (res.body.data ?? res.body).id as string;
      createdPlanIds.push(id);
      plans.set(months, id);

      const [row] = await e2e.dataSource.query(
        `SELECT billing_cycle, custom_cycle_value, custom_cycle_unit, is_active
           FROM subscription_plans WHERE id = $1`,
        [id],
      );
      expect(row).toEqual({
        billing_cycle: 'CUSTOM',
        custom_cycle_value: months,
        custom_cycle_unit: 'MONTH',
        is_active: true,
      });

      // The public catalogue (pricing page + billing page) carries the duration.
      const pub = await http().get(`${API}/public/plans`);
      const listed = (
        (pub.body.data ?? pub.body).plans as Array<Record<string, unknown>>
      ).find((p) => p.id === id);
      expect(listed).toMatchObject({
        billingCycle: 'CUSTOM',
        customCycleValue: months,
        customCycleUnit: 'MONTH',
      });
    },
  );

  it('reports every custom plan at its real monthly value (MRR), never 0', async () => {
    const rows: Array<{ id: string; monthly: string }> =
      await e2e.dataSource.query(
        `SELECT sp.id, ${planMonthlyPriceSql('sp')} AS monthly
         FROM subscription_plans sp WHERE sp.id = ANY($1)`,
        [[...plans.values()]],
      );
    for (const r of rows) expect(Number(r.monthly)).toBeCloseTo(100, 2);
  });

  // ─────────────────────── subscriptions on those plans ────────────────── //

  it.each([1, 3, 6, 12])(
    'a clinic put on the %i-month plan gets exactly that many calendar months, stored in the database',
    async (months) => {
      const owner = await createOwnerFixture(e2e, `cc-${months}m`);
      owners.push(owner);
      ownerOn.set(months, owner);
      const res = await admin(
        'post',
        `/platform/billing/tenants/${owner.tenantId}/subscription/assign`,
        {
          planId: plans.get(months),
          autoRenew: true,
          reason: 'e2e custom cycle',
        },
      );
      expect(res.status).toBe(200);

      const row = await subRow(owner.tenantId);
      expect(row.status).toBe('ACTIVE');
      expect(row.plan_id).toBe(plans.get(months));
      expect(new Date(row.ends_at).toISOString()).toBe(
        addMonthsUtc(new Date(row.starts_at), months).toISOString(),
      );
      expect((await decide(owner.tenantId)).allowed).toBe(true);
    },
  );

  it('6 months from 2026-11-18 ends on 2027-05-18 (oracle sanity check)', () => {
    expect(
      addMonthsUtc(new Date('2026-11-18T09:30:00.000Z'), 6).toISOString(),
    ).toBe('2027-05-18T09:30:00.000Z');
  });

  it('renewing a running 6-month subscription adds 6 months at its END, not from today', async () => {
    const owner = ownerOn.get(6)!;
    const before = await subRow(owner.tenantId);
    const res = await admin(
      'post',
      `/platform/billing/tenants/${owner.tenantId}/subscription/renew`,
      { reason: 'e2e custom cycle renew' },
    );
    expect(res.status).toBe(200);
    const after = await subRow(owner.tenantId);
    expect(new Date(after.ends_at).toISOString()).toBe(
      addMonthsUtc(new Date(before.ends_at), 6).toISOString(),
    );
  });

  it("the plan's cycle cannot be edited while clinics are on it (422), so their dates never move", async () => {
    const owner = ownerOn.get(3)!;
    const before = await subRow(owner.tenantId);
    const res = await admin(
      'patch',
      `/platform/billing/plans/${plans.get(3)}`,
      {
        customCycleValue: 1,
      },
    );
    expect(res.status).toBe(422);
    const [plan] = await e2e.dataSource.query(
      `SELECT custom_cycle_value FROM subscription_plans WHERE id = $1`,
      [plans.get(3)],
    );
    expect(plan.custom_cycle_value).toBe(3);
    expect(new Date((await subRow(owner.tenantId)).ends_at).toISOString()).toBe(
      new Date(before.ends_at).toISOString(),
    );
  });

  // ──────────────────────────────── expiry ─────────────────────────────── //

  it('past its end date + grace the clinic is LOCKED, even though no sweep updated the status column', async () => {
    const owner = ownerOn.get(12)!;
    const graceDays = Number(e2e.config.get('SUBSCRIPTION_GRACE_DAYS', 14));
    // The paid term ended (graceDays + 1) days ago; the row still says ACTIVE.
    await e2e.dataSource.query(
      `UPDATE subscriptions SET ends_at = $2, starts_at = $3 WHERE "tenantId" = $1`,
      [
        owner.tenantId,
        new Date(Date.now() - (graceDays + 1) * DAY_MS),
        new Date(Date.now() - 400 * DAY_MS),
      ],
    );
    expect((await subRow(owner.tenantId)).status).toBe('ACTIVE');
    const d = await decide(owner.tenantId);
    expect(d.allowed).toBe(false);
    expect(d.lapsed).toBe(true);
  });

  it('inside the grace window access continues (expired-in-grace, by design)', async () => {
    const owner = ownerOn.get(1)!;
    await e2e.dataSource.query(
      `UPDATE subscriptions SET ends_at = $2 WHERE "tenantId" = $1`,
      [owner.tenantId, new Date(Date.now() - DAY_MS)],
    );
    expect((await decide(owner.tenantId)).allowed).toBe(true);
  });

  it('a subscription that does not renew is closed AT its end date: no grace, no access', async () => {
    const owner = ownerOn.get(6)!;
    await e2e.dataSource.query(
      `UPDATE subscriptions SET auto_renew = false, ends_at = $2 WHERE "tenantId" = $1`,
      [owner.tenantId, new Date(Date.now() - 60_000)],
    );
    expect((await decide(owner.tenantId)).allowed).toBe(false);
  });
});
