/**
 * Spec 018, R15 / FR-073a (task T013) — the payment-side lists and by-id reads are
 * branch-scoped, over HTTP against real Postgres + Redis (Tap stubbed at the client).
 *
 * Clinic A has two branches. A branch-restricted caller (a custom role holding
 * `branches.update_own` — the marker that makes `isBranchRestricted` true) is
 * assigned to B1 only. Payments, refunds, transactions and invoices exist in both
 * branches, visit-derived and direct, plus an unattributed payment and a settlement.
 *
 * Proven here, end to end through the real guards and controllers:
 *  - B1's manager sees only B1's money in every list and gets 404 (never 403) for
 *    B2's records, the unattributed payment and every settlement;
 *  - a clinic-wide role (Owner, and a tenant-wide custom role) sees everything and is
 *    unchanged;
 *  - a restricted caller assigned to no branch sees nothing (fail closed);
 *  - the scoping costs at most one extra statement over the clinic-wide read.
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
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapBookingFixtures, type Clinic } from './utils/tap-booking-fixtures';
import { createLimitedActor } from './utils/limited-actor';
import { countQueriesAcrossRequests } from './helpers/query-budget';

import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { PERMISSION } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const SUITE = `bscope-${randomUUID().slice(0, 8)}`;

describe('Payment lists and by-id reads are branch-scoped (R15) — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let fx: TapBookingFixtures;
  let a: Clinic;
  let b1 = '';
  let b2 = '';
  const pay: Record<string, string> = {};
  const refund: Record<string, string> = {};
  const tx: Record<string, string> = {};
  const inv: Record<string, string> = {};
  let settlementId = '';
  let bm1: { userId: string; token: string };
  let bmNone: { userId: string; token: string };
  let wideManager: { userId: string; token: string };

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const get = (token: string, path: string) =>
    http()
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const ids = async (token: string, path: string): Promise<string[]> =>
    ((await get(token, path).expect(200)).body.data ?? [])
      .map((r: { id: string }) => r.id)
      .sort();
  const sorted = (...v: string[]) => [...v].sort();

  const restricted = async (label: string, branchIds: string[]) => {
    const actor = await createLimitedActor(
      e2e,
      a.tenantId,
      [
        PERMISSION.PAYMENTS_READ,
        PERMISSION.SETTLEMENTS_READ,
        PERMISSION.INVOICES_READ,
        PERMISSION.BRANCHES_UPDATE_OWN,
      ],
      label,
    );
    for (const branchId of branchIds) {
      await db()
        .getRepository(BranchUser)
        .save({
          tenant: { id: a.tenantId } as Tenant,
          branch: { id: branchId } as Branch,
          user: { id: actor.userId } as User,
        });
    }
    return actor;
  };

  const mkPayment = async (o: {
    branchId?: string;
    appointmentId?: string;
  }) => {
    const [p] = await db().query(
      `INSERT INTO payments ("tenantId","branchId","appointmentId", amount, refunded_amount, platform_fee, status, purpose, currency, paid_at, created_at)
       VALUES ($1,$2,$3,100,10,0,'PARTIALLY_REFUNDED','BOOKING','SAR', now(), now()) RETURNING id`,
      [a.tenantId, o.branchId ?? null, o.appointmentId ?? null],
    );
    const [r] = await db().query(
      `INSERT INTO refunds ("tenantId","paymentId", amount, status) VALUES ($1,$2,10,'SUCCEEDED') RETURNING id`,
      [a.tenantId, p.id],
    );
    const [t] = await db().query(
      `INSERT INTO transactions ("tenantId","paymentId", type, amount, status) VALUES ($1,$2,'charge',100,'succeeded') RETURNING id`,
      [a.tenantId, p.id],
    );
    return {
      payment: p.id as string,
      refund: r.id as string,
      tx: t.id as string,
    };
  };
  const mkInvoice = async (branchId: string | null) =>
    (
      await db().query(
        `INSERT INTO invoices ("tenantId","branchId", invoice_number, currency, status) VALUES ($1,$2,$3,'SAR','OPEN') RETURNING id`,
        [a.tenantId, branchId, `BS-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;

  beforeAll(async () => {
    e2e = await createE2eApp((x) =>
      x.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    fx = new TapBookingFixtures(e2e, tap, SUITE);
    a = await fx.makeClinic('bscope');
    await fx.approve(a);
    b1 = a.branchId;
    b2 = (
      await db()
        .getRepository(Branch)
        .save(
          db()
            .getRepository(Branch)
            .create({
              tenant: { id: a.tenantId } as Tenant,
              name: 'B2',
              timezone: 'Asia/Riyadh',
              is_active: true,
            }),
        )
    ).id;

    // Two visits at B1; the second is moved to B2 so a visit-derived payment exists in each branch.
    const apptB1 = await fx.book(a);
    const apptB2 = await fx.book(a);
    await db().query(`UPDATE appointments SET "branchId" = $1 WHERE id = $2`, [
      b2,
      apptB2.id,
    ]);

    const rows = {
      P1: await mkPayment({ branchId: b1 }),
      P2: await mkPayment({ branchId: b2 }),
      P3: await mkPayment({ appointmentId: apptB1.id }),
      P4: await mkPayment({ appointmentId: apptB2.id }),
      P5: await mkPayment({ branchId: b2, appointmentId: apptB1.id }), // own branch wins
      P6: await mkPayment({}), // unattributed
    };
    for (const [k, v] of Object.entries(rows)) {
      pay[k] = v.payment;
      refund[k] = v.refund;
      tx[k] = v.tx;
    }
    inv.B1 = await mkInvoice(b1);
    inv.B2 = await mkInvoice(b2);
    inv.NONE = await mkInvoice(null);
    settlementId = (
      await db().query(
        `INSERT INTO settlements ("tenantId") VALUES ($1) RETURNING id`,
        [a.tenantId],
      )
    )[0].id;

    bm1 = await restricted('bm1', [b1]);
    bmNone = await restricted('bmnone', []);
    wideManager = await createLimitedActor(
      e2e,
      a.tenantId,
      [
        PERMISSION.PAYMENTS_READ,
        PERMISSION.SETTLEMENTS_READ,
        PERMISSION.INVOICES_READ,
      ],
      'wide',
    );
  }, 240_000);

  afterAll(async () => {
    await settle();
    await e2e.app.close();
  }, 30_000);

  describe('clinic-wide callers are unchanged', () => {
    it.each([
      ['owner', () => a.owner.token],
      ['tenant-wide custom role', () => wideManager.token],
    ])(
      '%s sees every payment, refund and transaction of the clinic',
      async (_n, token) => {
        const all = (m: Record<string, string>) =>
          sorted(...['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map((k) => m[k]));
        const payments = await ids(token(), '/payments?limit=100');
        for (const id of all(pay)) expect(payments).toContain(id);
        const refunds = await ids(token(), '/refunds?limit=100');
        for (const id of all(refund)) expect(refunds).toContain(id);
        const txs = await ids(token(), '/transactions?limit=100');
        for (const id of all(tx)) expect(txs).toContain(id);
        expect(await ids(token(), '/settlements')).toContain(settlementId);
        await get(token(), `/payments/${pay.P6}`).expect(200);
        await get(token(), `/settlements/${settlementId}`).expect(200);
        await get(token(), `/invoices/${inv.NONE}`).expect(200);
      },
    );
  });

  describe('a branch-restricted caller assigned to B1', () => {
    it("lists only B1 money: its own branch and visit-derived, with the payment's own branch winning", async () => {
      const payments = await ids(bm1.token, '/payments?limit=100');
      expect(payments).toEqual(expect.arrayContaining([pay.P1, pay.P3]));
      for (const hidden of [pay.P2, pay.P4, pay.P5, pay.P6])
        expect(payments).not.toContain(hidden);

      const refunds = await ids(bm1.token, '/refunds?limit=100');
      expect(refunds).toEqual(expect.arrayContaining([refund.P1, refund.P3]));
      for (const hidden of [refund.P2, refund.P4, refund.P5, refund.P6])
        expect(refunds).not.toContain(hidden);

      const txs = await ids(bm1.token, '/transactions?limit=100');
      expect(txs).toEqual(expect.arrayContaining([tx.P1, tx.P3]));
      for (const hidden of [tx.P2, tx.P4, tx.P5, tx.P6])
        expect(txs).not.toContain(hidden);
    });

    it('the collected totals cover B1 only, with refunds and net; the owner’s cover the clinic', async () => {
      const of = async (token: string) =>
        (await get(token, '/payments/collections').expect(200)).body;
      const mine = await of(bm1.token);
      expect(mine).toMatchObject({ refundedTotal: 20, collectedTotal: 200, netTotal: 180 }); // P1 + P3
      expect(await of(bmNone.token)).toMatchObject({ collectedTotal: 0, refundedTotal: 0 });
      const all = await of(a.owner.token);
      expect(all.collectedTotal).toBeGreaterThanOrEqual(600);
      const lines = all.collections.reduce((s: number, c: { amount: number }) => s + c.amount, 0);
      expect(lines).toBe(all.collectedTotal);
    });

    it.each(['from=2026-13-45', 'from=2026-02-30', 'from=01/02/2026', 'from=2026-03-02&to=2026-03-01', 'from=2020-01-01&to=2026-01-01'])(
      'the collected totals refuse a bad period (%s)',
      async (qs) => {
        await get(a.owner.token, `/payments/collections?${qs}`).expect(400);
      },
    );

    it('the collected totals need a session (401)', async () => {
      await http().get(`${API}/payments/collections`).expect(401);
    });

    it('reads in-scope records by id (200)', async () => {
      await get(bm1.token, `/payments/${pay.P1}`).expect(200);
      await get(bm1.token, `/payments/${pay.P3}/status`).expect(200);
      await get(bm1.token, `/refunds/${refund.P3}`).expect(200);
      await get(bm1.token, `/transactions/${tx.P1}`).expect(200);
      await get(bm1.token, `/invoices/${inv.B1}`).expect(200);
    });

    it.each([
      ['payment in another branch', () => `/payments/${pay.P2}`],
      [
        'payment whose own branch differs from its visit',
        () => `/payments/${pay.P5}`,
      ],
      ['unattributed payment', () => `/payments/${pay.P6}`],
      ['payment status in another branch', () => `/payments/${pay.P4}/status`],
      ['refund in another branch', () => `/refunds/${refund.P2}`],
      ['transaction in another branch', () => `/transactions/${tx.P4}`],
      ['invoice in another branch', () => `/invoices/${inv.B2}`],
      [
        'invoice document in another branch',
        () => `/invoices/${inv.B2}/document`,
      ],
      ['hand-made invoice without a branch', () => `/invoices/${inv.NONE}`],
      ['settlement (clinic-level)', () => `/settlements/${settlementId}`],
    ])('gets 404, never 403, for a %s', async (_n, path) => {
      await get(bm1.token, path()).expect(404);
    });

    it('settlements are clinic-level: the list is empty, not partial', async () => {
      const res = await get(bm1.token, '/settlements').expect(200);
      expect(res.body).toMatchObject({ data: [], total: 0 });
    });

    it('a paymentId filter pointing at a foreign-branch payment yields an empty page', async () => {
      const refunds = await get(
        bm1.token,
        `/refunds?paymentId=${pay.P2}`,
      ).expect(200);
      expect(refunds.body.data).toEqual([]);
      const txs = await get(
        bm1.token,
        `/transactions?paymentId=${pay.P2}`,
      ).expect(200);
      expect(txs.body.data).toEqual([]);
    });

    it('still cannot WRITE: payments.manage / refunds.manage were never granted (403)', async () => {
      await http()
        .post(`${API}/refunds`)
        .set(...authHeader(bm1.token))
        .send({ paymentId: pay.P1, amount: 1 })
        .expect(403);
    });
  });

  describe('a restricted caller assigned to no branch (fail closed)', () => {
    it('sees nothing anywhere', async () => {
      for (const path of [
        '/payments',
        '/refunds',
        '/transactions',
        '/settlements',
      ]) {
        const res = await get(bmNone.token, path).expect(200);
        expect(res.body.data).toEqual([]);
      }
      await get(bmNone.token, `/payments/${pay.P1}`).expect(404);
      await get(bmNone.token, `/invoices/${inv.B1}`).expect(404);
    });
  });

  describe('cost', () => {
    it('scoping adds at most one statement (the cached branch-membership read) over the clinic-wide list', async () => {
      // Warm the principal + membership caches so the comparison is about the list itself.
      await get(bm1.token, '/payments?limit=20').expect(200);
      await get(wideManager.token, '/payments?limit=20').expect(200);
      const wide = await countQueriesAcrossRequests(db(), () =>
        get(wideManager.token, '/payments?limit=20').expect(200),
      );
      const scoped = await countQueriesAcrossRequests(db(), () =>
        get(bm1.token, '/payments?limit=20').expect(200),
      );
      expect(scoped.statements.length).toBeLessThanOrEqual(
        wide.statements.length + 1,
      );
    });
  });
});
