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
 *  - Every cash outflow of a shift (refund, expense, doctor payout, transfer, deposit) and
 *    nothing electronic; totals = lines = movements; the variance reasons and their approval.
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
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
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

  describe('every cash movement of a shift, the reconciliation and the variance reasons', () => {
    type Line = { category: string; amount: number; count: number };
    type Movement = {
      id: string;
      direction: 'IN' | 'OUT';
      amount: number;
      category: string;
    };
    let bank = '';
    let cat = '';
    const day = () => new Date().toISOString().slice(0, 10); // the branch is in UTC
    const daysAgo = (n: number) =>
      new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const cents = (n: number) => Math.round(n * 100);
    const sum = (xs: Array<{ amount: number }>) =>
      xs.reduce((s, x) => s + cents(x.amount), 0) / 100;
    const detailOf = async (id: string, tok = owner.token) =>
      body(await get(tok, `/treasury/cash-shifts/${id}`).expect(200));
    const pay = async (b: Record<string, unknown>) => {
      const invoiceId = await issuedInvoice(Number(b.amount));
      await post(owner.token, `/invoices/${invoiceId}/payments`, b, k()).expect(
        200,
      );
      const [p] = await q(`SELECT id FROM payments WHERE "invoiceId" = $1`, [
        invoiceId,
      ]);
      return p.id as string;
    };
    const expense = (
      method: string,
      amount: string,
      paidOn: string,
      account: string,
    ) =>
      post(
        owner.token,
        '/expenses',
        {
          categoryId: cat,
          amount,
          incurredOn: paidOn,
          payee: 'Supplier',
          branchId: branchA,
          payNow: { method, paidOn, treasuryAccountId: account },
        },
        k(),
      ).expect(200);
    const transfer = (
      from: string,
      to: string,
      amount: string,
      occurredOn: string,
      key = k(),
    ) =>
      post(
        owner.token,
        '/treasury/transfers',
        { fromAccountId: from, toAccountId: to, amount, occurredOn },
        key,
      ).expect(200);
    const approve = (tok: string, id: string, b: object = {}) =>
      post(tok, `/treasury/cash-shifts/${id}/variance/approve`, b, k());
    const reject = (tok: string, id: string, b: object = {}) =>
      post(tok, `/treasury/cash-shifts/${id}/variance/reject`, b, k());
    const record = (tok: string, id: string, reasons: object[]) =>
      post(
        tok,
        `/treasury/cash-shifts/${id}/variance-reasons`,
        { reasons },
        k(),
      );
    /** The displayed lines, the totals, the formula and the list of movements must all agree. */
    const assertReconciled = (d: {
      openingAmount: number;
      cashIn: number;
      cashOut: number;
      expectedAmount: number;
      cashInItems: Line[];
      cashOutItems: Line[];
      movements: Movement[];
      movementCount: number;
    }) => {
      expect(sum(d.cashInItems)).toBe(d.cashIn);
      expect(sum(d.cashOutItems)).toBe(d.cashOut);
      expect(sum(d.movements.filter((m) => m.direction === 'IN'))).toBe(
        d.cashIn,
      );
      expect(sum(d.movements.filter((m) => m.direction === 'OUT'))).toBe(
        d.cashOut,
      );
      expect(cents(d.expectedAmount)).toBe(
        cents(d.openingAmount) + cents(d.cashIn) - cents(d.cashOut),
      );
      expect(new Set(d.movements.map((m) => m.id)).size).toBe(
        d.movements.length,
      );
      expect(d.movements).toHaveLength(d.movementCount);
    };

    beforeAll(async () => {
      bank = body(
        await post(owner.token, '/treasury/accounts', {
          name: 'Shift bank',
          currency: 'SAR',
        }).expect(201),
      ).id;
      const cats = body(
        await get(owner.token, '/expenses/categories').expect(200),
      );
      cat = (cats.data ?? cats)[0].id;
      await q(
        `UPDATE tenant_finance_settings SET compensation_tracking_started_at = '2020-01-01T00:00:00Z' WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
    });

    it('cash out = cash refunds + cash expenses + doctor payouts + transfers and deposits; electronic money never touches the shift', async () => {
      const shift = body(
        await openShift(recep.token, boxA, '1000.00').expect(201),
      );
      const cashPayment = await pay({
        method: 'cash',
        amount: '800.00',
        amountReceived: '800.00',
        branchId: branchA,
      });
      const cardPayment = await pay({
        method: 'card',
        cardType: 'mada',
        amount: '300.00',
      });
      // a bank transfer is only ever one line of a split payment
      await post(
        owner.token,
        `/invoices/${await issuedInvoice(350)}/payments`,
        {
          payments: [
            { method: 'bank_transfer', amount: '250.00' },
            { method: 'card', cardType: 'visa', amount: '100.00' },
          ],
        },
        k(),
      ).expect(200);

      await post(owner.token, '/refunds', {
        paymentId: cashPayment,
        amount: 50,
        treasuryAccountId: boxA,
        idempotencyKey: k(),
      }).expect(201);
      await post(owner.token, '/refunds', {
        paymentId: cardPayment,
        amount: 40,
        treasuryAccountId: bank,
        idempotencyKey: k(),
      }).expect(201);
      // cash paid back by bank transfer: the drawer gives nothing out
      await post(owner.token, '/refunds', {
        paymentId: cashPayment,
        amount: 15,
        treasuryAccountId: bank,
        idempotencyKey: k(),
      }).expect(201);
      await expense('cash', '70.00', day(), boxA);
      await expense('card', '90.00', day(), bank);
      await expense('bank_transfer', '35.00', day(), bank);
      const doctor = await makeStaff(owner.tenantId, ROLE.DOCTOR, 'paid-doc');
      const profiles = e2e.dataSource.getRepository(StaffProfile);
      const { id: staffId } = await profiles.save(
        profiles.create({
          public_slug: `stf-${randomUUID().slice(0, 8)}`,
          tenant: { id: owner.tenantId } as Tenant,
          user: { id: doctor.userId } as User,
          is_available_for_booking: true,
        }),
      );
      const payout = async (account: string, amount: string) => {
        const req = body(
          await post(
            owner.token,
            '/compensation/payouts',
            {
              staffId,
              amount,
              treasuryAccountId: account,
              isAdvance: true,
              note: 'advance',
            },
            k(),
          ).expect(200),
        );
        // requesting moves nothing; only the execution does
        await post(
          owner.token,
          `/compensation/payouts/${req.id}/execute`,
          {},
          k(),
        ).expect(200);
      };
      await payout(boxA, '120.00');
      await payout(bank, '130.00');
      await transfer(boxA, bank, '200.00', day()); // a deposit
      await transfer(boxA, boxB, '25.00', day()); // to another drawer

      const d = await detailOf(shift.id);
      expect(d.cashInItems).toEqual([
        { category: 'PATIENT_COLLECTION', amount: 800, count: 1 },
      ]);
      expect(d.cashOutItems).toEqual([
        { category: 'PATIENT_REFUND', amount: 50, count: 1 },
        { category: 'EXPENSE_PAYMENT', amount: 70, count: 1 },
        { category: 'COMPENSATION_PAYOUT', amount: 120, count: 1 },
        { category: 'TRANSFER', amount: 225, count: 2 },
      ]);
      expect([d.cashIn, d.cashOut, d.expectedAmount]).toEqual([800, 465, 1335]);
      expect(d.movementsTruncated).toBe(false);
      assertReconciled(d);

      // the daily cash close reads the same ledger: the same cash out of the drawer, by the same reasons
      const closePreview = body(
        await get(
          owner.token,
          `/treasury/cash-closings/preview?accountId=${boxA}&businessDate=${day()}`,
        ).expect(200),
      );
      for (const line of d.cashOutItems as Line[]) {
        const daily = (closePreview.cashOutItems as Line[]).find(
          (l) => l.category === line.category,
        );
        expect(daily?.amount).toBeGreaterThanOrEqual(line.amount);
      }

      // balanced: no reasons, nothing to approve
      const closed = body(
        await closeShift(recep.token, shift.id, {
          countedAmount: '1335.00',
        }).expect(200),
      );
      expect([closed.difference, closed.varianceStatus]).toEqual([0, 'NONE']);
      const after = await detailOf(shift.id);
      expect(after.varianceReasons).toEqual([]);
      assertReconciled(after);
      expect(codeOf(await approve(owner.token, shift.id).expect(409))).toBe(
        'INVALID_STATE',
      );
    });

    it('a shift shows what it collected per method with its total; mixed and partial payments count once, in one shift only', async () => {
      const amounts = (s: { collections: Array<{ method: string; amount: number }> }) =>
        s.collections.map((c) => [c.method, c.amount]);
      const payOn = (invoiceId: string, b: object) =>
        post(owner.token, `/invoices/${invoiceId}/payments`, b, k()).expect(200);

      const first = body(await openShift(recep.token, boxA, '0').expect(201));
      expect(amounts(first)).toEqual([['cash', 0], ['card', 0], ['bank_transfer', 0]]);
      expect(first.collectedTotal).toBe(0);

      // Mixed payment; then a partial card payment whose remainder is paid in cash.
      await payOn(await issuedInvoice(500), {
        payments: [
          { method: 'cash', amount: '200.00', amountReceived: '200.00', branchId: branchA },
          { method: 'card', cardType: 'visa', amount: '250.25' },
          { method: 'bank_transfer', amount: '49.75' },
        ],
      });
      const partial = await issuedInvoice(100);
      await payOn(partial, { method: 'card', cardType: 'mada', amount: '40.00', branchId: branchA });
      await payOn(partial, { method: 'cash', amount: '60.00', amountReceived: '60.00', branchId: branchA });
      // Another branch's card money is not this register's.
      await payOn(await issuedInvoice(77), { method: 'card', cardType: 'mada', amount: '77.00', branchId: branchB });

      const d = await detailOf(first.id);
      expect(amounts(d)).toEqual([['cash', 260], ['card', 290.25], ['bank_transfer', 49.75]]);
      expect(d.collectedTotal).toBe(600);
      // Cash is the only part of the expected balance.
      expect([d.cashIn, d.expectedAmount]).toEqual([260, 260]);
      assertReconciled(d);

      const closed = body(await closeShift(recep.token, first.id, { countedAmount: '260.00' }).expect(200));
      expect(closed.collectedTotal).toBe(600);

      // The next shift of the same drawer starts from nothing, and the closed one no longer moves.
      const second = body(await openShift(recep2.token, boxA, '260.00').expect(201));
      await payOn(await issuedInvoice(15), { method: 'card', cardType: 'mada', amount: '15.00', branchId: branchA });
      const list = body(await get(owner.token, '/treasury/cash-shifts?limit=100').expect(200)).data;
      const of = (id: string) => list.find((s: { id: string }) => s.id === id);
      expect([of(first.id).collectedTotal, of(second.id).collectedTotal]).toEqual([600, 15]);
      expect(amounts(of(second.id))).toEqual([['cash', 0], ['card', 15], ['bank_transfer', 0]]);

      // A refund is cash out, not a smaller collection.
      const [cardPay] = await q(`SELECT id FROM payments WHERE "invoiceId" = $1 AND payment_method = 'card'`, [partial]);
      await post(owner.token, '/refunds', { paymentId: cardPay.id, amount: 10, treasuryAccountId: bank, idempotencyKey: k() }).expect(201);
      const mine = body(await get(recep2.token, '/treasury/cash-shifts/current').expect(200)).shift;
      expect([mine.collectedTotal, mine.cashOut]).toEqual([15, 0]);
    });

    it('an expense or a deposit dated before the shift opened is not its cash out (it left the drawer before the opening count); it stays on its own day', async () => {
      const shift = body(
        await openShift(recep.token, boxA, '500.00').expect(201),
      );
      await expense('cash', '60.00', daysAgo(1), boxA);
      await transfer(boxA, bank, '45.00', daysAgo(2));
      await expense('cash', '10.00', day(), boxA);
      const d = await detailOf(shift.id);
      expect([d.cashOut, d.expectedAmount]).toEqual([10, 490]);
      assertReconciled(d);
      const yesterday = body(
        await get(
          owner.token,
          `/treasury/cash-closings/preview?accountId=${boxA}&businessDate=${daysAgo(1)}`,
        ).expect(200),
      );
      expect(yesterday.cashOut).toBe(60);
      const closed = body(
        await closeShift(recep.token, shift.id, {
          countedAmount: '490.00',
        }).expect(200),
      );
      expect(closed.difference).toBe(0);
    });

    it('a replayed refund, deposit or close counts once', async () => {
      const shift = body(
        await openShift(recep.token, boxA, '100.00').expect(201),
      );
      const payment = await pay({
        method: 'cash',
        amount: '90.00',
        amountReceived: '90.00',
        branchId: branchA,
      });
      const refund = {
        paymentId: payment,
        amount: 20,
        treasuryAccountId: boxA,
        idempotencyKey: k(),
      };
      await post(owner.token, '/refunds', refund).expect(201);
      await post(owner.token, '/refunds', refund);
      const key = k();
      await transfer(boxA, bank, '30.00', day(), key);
      await transfer(boxA, bank, '30.00', day(), key);
      const d = await detailOf(shift.id);
      expect([
        d.cashIn,
        d.cashOut,
        d.expectedAmount,
        d.movements.length,
      ]).toEqual([90, 50, 140, 3]);
      assertReconciled(d);
      const closeKey = k();
      const b = {
        countedAmount: '135.00',
        reasons: [{ amount: '5.00', reason: 'coins missing' }],
      };
      await closeShift(recep.token, shift.id, b, closeKey).expect(200);
      expect(
        body(await closeShift(recep.token, shift.id, b, closeKey).expect(200))
          .replay,
      ).toBe(true);
      expect((await detailOf(shift.id)).varianceReasons).toHaveLength(1);
    });

    it('a shift with no movements: zero in and out, no lines, the opening is the expected balance', async () => {
      const shift = body(await openShift(recep.token, boxA, '0').expect(201));
      const d = await detailOf(shift.id);
      expect([d.cashIn, d.cashOut, d.expectedAmount]).toEqual([0, 0, 0]);
      expect([
        d.cashInItems,
        d.cashOutItems,
        d.movements,
        d.varianceReasons,
      ]).toEqual([[], [], [], []]);
      const closed = body(
        await closeShift(recep.token, shift.id, { countedAmount: '0' }).expect(
          200,
        ),
      );
      expect([closed.difference, closed.varianceStatus]).toEqual([0, 'NONE']);
    });

    it('a shortage: each reason has its amount, they must add up to the server’s variance, and the owner approves', async () => {
      const shift = body(
        await openShift(recep.token, boxA, '500.00').expect(201),
      );
      const short = (reasons?: object[]) =>
        closeShift(recep.token, shift.id, {
          countedAmount: '450.00',
          ...(reasons ? { reasons } : {}),
        });
      const none = await short().expect(422);
      expect(codeOf(none)).toBe('REASON_REQUIRED');
      expect(body(none).context).toMatchObject({
        expected: 500,
        difference: -50,
      });
      const partial = await short([
        { amount: '20.00', reason: 'wrong change' },
      ]).expect(422);
      expect(codeOf(partial)).toBe('CASH_SHIFT_REASONS_MISMATCH');
      expect(body(partial).context).toMatchObject({
        difference: -50,
        explained: 20,
      });
      await short([{ amount: '50.01', reason: 'too much' }]).expect(422);
      await short([
        { amount: '0', reason: 'zero line' },
        { amount: '50', reason: 'all of it' },
      ]).expect(400);
      await short([{ amount: '-50', reason: 'negative' }]).expect(400);
      await short([{ amount: '50', reason: '  ' }]).expect((r) =>
        expect([400, 422]).toContain(r.status),
      );
      expect((await detailOf(shift.id)).status).toBe('OPEN'); // nothing was stored by a refused close

      const closed = body(
        await short([
          { amount: '30.50', reason: 'Wrong change given' },
          { amount: '19.50', reason: 'Unrecorded taxi fare' },
        ]).expect(200),
      );
      expect([closed.difference, closed.varianceStatus]).toEqual([
        -50,
        'PENDING',
      ]);

      const before = await q(
        `SELECT COUNT(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
      const d = await detailOf(shift.id, recep.token);
      expect(
        d.varianceReasons.map(
          (r: { amount: number; reason: string; recordedByUserId: string }) => [
            r.amount,
            r.reason,
            r.recordedByUserId,
          ],
        ),
      ).toEqual([
        [30.5, 'Wrong change given', recep.userId],
        [19.5, 'Unrecorded taxi fare', recep.userId],
      ]);

      // permissions: the receptionist, a branch manager and a manager cannot approve or reject; the owner can
      const branchManager = await makeStaff(
        owner.tenantId,
        ROLE.BRANCH_MANAGER,
        'bm',
        branchA,
      );
      const manager = await makeStaff(owner.tenantId, ROLE.MANAGER, 'mgr');
      for (const tok of [recep.token, branchManager.token, manager.token]) {
        await approve(tok, shift.id).expect(403);
        await reject(tok, shift.id, { reason: 'not allowed' }).expect(403);
      }
      await approve(foreign.token, shift.id).expect(404);
      await post(
        owner.token,
        `/treasury/cash-shifts/${shift.id}/variance/approve`,
        {},
      ).expect(400); // no key
      const ok = body(
        await approve(owner.token, shift.id, {
          reason: 'checked the receipts',
        }).expect(200),
      );
      expect([
        ok.varianceStatus,
        ok.varianceDecidedByUserId,
        ok.varianceDecisionReason,
      ]).toEqual(['APPROVED', owner.userId, 'checked the receipts']);
      expect(
        body(await approve(owner.token, shift.id).expect(200)).replay,
      ).toBe(true);
      await reject(owner.token, shift.id, { reason: 'changed my mind' }).expect(
        409,
      );
      await record(recep.token, shift.id, [
        { amount: '50', reason: 'rewriting history' },
      ]).expect(409);
      // an approval posts nothing: the daily close is where a difference reaches the ledger
      expect(
        await q(
          `SELECT COUNT(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`,
          [owner.tenantId],
        ),
      ).toEqual(before);
      expect(
        (await detailOf(shift.id)).history.map(
          (h: { toStatus: string }) => h.toStatus,
        ),
      ).toEqual(['OPEN', 'CLOSED', 'VARIANCE_APPROVED']);
    });

    it('a surplus is explained and rejected; the opener records it again (the rejected reasons are kept), a colleague cannot', async () => {
      const shift = body(
        await openShift(recep.token, boxA, '200.00').expect(201),
      );
      // an older client sends only a note: it explains the whole variance
      const closed = body(
        await closeShift(recep.token, shift.id, {
          countedAmount: '212.00',
          note: 'no idea',
        }).expect(200),
      );
      expect([closed.difference, closed.varianceStatus]).toEqual([
        12,
        'PENDING',
      ]);
      await record(recep.token, shift.id, [
        { amount: '12', reason: 'before a decision' },
      ]).expect(409);
      expect(codeOf(await reject(owner.token, shift.id).expect(422))).toBe(
        'REASON_REQUIRED',
      );
      const rejected = body(
        await reject(owner.token, shift.id, {
          reason: 'Please itemise',
        }).expect(200),
      );
      expect([
        rejected.varianceStatus,
        rejected.varianceDecisionReason,
      ]).toEqual(['REJECTED', 'Please itemise']);
      await approve(owner.token, shift.id).expect(409);

      const lines = [
        { amount: '10.00', reason: 'Patient left change' },
        { amount: '2.00', reason: 'Coins from yesterday' },
      ];
      await record(recep2.token, shift.id, lines).expect((r) =>
        expect([403, 404]).toContain(r.status),
      );
      await record(recep.token, shift.id, [lines[0]]).expect(422);
      const again = body(
        await record(recep.token, shift.id, lines).expect(200),
      );
      expect([
        again.varianceStatus,
        again.varianceRound,
        again.varianceDecisionReason,
      ]).toEqual(['PENDING', 2, null]);
      expect(
        body(await record(recep.token, shift.id, lines).expect(200)).replay,
      ).toBe(true);
      const d = await detailOf(shift.id);
      expect(
        d.varianceReasons.map((r: { round: number; amount: number }) => [
          r.round,
          r.amount,
        ]),
      ).toEqual([
        [1, 12],
        [2, 10],
        [2, 2],
      ]);
      await approve(owner.token, shift.id).expect(200);
    });

    it('nobody approves their own drawer or their own reasons while another approver exists', async () => {
      const second = await makeStaff(
        owner.tenantId,
        ROLE.OWNER,
        'second-owner',
      );
      const shift = body(
        await openShift(owner.token, boxA, '40.00').expect(201),
      );
      await closeShift(owner.token, shift.id, {
        countedAmount: '39.00',
        reasons: [{ amount: '1', reason: 'lost coin' }],
      }).expect(200);
      expect(codeOf(await approve(owner.token, shift.id).expect(403))).toBe(
        'SELF_APPROVAL_NOT_ALLOWED',
      );
      await approve(second.token, shift.id).expect(200);
      await q(`UPDATE users SET is_active = false WHERE id = $1`, [
        second.userId,
      ]);

      // the only approver left may, and it is flagged
      const solo = body(
        await openShift(owner.token, boxA, '40.00').expect(201),
      );
      await closeShift(owner.token, solo.id, {
        countedAmount: '39.00',
        reasons: [{ amount: '1', reason: 'lost coin' }],
      }).expect(200);
      expect(
        body(await approve(owner.token, solo.id).expect(200)).selfApproved,
      ).toBe(true);
      expect((await detailOf(solo.id)).history.at(-1).selfApproval).toBe(true);
    });

    it('an approve racing a reject: one decision', async () => {
      const shift = body(
        await openShift(recep.token, boxA, '10.00').expect(201),
      );
      await closeShift(recep.token, shift.id, {
        countedAmount: '9.00',
        reasons: [{ amount: '1', reason: 'lost coin' }],
      }).expect(200);
      const res = await Promise.all([
        approve(owner.token, shift.id),
        reject(owner.token, shift.id, { reason: 'explain more' }),
      ]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    });
  });
});
