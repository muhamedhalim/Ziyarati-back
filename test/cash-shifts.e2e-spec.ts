/**
 * Cash register shifts and receptionist payment access — HTTP e2e against real
 * PostgreSQL (the real `AppModule`, guards, RBAC seeded from `rbac.constants.ts`).
 *
 *  - The receptionist's front-desk flow end to end: open a shift on their branch cash
 *    box → collect cash on an invoice → refund part of it → close the shift; the
 *    expected amount and the variance come from the server, and both cash movements
 *    are stamped with the shift and attributed to the receptionist.
 *  - Receptionist payment access: read payments / refunds / transactions / invoices,
 *    print and reprint the invoice document, refund through the server-side refund
 *    policy (a non-refundable payment is refused by the backend) — and NO payment /
 *    invoice management, settlements or merchant settings.
 *  - Shift permissions: a receptionist cannot see or close a colleague's shift, cannot
 *    read the shift reports; the owner sees every shift and may close one on behalf.
 *  - Tenant isolation, one open shift per cash box, and Idempotency-Key handling.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';

describe('Cash register shifts + receptionist payment access — HTTP e2e', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchA = '';
  let branchB = '';
  let recep: { userId: string; token: string };
  let recep2: { userId: string; token: string };
  let recepB: { userId: string; token: string };
  let boxA = '';
  let boxB = '';

  const http = () => request(e2e.app.getHttpServer());
  const post = (tok: string, url: string, body: object = {}, key?: string) => {
    const r = http()
      .post(`${API}${url}`)
      .set(...authHeader(tok));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const get = (tok: string, url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(tok));
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const k = () => `k-${randomUUID()}`;
  const codeOf = (res: request.Response) =>
    res.body.code ?? res.body.error?.code;
  const body = (res: request.Response) => res.body;

  const signFor = (userId: string, tenantId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
        expiresIn: '15m',
      },
    );

  const makeBranch = (tenantId: string, name: string) =>
    e2e.dataSource
      .getRepository(Branch)
      .save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name,
          timezone: 'UTC',
          is_active: true,
        }),
      )
      .then((b) => b.id);

  const makeStaff = async (
    tenantId: string,
    slug: string,
    label: string,
    branchId?: string,
  ) => {
    const ds = e2e.dataSource;
    const suffix = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: tenantId } as Tenant,
        email: `${suffix}@example.test`,
        full_name: `T ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, slug);
    if (branchId) {
      await ds.getRepository(BranchUser).save({
        tenant: { id: tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        user: { id: user.id } as User,
      });
    }
    return { userId: user.id, token: await signFor(user.id, tenantId) };
  };

  const trackFromTheStart = async (tenantId: string, token: string) => {
    await get(token, '/finance/settings').expect(200);
    await q(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2020-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [tenantId],
    );
  };

  /** An issued, hand-made invoice (no branch) for `amount`. */
  const issuedInvoice = async (amount: number) => {
    const draft = body(
      await post(owner.token, '/invoices', {
        items: [{ description: 'Counter sale', quantity: 1, unitPrice: amount }],
      }).expect(201),
    );
    await post(owner.token, `/invoices/${draft.id}/finalize`).expect(200);
    return draft.id as string;
  };

  const openShift = (tok: string, accountId: string, openingAmount: string, key = k()) =>
    post(tok, '/treasury/cash-shifts', { accountId, openingAmount }, key);
  const closeShift = (tok: string, id: string, b: object, key = k()) =>
    post(tok, `/treasury/cash-shifts/${id}/close`, b, key);

  /** Close every open shift of the clinic (owner, on behalf) at the expected amount. */
  const closeAll = async () => {
    const open = body(
      await get(owner.token, '/treasury/cash-shifts?status=OPEN&limit=100').expect(200),
    );
    for (const s of open.data) {
      await closeShift(owner.token, s.id, {
        countedAmount: Number(s.expectedAmount).toFixed(2),
      }).expect(200);
    }
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'shift-owner');
    foreign = await createOwnerFixture(e2e, 'shift-foreign');
    await trackFromTheStart(owner.tenantId, owner.token);
    await trackFromTheStart(foreign.tenantId, foreign.token);
    // One clinic currency for invoices AND cash boxes (the treasury creates cash boxes in it).
    await q(
      `INSERT INTO tenant_settings ("tenant_id", "currency") VALUES ($1, 'SAR')
       ON CONFLICT ("tenant_id") DO UPDATE SET "currency" = 'SAR'`,
      [owner.tenantId],
    );
    branchA = await makeBranch(owner.tenantId, 'Shift Branch A');
    branchB = await makeBranch(owner.tenantId, 'Shift Branch B');
    recep = await makeStaff(owner.tenantId, ROLE.RECEPTIONIST, 'recep', branchA);
    recep2 = await makeStaff(owner.tenantId, ROLE.RECEPTIONIST, 'recep2', branchA);
    recepB = await makeStaff(owner.tenantId, ROLE.RECEPTIONIST, 'recepb', branchB);
    // The treasury listing creates each branch's cash box.
    const accounts = body(await get(owner.token, '/treasury/accounts').expect(200));
    boxA = accounts.data.find(
      (a: { kind: string; branchId: string }) => a.kind === 'CASH_BOX' && a.branchId === branchA,
    ).id;
    boxB = accounts.data.find(
      (a: { kind: string; branchId: string }) => a.kind === 'CASH_BOX' && a.branchId === branchB,
    ).id;
  }, 240_000);

  afterAll(async () => {
    await e2e.app.close();
  }, 30_000);

  afterEach(async () => {
    await closeAll();
  });

  describe('the shift-start prompt data', () => {
    it('a receptionist with no open shift may open one, on their own branch cash box only', async () => {
      const cur = body(await get(recep.token, '/treasury/cash-shifts/current').expect(200));
      expect(cur.shift).toBeNull();
      expect(cur.trackingStarted).toBe(true);
      expect(cur.canOpen).toBe(true);
      expect(cur.accounts.map((a: { id: string }) => a.id)).toEqual([boxA]);
    });

    it('once a shift is open, the prompt has nothing to offer (canOpen false, the shift is returned)', async () => {
      const opened = body(await openShift(recep.token, boxA, '250.00').expect(201));
      const cur = body(await get(recep.token, '/treasury/cash-shifts/current').expect(200));
      expect(cur.shift.id).toBe(opened.id);
      expect(cur.canOpen).toBe(false);
      // a colleague on the same branch now sees the box as taken
      const other = body(await get(recep2.token, '/treasury/cash-shifts/current').expect(200));
      expect(other.canOpen).toBe(false);
      expect(other.accounts[0].openShift.id).toBe(opened.id);
    });

    it('a doctor (no shift permission) is refused', async () => {
      const doctor = await makeStaff(owner.tenantId, ROLE.DOCTOR, 'doc');
      await get(doctor.token, '/treasury/cash-shifts/current').expect(403);
      await openShift(doctor.token, boxA, '1').expect(403);
    });
  });

  describe('the front-desk flow: open → cash payment → refund → close', () => {
    it('expected = opening + cash in − cash out, the variance is server-computed, and each movement names who did it', async () => {
      const shift = body(await openShift(recep.token, boxA, '500.00').expect(201));
      expect(shift.openingAmount).toBe(500);

      // collect 200 cash on an invoice (the receptionist's existing payment.collect)
      const invoiceId = await issuedInvoice(200);
      await post(
        recep.token,
        `/invoices/${invoiceId}/payments`,
        { method: 'cash', amount: '200.00', amountReceived: '200.00', branchId: branchA },
        k(),
      ).expect(200);
      const [payment] = await q(
        `SELECT id FROM payments WHERE "invoiceId" = $1`,
        [invoiceId],
      );

      // the receptionist reads the payment and the invoice, and prints / reprints it
      await get(recep.token, `/payments/${payment.id}`).expect(200);
      await get(recep.token, `/invoices/${invoiceId}`).expect(200);
      // 202 while the PDF renders, 200 once it is ready: either way the receptionist is allowed.
      for (let i = 0; i < 2; i++) {
        const doc = await get(recep.token, `/invoices/${invoiceId}/document`);
        expect([200, 202]).toContain(doc.status);
      }

      // refund 30 at the counter (server-side policy; cash leaves the same drawer)
      const [drawer] = await q(
        `SELECT "accountId" FROM treasury_movements WHERE source_key = $1`,
        [`payment:${payment.id}:collect`],
      );
      await post(recep.token, '/refunds', {
        treasuryAccountId: drawer.accountId,
        paymentId: payment.id,
        amount: 30,
        reason: 'overcharged',
        idempotencyKey: k(),
      }).expect(201);

      const live = body(await get(recep.token, '/treasury/cash-shifts/current').expect(200));
      expect(live.shift.cashIn).toBe(200);
      expect(live.shift.cashOut).toBe(30);
      expect(live.shift.expectedAmount).toBe(670);

      // a short count needs a note; the client never sends the expected amount
      const noNote = await closeShift(recep.token, shift.id, { countedAmount: '660.00' }).expect(422);
      expect(codeOf(noNote)).toBe('REASON_REQUIRED');
      const closed = body(
        await closeShift(recep.token, shift.id, {
          countedAmount: '660.00',
          note: 'short 10',
          expectedAmount: 660, // an extra field is rejected or ignored, never trusted
        }).expect((r) => expect([200, 400]).toContain(r.status)),
      );
      const final =
        closed.status === 'CLOSED'
          ? closed
          : body(
              await closeShift(recep.token, shift.id, {
                countedAmount: '660.00',
                note: 'short 10',
              }).expect(200),
            );
      expect(final.expectedAmount).toBe(670);
      expect(final.difference).toBe(-10);
      expect(final.closedByUserId).toBe(recep.userId);

      // the owner sees the shift with each movement and who recorded it
      const detail = body(await get(owner.token, `/treasury/cash-shifts/${shift.id}`).expect(200));
      expect(detail.movements).toHaveLength(2);
      expect(
        detail.movements.map((m: { category: string; recordedByUserId: string }) => [
          m.category,
          m.recordedByUserId,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['PATIENT_COLLECTION', recep.userId],
          ['PATIENT_REFUND', recep.userId],
        ]),
      );
      expect(detail.history.map((h: { toStatus: string }) => h.toStatus)).toEqual(['OPEN', 'CLOSED']);

      // and the shift is on the clinic activity log
      const [{ n }] = await q(
        `SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND action IN ('finance.cash_shift.opened','finance.cash_shift.closed')`,
        [shift.id],
      );
      expect(n).toBe(2);
    });
  });

  describe('receptionist payment access', () => {
    it('reads payments, refunds, transactions and invoices', async () => {
      for (const path of ['/payments', '/refunds', '/transactions', '/invoices']) {
        await get(recep.token, path).expect(200);
      }
    });

    it('cannot create or alter payments, invoices, settlements or payment settings (403)', async () => {
      const invoiceId = await issuedInvoice(10);
      await post(recep.token, '/payments', { amount: 1 }).expect(403);
      await post(recep.token, '/invoices', { items: [] }).expect(403);
      await post(recep.token, `/invoices/${invoiceId}/void`, { reason: 'x' }, k()).expect(403);
      await post(recep.token, `/invoices/${invoiceId}/document/regenerate`).expect(403);
      await post(recep.token, '/payments/merchant-account/submit', {}).expect(403);
      await get(recep.token, '/settlements').expect(403);
      await get(recep.token, '/payments/merchant-account').expect(404);
      await get(owner.token, '/payments/merchant-account').expect(200);
    });

    it('a refund of a payment that is not refundable is refused by the backend, whatever the UI shows', async () => {
      const [p] = await q(
        `INSERT INTO payments ("tenantId","branchId", amount, refunded_amount, platform_fee, status, purpose, currency, gateway, created_at)
         VALUES ($1,$2,50,0,0,'PENDING','BOOKING','SAR','counter', now()) RETURNING id`,
        [owner.tenantId, branchA],
      );
      const res = await post(recep.token, '/refunds', { paymentId: p.id, amount: 10 });
      expect(res.status).toBe(422);
      const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM refunds WHERE "paymentId" = $1`, [p.id]);
      expect(n).toBe(0);
      // another clinic's payment is not found at all
      const [fp] = await q(
        `INSERT INTO payments ("tenantId", amount, refunded_amount, platform_fee, status, purpose, currency, gateway, created_at)
         VALUES ($1,50,0,0,'PAID','BOOKING','SAR','counter', now()) RETURNING id`.replace(
          'currency, gateway, created_at)',
          'currency, gateway, created_at, paid_at)',
        ).replace("'counter', now())", "'counter', now(), now())"),
        [foreign.tenantId],
      );
      await post(recep.token, '/refunds', { paymentId: fp.id, amount: 10 }).expect(404);
    });
  });

  describe('shift permissions and isolation', () => {
    it('a receptionist cannot see, list or close a colleague’s shift; cannot read shift reports of others', async () => {
      const theirs = body(await openShift(recepB.token, boxB, '10').expect(201));
      await get(recep.token, `/treasury/cash-shifts/${theirs.id}`).expect(404);
      const mine = body(await get(recep.token, '/treasury/cash-shifts?limit=100').expect(200));
      expect(mine.data.some((s: { id: string }) => s.id === theirs.id)).toBe(false);
      // same branch colleague: visible to nobody but the opener among receptionists; closing is 403/404
      const sameBranch = body(await openShift(recep2.token, boxA, '5').expect(201));
      const res = await closeShift(recep.token, sameBranch.id, { countedAmount: '5' });
      expect([403, 404]).toContain(res.status);
      // a receptionist cannot open on another branch's box
      await openShift(recep.token, boxB, '0').expect(404);
    });

    it('the owner sees every shift, its duration and opener, and may close one on behalf (flagged)', async () => {
      const s = body(await openShift(recep.token, boxA, '75.00').expect(201));
      const list = body(await get(owner.token, '/treasury/cash-shifts?status=OPEN').expect(200));
      const row = list.data.find((x: { id: string }) => x.id === s.id);
      expect(row.openedByUserId).toBe(recep.userId);
      expect(row.durationMinutes).toBeGreaterThanOrEqual(0);
      const closed = body(await closeShift(owner.token, s.id, { countedAmount: '75.00' }).expect(200));
      expect(closed.closedOnBehalf).toBe(true);
    });

    it('one open shift per cash box; an opening balance needs an Idempotency-Key and a valid amount', async () => {
      await openShift(recep.token, boxA, '1').expect(201);
      const dup = await openShift(recep2.token, boxA, '1').expect(409);
      expect(codeOf(dup)).toBe('CASH_SHIFT_ALREADY_OPEN');
      await post(recep2.token, '/treasury/cash-shifts', { accountId: boxA, openingAmount: '1' }).expect(400);
      await openShift(recepB.token, boxB, '-5').expect(400);
      await openShift(recepB.token, boxB, '1.234').expect(400);
    });

    it('another clinic cannot reach this clinic’s cash boxes or shifts', async () => {
      const s = body(await openShift(recep.token, boxA, '3').expect(201));
      await get(foreign.token, `/treasury/cash-shifts/${s.id}`).expect(404);
      await closeShift(foreign.token, s.id, { countedAmount: '3' }).expect(404);
      await openShift(foreign.token, boxB, '0').expect(404);
      const theirs = body(await get(foreign.token, '/treasury/cash-shifts?limit=100').expect(200));
      expect(theirs.data).toEqual([]);
    });
  });
});
