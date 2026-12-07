/**
 * Spec 018, slice 1 (task T017) — the foundation release, over HTTP against real
 * Postgres + Redis: what the FinanceFoundation migration and the RBAC change did,
 * and that nothing else moved. Kept current as slices ship (this file now describes the
 * cumulative state through slice 3: treasury).
 *
 *  - every clinic has (or lazily gets) a finance-settings row; treasury tracking has started
 *    (slice 3) while compensation tracking has not (slice 6);
 *  - only the permissions of RELEASED slices exist (R14: each ships with its UI); the rest do not;
 *  - the Manager holds the day-to-day money permissions (OD-10 default) and really can use them,
 *    plus treasury read / manage / propose — never the owner-only approvals;
 *  - the Branch manager reads their branch: invoices, payments (slice 2) and treasury (slice 3);
 *  - the Doctor and Nurse are exactly as before; the Receptionist gained front-desk payment
 *    handling only (CashRegisterShifts1730191300000): payments.read, invoices.read and
 *    refunds.manage, never payments.manage / invoices.manage / settlements.
 */
import './utils/tap-e2e-env.setup';
import './utils/tap-e2e-booking.setup';
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';
void TEST_META_ENV;

import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  authHeader,
  grantSystemRole,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapBookingFixtures, type Clinic } from './utils/tap-booking-fixtures';

import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { readFinanceSettings } from '../src/modules/finance-periods/finance-settings';

const API = '/api/v1';
const SUITE = `ffound-${randomUUID().slice(0, 8)}`;

/**
 * The permissions of Financial Management that arrive in LATER slices. NONE may exist yet.
 * (`finance.analytics.read` shipped with slice 2, the treasury / settings ones with slice 3, the expense ones with slice 4, `cash_close.submit` with slice 5, the compensation ones with slice 6, `finance.period.close` with slice 7.)
 */
const NEW_FINANCE_PERMISSIONS: string[] = [];

/** Shipped with slice 7 (month close): the Owner only. */
const MONTH_CLOSE_PERMISSIONS = ['finance.period.close'];

/** Shipped with slice 6 (doctor compensation). */
const COMPENSATION_PERMISSIONS = [
  'compensation.read',
  'compensation.read_own',
  'compensation.manage',
  'compensation.payout.request',
  'compensation.payout.execute',
];

/** Shipped with slice 3 (treasury). */
const TREASURY_PERMISSIONS = [
  'treasury.read',
  'treasury.manage',
  'treasury.adjust.propose',
  'treasury.adjust.approve',
  'treasury.opening.set',
  'finance.settings.manage',
];

/** Shipped with slice 5 (daily cash close). */
const CASH_CLOSE_PERMISSIONS = ['cash_close.submit'];

/** Shipped with slice 4 (expenses). */
const EXPENSE_PERMISSIONS = ['expenses.read', 'expenses.create', 'expenses.manage', 'expenses.configure'];

const MANAGER_MONEY = [
  'payments.read',
  'payments.manage',
  'refunds.manage',
  'invoices.read',
  'invoices.manage',
  'appointments.payment.collect',
];

