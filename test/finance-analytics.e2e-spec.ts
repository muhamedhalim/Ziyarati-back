/**
 * Spec 018, T036 — authorization, validation, tenant and branch isolation of the
 * Financial tab's routes, over HTTP against real Postgres + Redis (Tap stubbed at
 * the client):
 *
 *   GET /api/v1/analytics/finance/summary
 *   GET /api/v1/analytics/finance/breakdown
 *
 * Clinic A has two branches (B1, B2) with sales, collections and a refund in each.
 * Clinic B holds its own money, which must never reach A. A branch-restricted caller
 * (a custom role holding `branches.update_own` — the marker that makes
 * `isBranchRestricted` true) is assigned to B1.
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
import { createLimitedActor } from './utils/limited-actor';

import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { PERMISSION } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const SUITE = `fanal-${randomUUID().slice(0, 8)}`;
const RANGE = 'from=2031-05-01&to=2031-05-31';
const SUMMARY = `/analytics/finance/summary?${RANGE}`;
const BREAKDOWN = `/analytics/finance/breakdown?${RANGE}`;

describe('Financial analytics routes — authorization and isolation — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let fx: TapBookingFixtures;
  let a: Clinic;
  let b: Clinic;
  let b1 = '';
  let b2 = '';
  let bm1: { userId: string; token: string };
  let bmNone: { userId: string; token: string };
  let wide: { userId: string; token: string };

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const get = (token: string, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(token));

  const actorWithRole = async (tenantId: string, slug: string) => {
    const suffix = `${slug}-${randomUUID().slice(0, 8)}`;
    const user = await db()
      .getRepository(User)
      .save(
        db()
          .getRepository(User)
          .create({
            tenant: { id: tenantId } as Tenant,
            email: `${suffix}@example.test`,
            full_name: `Fin ${suffix}`,
            is_active: true,
          }),
      );
    await grantSystemRole(e2e, user.id, slug);
    return e2e.jwt.signAsync(
      { sub: user.id, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
        expiresIn: '15m',
      },
    );
  };

  /** One completed, paid sale of `amount` in `branchId` on `day`, optionally partly refunded. */
  const sale = async (
    tenantId: string,
    clinic: Clinic,
    branchId: string,
    day: string,
    amount: number,
    refund = 0,
  ) => {
    const [appt] = await db().query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, completed_at,
                                 status, payment_status, total_amount, currency, booked_timezone)
       VALUES (uuid_generate_v4(), $1,$2,$3,$4, $5::timestamptz, $5::timestamptz + interval '30 minutes',
               $5::timestamptz + interval '30 minutes', 'COMPLETED','PAID',$6,'SAR','Asia/Riyadh') RETURNING id`,
      [tenantId, branchId, clinic.customerId, clinic.staffId, `${day}T09:00:00Z`, amount],
    );
    await db().query(
      `INSERT INTO consultation_sales ("tenantId","branchId","appointmentId", staff_id, amount, original_amount, currency,
                                       source_channel, recognized_at)
       VALUES ($1,$2,$3,$4,$5,$5,'SAR','STAFF',$6::timestamptz)`,
      [tenantId, branchId, appt.id, clinic.staffId, amount, `${day}T09:30:00Z`],
    );
    const [p] = await db().query(
      `INSERT INTO payments ("tenantId","branchId","appointmentId", amount, refunded_amount, status, purpose, currency,
                             gateway, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6,'BOOKING','SAR','counter',$7::timestamptz) RETURNING id`,
      [
        tenantId,
        branchId,
        appt.id,
        amount,
        refund,
        refund > 0 ? 'PARTIALLY_REFUNDED' : 'PAID',
        `${day}T09:45:00Z`,
      ],
    );
    if (refund > 0) {
      await db().query(
        `INSERT INTO refunds ("tenantId","paymentId", amount, status, created_at, completed_at, invoice_effect)
         VALUES ($1,$2,$3,'SUCCEEDED',$4::timestamptz,$4::timestamptz,'CREDIT')`,
        [tenantId, p.id, refund, `${day}T11:00:00Z`],
      );
    }
  };

  beforeAll(async () => {
    e2e = await createE2eApp((x) =>
      x.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    fx = new TapBookingFixtures(e2e, tap, SUITE);
    a = await fx.makeClinic('fanala');
    b = await fx.makeClinic('fanalb');
    await fx.approve(a);
    await fx.approve(b);
    b1 = a.branchId;
    b2 = (
      await db()
        .getRepository(Branch)
        .save(
          db().getRepository(Branch).create({
            tenant: { id: a.tenantId } as Tenant,
            name: 'Second branch',
            timezone: 'Asia/Riyadh',
            is_active: true,
          }),
        )
    ).id;
    for (const t of [a.tenantId, b.tenantId]) {
      await db().query(
        `INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1,'SAR')
         ON CONFLICT (tenant_id) DO UPDATE SET currency = 'SAR'`,
        [t],
      );
    }

    // Clinic A: B1 sells 200 (50 refunded), B2 sells 300. Clinic B: 700 that must never reach A.
    await sale(a.tenantId, a, b1, '2031-05-10', 200, 50);
    await sale(a.tenantId, a, b2, '2031-05-12', 300);
    await sale(b.tenantId, b, b.branchId, '2031-05-11', 700);

    const finance = [
      PERMISSION.FINANCE_ANALYTICS_READ,
      PERMISSION.BRANCHES_UPDATE_OWN,
    ];
    bm1 = await createLimitedActor(e2e, a.tenantId, finance, 'bm1');
    bmNone = await createLimitedActor(e2e, a.tenantId, finance, 'bmnone');
    for (const branchId of [b1]) {
      await db()
        .getRepository(BranchUser)
        .save({
          tenant: { id: a.tenantId } as Tenant,
          branch: { id: branchId } as Branch,
          user: { id: bm1.userId } as User,
        });
    }
    wide = await createLimitedActor(
      e2e,
      a.tenantId,
      [PERMISSION.FINANCE_ANALYTICS_READ],
      'wide',
    );
  }, 240_000);

  afterAll(async () => {
    await settle();
    await e2e.app.close();
  }, 30_000);

  describe('authentication and permission', () => {
    it.each([SUMMARY, BREAKDOWN])('%s refuses an unauthenticated caller (401)', async (path) => {
      await http().get(`${API}${path}`).expect(401);
    });

    it.each([
      ['receptionist', 'receptionist'],
      ['doctor', 'doctor'],
      ['nurse', 'nurse'],
    ])('the %s system role has no financial analytics (403)', async (_n, slug) => {
      const token = await actorWithRole(a.tenantId, slug);
      await get(token, SUMMARY).expect(403);
      await get(token, BREAKDOWN).expect(403);
    });

    it('payments.read alone is NOT finance.analytics.read (403): the two permissions are separate', async () => {
      const t = await createLimitedActor(
        e2e,
        a.tenantId,
        [PERMISSION.PAYMENTS_READ, PERMISSION.ANALYTICS_DASHBOARD_READ],
        'payonly',
      );
      await get(t.token, SUMMARY).expect(403);
    });

    it.each([
      ['owner', 'owner'],
      ['manager', 'manager'],
    ])('the %s system role is allowed (200) — the migration granted finance.analytics.read', async (_n, slug) => {
      const token = await actorWithRole(a.tenantId, slug);
      const res = await get(token, SUMMARY).expect(200);
      expect(res.body.metrics.netSales).toBe(500);
    });
  });

  describe('what a clinic-wide caller sees', () => {
    it('summary: sales 500, collections 500, a 50 refund (a credit → a SALES refund), collected revenue 450', async () => {
      const res = await get(wide.token, SUMMARY).expect(200);
      expect(res.body).toMatchObject({
        currency: 'SAR',
        currencySupported: true,
        window: { from: '2031-05-01', to: '2031-05-31' },
        scope: { branchId: 'ALL' },
        closedMonths: [],
        // Treasury (slice 3) and compensation (slice 6) track from the clinic's creation.
        notTracked: { treasury: false, compensation: false },
      });
      // …and net cash flow is a figure now (no treasury movements in May 2031: 0).
      expect(res.body.metrics.netCashFlow).toBe(0);
      expect(res.body.metrics).toMatchObject({
        grossSales: 500,
        discounts: 0,
        netSales: 500,
        grossCollections: 500,
        collectedRevenue: 450,
      });
      expect(res.body.metrics.refunds).toEqual({
        total: 50,
        sales: 50,
        collectionReversal: 0,
        prepayment: 0,
      });
      expect(res.body.computedAt).toEqual(expect.any(String));
    });

    it('breakdown by branch adds up to the summary; each branch carries only its own money', async () => {
      const res = await get(wide.token, `${BREAKDOWN}&dimension=branch`).expect(200);
      const row = (id: string) =>
        res.body.rows.find((r: { key: string }) => r.key === id);
      expect(row(b1)).toMatchObject({ netSales: 200, collectedRevenue: 150 });
      expect(row(b2)).toMatchObject({ netSales: 300, collectedRevenue: 300 });
      expect(res.body.total).toMatchObject({ netSales: 500, collectedRevenue: 450 });
      expect(res.body.unattributed).toMatchObject({ netSales: 0 });
    });
  });

  describe('tenant isolation', () => {
    it("clinic A's callers never see clinic B's 700; clinic B sees only its own", async () => {
      const aRes = await get(wide.token, SUMMARY).expect(200);
      expect(aRes.body.metrics.grossSales).toBe(500);
      const bToken = await actorWithRole(b.tenantId, 'owner');
      const bRes = await get(bToken, SUMMARY).expect(200);
      expect(bRes.body.metrics.grossSales).toBe(700);
      expect(bRes.body.metrics.grossCollections).toBe(700);
    });

    it("a clinic-B branch id sent by clinic A's owner is a 404 — never another clinic's figures", async () => {
      await get(wide.token, `${SUMMARY}&branchId=${b.branchId}`).expect(404);
      await get(wide.token, `${BREAKDOWN}&dimension=branch&branchId=${b.branchId}`).expect(404);
    });
  });

  describe('branch isolation (US1 AC4)', () => {
    it('a branch-restricted caller is pinned to their branch: B1 only, never B2’s 300', async () => {
      const res = await get(bm1.token, SUMMARY).expect(200);
      expect(res.body.scope.branchId).toBe('MINE');
      expect(res.body.metrics).toMatchObject({ grossSales: 200, netSales: 200, collectedRevenue: 150 });
      const bd = await get(bm1.token, `${BREAKDOWN}&dimension=branch`).expect(200);
      expect(bd.body.rows.map((r: { key: string }) => r.key)).toEqual([b1]);
    });

    it('an explicit foreign branch is refused with 403, for the summary and the breakdown', async () => {
      await get(bm1.token, `${SUMMARY}&branchId=${b2}`).expect(403);
      await get(bm1.token, `${BREAKDOWN}&dimension=branch&branchId=${b2}`).expect(403);
      await get(bm1.token, `${SUMMARY}&branchId=${b.branchId}`).expect(403);
    });

    it('their own branch id is allowed', async () => {
      const res = await get(bm1.token, `${SUMMARY}&branchId=${b1}`).expect(200);
      expect(res.body.scope.branchId).toBe(b1);
      expect(res.body.metrics.netSales).toBe(200);
    });

    it('a restricted caller assigned to no branch gets nothing (403), never the clinic', async () => {
      await get(bmNone.token, SUMMARY).expect(403);
      await get(bmNone.token, `${BREAKDOWN}&dimension=branch`).expect(403);
    });

    it('a clinic-wide caller may narrow to one branch', async () => {
      const res = await get(wide.token, `${SUMMARY}&branchId=${b2}`).expect(200);
      expect(res.body.scope.branchId).toBe(b2);
      expect(res.body.metrics.netSales).toBe(300);
    });
  });

  describe('validation (400)', () => {
    it.each([
      ['unknown query field', `${SUMMARY}&tenantId=${randomUUID()}`],
      ['missing from/to', '/analytics/finance/summary'],
      ['malformed date', '/analytics/finance/summary?from=2031-5-1&to=2031-05-31'],
      ['from after to', '/analytics/finance/summary?from=2031-06-01&to=2031-05-01'],
      ['range wider than 731 days', '/analytics/finance/summary?from=2020-01-01&to=2031-05-31'],
      ['bad branch id', `${SUMMARY}&branchId=not-a-uuid`],
      ['unknown dimension', `${BREAKDOWN}&dimension=patient`],
      ['unknown granularity', `${BREAKDOWN}&dimension=period&granularity=hour`],
    ])('%s → 400', async (_n, path) => {
      const res = await get(wide.token, path);
      expect([400, 422]).toContain(res.status);
    });

    it('the tenant is never read from the request: a `tenantId` query field is rejected, not honoured', async () => {
      await get(wide.token, `${SUMMARY}&tenantId=${b.tenantId}`).expect(400);
    });
  });

  describe('regression: the existing analytics routes are untouched', () => {
    it('GET /analytics/currency and /analytics/trends/sales still answer for an analytics holder', async () => {
      const t = await createLimitedActor(
        e2e,
        a.tenantId,
        [PERMISSION.ANALYTICS_DASHBOARD_READ],
        'analytics',
      );
      await get(t.token, '/analytics/currency').expect(200);
      await get(t.token, `/analytics/trends/sales?${RANGE}`).expect(200);
      // …and an analytics holder still has no financial analytics
      await get(t.token, SUMMARY).expect(403);
    });
  });
});