describe('Finance foundation (slice 1) — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let fx: TapBookingFixtures;
  let a: Clinic;
  let paymentId = '';

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());

  /** A user of clinic A holding the real SYSTEM role `slug`, with an access token. */
  const actorWithRole = async (slug: string): Promise<string> => {
    const suffix = `${slug}-${randomUUID().slice(0, 8)}`;
    const user = await db()
      .getRepository(User)
      .save(
        db()
          .getRepository(User)
          .create({
            tenant: { id: a.tenantId } as Tenant,
            email: `${suffix}@example.test`,
            full_name: `Foundation ${suffix}`,
            is_active: true,
          }),
      );
    await grantSystemRole(e2e, user.id, slug);
    return e2e.jwt.signAsync(
      { sub: user.id, tenantId: a.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
  };
  const get = (token: string, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(token));

  const systemGrants = async (roleSlug: string): Promise<string[]> =>
    (
      await db().query(
        `SELECT p.slug FROM role_permissions rp
           JOIN roles r ON r.id = rp."roleId" AND r."tenantId" IS NULL
           JOIN permissions p ON p.id = rp."permissionId"
          WHERE r.slug = $1`,
        [roleSlug],
      )
    ).map((r: { slug: string }) => r.slug);

  beforeAll(async () => {
    e2e = await createE2eApp((x) =>
      x.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    fx = new TapBookingFixtures(e2e, tap, SUITE);
    a = await fx.makeClinic('ffound');
    await fx.approve(a);
    const { payment } = await fx.paidBooking(a, (p) =>
      http().post(`${API}${p}`),
    );
    paymentId = payment.id;
  }, 240_000);

  afterAll(async () => {
    await settle();
    await e2e.app.close();
  }, 30_000);

  describe('schema and settings', () => {
    it('the three foundation tables exist, and finance_state_transitions is append-only', async () => {
      const [{ t1, t2, t3 }] = await db().query(
        `SELECT to_regclass('public.tenant_finance_settings') IS NOT NULL AS t1,
                to_regclass('public.finance_state_transitions') IS NOT NULL AS t2,
                to_regclass('public.financial_periods') IS NOT NULL AS t3`,
      );
      expect([t1, t2, t3]).toEqual([true, true, true]);

      const qr = db().createQueryRunner();
      await qr.connect();
      try {
        await qr.query(`SET session_replication_role = DEFAULT`);
        const [row] = await qr.query(
          `INSERT INTO finance_state_transitions ("tenantId", entity_type, entity_id, to_status)
           VALUES ($1,'invoice',$2,'VOID') RETURNING id`,
          [a.tenantId, randomUUID()],
        );
        await expect(
          qr.query(
            `UPDATE finance_state_transitions SET reason='x' WHERE id=$1`,
            [row.id],
          ),
        ).rejects.toThrow(/append-only/);
        await expect(
          qr.query(`DELETE FROM finance_state_transitions WHERE id=$1`, [
            row.id,
          ]),
        ).rejects.toThrow(/append-only/);
      } finally {
        await qr.release();
      }
    });

    it('a clinic gets its finance-settings row: treasury (slice 3) and compensation (slice 6) tracking started, a zero receptionist limit', async () => {
      const settings = await readFinanceSettings(db().manager, a.tenantId);
      expect(settings.treasuryTrackingStartedAt).not.toBeNull();
      expect(settings.compensationTrackingStartedAt).not.toBeNull();
      expect(settings.receptionistExpenseLimit).toBe(0);
      expect(settings.defaultBankAccountId).toBeNull();
    });

    it('financial_periods starts empty, so every date is open from day one', async () => {
      const [{ c }] = await db().query(
        `SELECT count(*)::int AS c FROM financial_periods WHERE "tenantId" = $1`,
        [a.tenantId],
      );
      expect(c).toBe(0);
    });
  });

  describe('permissions', () => {
    it('only the permissions of released slices exist: the later ones do not (R14: each ships with its UI)', async () => {
      const rows = await db().query(
        `SELECT slug FROM permissions WHERE slug = ANY($1::text[])`,
        [NEW_FINANCE_PERMISSIONS],
      );
      expect(rows).toEqual([]);
      const shipped = await db().query(
        `SELECT slug FROM permissions WHERE slug = ANY($1::text[])`,
        [TREASURY_PERMISSIONS],
      );
      expect(shipped.map((r: { slug: string }) => r.slug).sort()).toEqual([...TREASURY_PERMISSIONS].sort());
      const expenses = await db().query(`SELECT slug FROM permissions WHERE slug = ANY($1::text[])`, [EXPENSE_PERMISSIONS]);
      expect(expenses.map((r: { slug: string }) => r.slug).sort()).toEqual([...EXPENSE_PERMISSIONS].sort());
      const cashClose = await db().query(`SELECT slug FROM permissions WHERE slug = ANY($1::text[])`, [CASH_CLOSE_PERMISSIONS]);
      expect(cashClose.map((r: { slug: string }) => r.slug)).toEqual(CASH_CLOSE_PERMISSIONS);
      const monthClose = await db().query(`SELECT slug FROM permissions WHERE slug = ANY($1::text[])`, [MONTH_CLOSE_PERMISSIONS]);
      expect(monthClose.map((r: { slug: string }) => r.slug)).toEqual(MONTH_CLOSE_PERMISSIONS);
      const compensation = await db().query(`SELECT slug FROM permissions WHERE slug = ANY($1::text[])`, [COMPENSATION_PERMISSIONS]);
      expect(compensation.map((r: { slug: string }) => r.slug).sort()).toEqual([...COMPENSATION_PERMISSIONS].sort());
    });

    it('the Manager holds the six day-to-day money permissions', async () => {
      const grants = await systemGrants('manager');
      for (const slug of MANAGER_MONEY) expect(grants).toContain(slug);
    });

    it('the Manager gets NO owner-only authority (settlements, approvals, opening balances, settings, anything later)', async () => {
      const grants = await systemGrants('manager');
      expect(grants).not.toContain('settlements.manage');
      expect(grants).not.toContain('roles.manage');
      for (const slug of [...NEW_FINANCE_PERMISSIONS, ...MONTH_CLOSE_PERMISSIONS])
        expect(grants).not.toContain(slug);
      // Compensation (slice 6): the Manager reads, manages and REQUESTS payouts; executing is Owner-only.
      for (const slug of ['compensation.read', 'compensation.manage', 'compensation.payout.request'])
        expect(grants).toContain(slug);
      for (const slug of ['compensation.payout.execute', 'compensation.read_own'])
        expect(grants).not.toContain(slug);
      for (const slug of ['treasury.read', 'treasury.manage', 'treasury.adjust.propose'])
        expect(grants).toContain(slug);
      for (const slug of ['treasury.adjust.approve', 'treasury.opening.set', 'finance.settings.manage'])
        expect(grants).not.toContain(slug);
    });

    it('the Branch manager reads their branch (invoices, payments, treasury) and manages nothing financial', async () => {
      const grants = await systemGrants('branch_manager');
      for (const slug of ['invoices.read', 'payments.read', 'treasury.read'])
        expect(grants).toContain(slug);
      for (const slug of [
        'treasury.manage',
        'treasury.adjust.approve',
        'payments.manage',
        'refunds.manage',
        'invoices.manage',
        'settlements.read',
        'appointments.payment.collect',
      ]) {
        expect(grants).not.toContain(slug);
      }
    });

    it('the Receptionist gained only front-desk payment handling; Doctor and Nurse gained nothing financial', async () => {
      const reception = await systemGrants('receptionist');
      // Mark-as-paid, plus read-only payments/invoices and refunds through the server-side
      // refund policy (CashRegisterShifts1730191300000).
      for (const slug of [
        'appointments.payment.collect',
        'payments.read',
        'invoices.read',
        'refunds.manage',
      ]) {
        expect(reception).toContain(slug);
      }
      // Never edits amounts, invoices or settlements.
      for (const slug of [
        'payments.manage',
        'invoices.manage',
        'settlements.read',
        'settlements.manage',
      ]) {
        expect(reception).not.toContain(slug);
      }
      for (const role of ['doctor', 'nurse']) {
        const grants = await systemGrants(role);
        for (const slug of [...MANAGER_MONEY, ...NEW_FINANCE_PERMISSIONS, ...TREASURY_PERMISSIONS, ...EXPENSE_PERMISSIONS, ...CASH_CLOSE_PERMISSIONS])
          expect(grants).not.toContain(slug);
        // …except the doctor's own earnings (compensation.read_own), and nothing else of compensation.
        for (const slug of COMPENSATION_PERMISSIONS.filter((s) => s !== 'compensation.read_own'))
          expect(grants).not.toContain(slug);
        if (role === 'nurse') expect(grants).not.toContain('compensation.read_own');
        else expect(grants).toContain('compensation.read_own');
      }
    });

    it('the grants are idempotent: no role holds a permission twice', async () => {
      const dupes = await db().query(
        `SELECT "roleId", "permissionId", count(*) FROM role_permissions GROUP BY 1,2 HAVING count(*) > 1`,
      );
      expect(dupes).toEqual([]);
    });
  });

  describe('what the roles can actually do over HTTP', () => {
    it('a Manager can read payments, invoices, refunds and transactions of the clinic', async () => {
      const token = await actorWithRole('manager');
      const payments = await get(token, '/payments').expect(200);
      expect(payments.body.data.map((p: { id: string }) => p.id)).toContain(
        paymentId,
      );
      await get(token, `/payments/${paymentId}`).expect(200);
      await get(token, '/invoices').expect(200);
      await get(token, '/refunds').expect(200);
      await get(token, '/transactions').expect(200);
    });

    it('a Manager can issue a refund (refunds.manage) — authorisation passes, only business rules can refuse', async () => {
      const token = await actorWithRole('manager');
      const res = await http()
        .post(`${API}/refunds`)
        .set(...authHeader(token))
        .send({ paymentId: randomUUID(), amount: 1 });
      expect(res.status).not.toBe(403);
      expect(res.status).toBe(404); // an unknown payment id, not a permission failure
    });

    it('a Manager still cannot read settlements (owner-level)', async () => {
      const token = await actorWithRole('manager');
      await get(token, '/settlements').expect(403);
    });

    it('a Branch manager reads invoices, payments, refunds and transactions (branch-scoped) but not settlements, and cannot issue a refund', async () => {
      const token = await actorWithRole('branch_manager');
      for (const path of ['/invoices', '/payments', '/refunds', '/transactions']) {
        await get(token, path).expect(200);
      }
      await get(token, '/settlements').expect(403);
      await http()
        .post(`${API}/refunds`)
        .set(...authHeader(token))
        .send({ paymentId, amount: 1 })
        .expect(403);
    });

    it('a Receptionist reads payments, invoices, refunds and transactions, but cannot create payments or invoices, nor read settlements', async () => {
      const token = await actorWithRole('receptionist');
      for (const path of [
        '/payments',
        '/invoices',
        '/refunds',
        '/transactions',
      ]) {
        await get(token, path).expect(200);
      }
      await get(token, '/settlements').expect(403);
      // payments.manage / invoices.manage: refused by the permission guard, before validation.
      for (const path of ['/payments', '/invoices']) {
        await http()
          .post(`${API}${path}`)
          .set(...authHeader(token))
          .send({})
          .expect(403);
      }
    });

    it('the Owner is unchanged', async () => {
      for (const path of [
        '/payments',
        '/invoices',
        '/refunds',
        '/transactions',
        '/settlements',
      ]) {
        await get(a.owner.token, path).expect(200);
      }
    });
  });
});
