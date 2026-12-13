/**
 * Refunding an invoice by service over HTTP (real app, real PostgreSQL): the
 * refund screen's three routes. Pins partial and full refunds, that a service
 * and money can never be returned twice (including under a real race), that the
 * invoice content never changes, and who may do it.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  cleanupTenant,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { createLimitedActor } from './utils/limited-actor';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { PERMISSION, ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const body = (res: request.Response) => res.body.data ?? res.body;

describe('Invoice refunds by service — real Postgres', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let receptionist: string;
  let nurse: string;

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const get = (tok: string, url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(tok));
  const post = (tok: string, url: string, data: object, key?: string) => {
    const r = http()
      .post(`${API}${url}`)
      .set(...authHeader(tok));
    if (key) r.set('Idempotency-Key', key);
    return r.send(data);
  };

  /** A finalised invoice with these line prices, paid by these card instalments. */
  const makeInvoice = async (prices: number[], instalments: number[]) => {
    const created = body(
      await post(owner.token, '/invoices', {
        items: prices.map((unitPrice, i) => ({
          description: `Service ${i + 1}`,
          quantity: 1,
          unitPrice,
        })),
      }).expect(201),
    );
    const invoiceId: string = created.id;
    await post(owner.token, `/invoices/${invoiceId}/finalize`, {}).expect(200);
    const paymentIds: string[] = [];
    for (const amount of instalments) {
      const paid = body(
        await post(
          owner.token,
          `/invoices/${invoiceId}/payments`,
          { method: 'card', cardType: 'mada', amount: amount.toFixed(2) },
          randomUUID(),
        ).expect(200),
      );
      paymentIds.push(paid.payment.id);
      const [movement] = await db().query(
        `SELECT "accountId" FROM treasury_movements WHERE source_key = $1`,
        [`payment:${paid.payment.id}:collect`],
      );
      receivedInto.set(paid.payment.id, movement.accountId);
    }
    return { invoiceId, paymentIds };
  };

  /** The account each counter payment landed in; its refund must name one. */
  const receivedInto = new Map<string, string>();

  const context = async (paymentId: string, tok = owner.token) =>
    body(
      await get(tok, `/refunds/invoice-context?paymentId=${paymentId}`).expect(
        200,
      ),
    );

  /** Item ids in "Service 1, Service 2, …" order. */
  const itemIds = async (paymentId: string): Promise<string[]> =>
    (await context(paymentId)).items.map((i: { id: string }) => i.id);

  const quote = (paymentId: string, ids: string[], tok = owner.token) =>
    get(
      tok,
      `/refunds/invoice-quote?paymentId=${paymentId}&itemIds=${ids.join(',')}`,
    );

  const refund = (
    paymentId: string,
    ids: string[],
    expectedAmount: number,
    key: string = randomUUID(),
    tok = owner.token,
  ) =>
    post(
      tok,
      '/refunds/invoice',
      {
        paymentId,
        itemIds: ids,
        expectedAmount,
        treasuryAccountId: receivedInto.get(paymentId),
      },
      key,
    );

  const refundRows = (invoiceId: string) =>
    db().query(
      `SELECT r.id, r.amount::float AS amount, r.status, r."invoiceId", r."paymentId"
         FROM refunds r JOIN payments p ON p.id = r."paymentId"
        WHERE p."invoiceId" = $1 ORDER BY r.created_at, r.idempotency_key`,
      [invoiceId],
    );

  /** What must never change: the invoice as issued, and its lines. */
  const original = async (invoiceId: string) => ({
    invoice: await db().query(
      `SELECT invoice_number, currency, total_amount, subtotal_amount, discount_amount,
              issued_at, snapshot, "customerId", "appointmentId"
         FROM invoices WHERE id = $1`,
      [invoiceId],
    ),
    items: await db().query(
      `SELECT id, description, quantity, unit_price, total_price
         FROM invoice_items WHERE "invoiceId" = $1 ORDER BY id`,
      [invoiceId],
    ),
  });

  async function staffToken(role: string, label: string): Promise<string> {
    const user = await db()
      .getRepository(User)
      .save(
        db()
          .getRepository(User)
          .create({
            tenant: { id: owner.tenantId } as Tenant,
            email: `${label}-${randomUUID().slice(0, 8)}@example.test`,
            full_name: label,
            is_active: true,
          }),
      );
    await grantSystemRole(e2e, user.id, role);
    return e2e.jwt.signAsync(
      { sub: user.id, tenantId: owner.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
  }

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'ir-owner');
    foreign = await createOwnerFixture(e2e, 'ir-foreign');
    receptionist = await staffToken(ROLE.RECEPTIONIST, 'recept');
    // refunds.manage is held by owner, manager and (front desk) receptionist only.
    nurse = await staffToken(ROLE.NURSE, 'nurse');
  }, 180_000);

  afterAll(async () => {
    // The owner tenant holds append-only ledger rows, so it is left in place.
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  });

  it('shows the invoice, its services and what can still be refunded', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100, 200], [300]);
    const ctx = await context(paymentIds[0]);
    expect(ctx).toMatchObject({
      available: true,
      invoice: { id: invoiceId, total: 300, paid: 300 },
      totals: { invoiceTotal: 300, paid: 300, refunded: 0, refundable: 300 },
      history: [],
    });
    expect(
      ctx.items.map((i: any) => [i.description, i.refundableAmount, i.status]),
    ).toEqual([
      ['Service 1', 100, 'AVAILABLE'],
      ['Service 2', 200, 'AVAILABLE'],
    ]);
  });

  it('names the patient of a hand-made invoice from its customer', async () => {
    const [customer] = await db().query(
      `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1, 'Hand Made', '+966500009999') RETURNING id`,
      [owner.tenantId],
    );
    const { invoiceId, paymentIds } = await makeInvoice([100], [100]);
    await db().query(`UPDATE invoices SET "customerId" = $2 WHERE id = $1`, [
      invoiceId,
      customer.id,
    ]);
    expect((await context(paymentIds[0])).invoice.patient.name).toBe(
      'Hand Made',
    );
  });

  it('partial then full refund: records linked refunds, refuses a service twice, leaves the invoice content intact', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100, 200, 50], [350]);
    const [pay] = paymentIds;
    const [s1, s2, s3] = await itemIds(pay);
    const before = await original(invoiceId);

    expect(body(await quote(pay, [s2]).expect(200))).toMatchObject({
      amount: 200,
      capped: false,
      lines: [{ invoiceItemId: s2, amount: 200 }],
      legs: [{ paymentId: pay, amount: 200, channel: 'COUNTER' }],
    });
    // A quote writes nothing.
    expect(await refundRows(invoiceId)).toHaveLength(0);

    const first = body(await refund(pay, [s2], 200).expect(201));
    expect(first).toMatchObject({
      invoiceId,
      amount: 200,
      status: 'SUCCEEDED',
      replay: false,
    });
    expect(first.refunds[0].items).toEqual([
      { invoiceItemId: s2, amount: 200 },
    ]);
    expect(await refundRows(invoiceId)).toEqual([
      expect.objectContaining({
        amount: 200,
        status: 'SUCCEEDED',
        invoiceId,
        paymentId: pay,
      }),
    ]);

    // The same service again — alone or with others — is refused.
    for (const ids of [[s2], [s1, s2]]) {
      const again = await refund(pay, ids, 200).expect(409);
      expect(JSON.stringify(again.body)).toContain(
        'REFUND_ITEM_ALREADY_REFUNDED',
      );
      await quote(pay, ids).expect(409);
    }

    const mid = await context(pay);
    expect(mid.totals).toMatchObject({ refunded: 200, refundable: 150 });
    expect(mid.items.map((i: any) => i.status)).toEqual([
      'AVAILABLE',
      'REFUNDED',
      'AVAILABLE',
    ]);
    expect(mid.history[0]).toMatchObject({
      amount: 200,
      services: ['Service 2'],
    });

    const rest = body(await refund(pay, [s1, s3], 150).expect(201));
    expect(rest).toMatchObject({ amount: 150, status: 'SUCCEEDED' });

    const end = await context(pay);
    expect(end.totals).toMatchObject({ refunded: 350, refundable: 0 });
    expect(end.invoice.paymentStatus).toBe('REFUNDED');
    await refund(pay, [s1], 100).expect(409);

    expect(await original(invoiceId)).toEqual(before);
    const [payment] = await db().query(
      `SELECT status, amount::float AS amount, refunded_amount::float AS refunded FROM payments WHERE id = $1`,
      [pay],
    );
    expect(payment).toEqual({ status: 'REFUNDED', amount: 350, refunded: 350 });
  });

  it('computes the amount itself: a tampered or stale amount refunds nothing', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100, 200], [300]);
    const [s1] = await itemIds(paymentIds[0]);
    for (const wrong of [1, 100.01, 300]) {
      const res = await refund(paymentIds[0], [s1], wrong).expect(409);
      expect(JSON.stringify(res.body)).toContain('REFUND_QUOTE_CHANGED');
    }
    expect(await refundRows(invoiceId)).toHaveLength(0);
  });

  it('is idempotent per key: a retry replays, another request on the same key is refused', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100, 200], [300]);
    const [pay] = paymentIds;
    const [s1, s2] = await itemIds(pay);

    await post(owner.token, '/refunds/invoice', {
      paymentId: pay,
      itemIds: [s1],
      expectedAmount: 100,
    }).expect(400); // no key

    const a = body(await refund(pay, [s1], 100, 'attempt-1').expect(201));
    const b = body(await refund(pay, [s1], 100, 'attempt-1').expect(201));
    expect(b.replay).toBe(true);
    expect(b.refunds.map((r: any) => r.id)).toEqual(
      a.refunds.map((r: any) => r.id),
    );
    await refund(pay, [s2], 200, 'attempt-1').expect(409);
    expect(await refundRows(invoiceId)).toHaveLength(1);
  });

  it('under a real race one request wins and the service is returned once', async () => {
    for (const sameKey of [false, true]) {
      const { invoiceId, paymentIds } = await makeInvoice([100, 200], [300]);
      const [pay] = paymentIds;
      const [s1] = await itemIds(pay);
      const key = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          refund(pay, [s1], 100, sameKey ? key : randomUUID()),
        ),
      );
      const statuses = results.map((r) => r.status);
      if (sameKey) {
        expect(statuses.every((s) => s === 201)).toBe(true);
      } else {
        expect(statuses.filter((s) => s === 201)).toHaveLength(1);
        expect(statuses.filter((s) => s === 409)).toHaveLength(4);
      }
      const rows = await refundRows(invoiceId);
      expect(rows).toHaveLength(1);
      expect(rows[0].amount).toBe(100);
    }
  });

  it('refunds an invoice paid in instalments from each payment that holds the money', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100, 200], [150, 150]);
    const [first, second] = paymentIds;
    const ids = await itemIds(second);

    const q = body(await quote(second, ids).expect(200));
    // The payment the screen was opened from is drawn on first.
    expect(q.legs.map((l: any) => [l.paymentId, l.amount])).toEqual([
      [second, 150],
      [first, 150],
    ]);

    const res = body(await refund(second, ids, 300).expect(201));
    expect(res).toMatchObject({ amount: 300, status: 'SUCCEEDED' });
    expect(res.refunds).toHaveLength(2);
    const rows = await refundRows(invoiceId);
    expect(rows.every((r: any) => r.invoiceId === invoiceId)).toBe(true);
    expect((await context(first)).totals.refundable).toBe(0);
  });

  it('never returns more than was collected on a part-paid invoice', async () => {
    const { paymentIds } = await makeInvoice([100, 200], [150]);
    const [pay] = paymentIds;
    const ids = await itemIds(pay);
    expect(body(await quote(pay, ids).expect(200))).toMatchObject({
      amount: 150,
      selectedAmount: 300,
      capped: true,
    });
    await refund(pay, ids, 300).expect(409);
    expect(body(await refund(pay, ids, 150).expect(201))).toMatchObject({
      amount: 150,
    });
    const after = await context(pay);
    expect(after.totals.refundable).toBe(0);
    expect(after.items.map((i: any) => i.refundedAmount)).toEqual([100, 50]);
  });

  it('counts an earlier amount-only refund against what is left', async () => {
    const { paymentIds } = await makeInvoice([100, 200], [300]);
    const [pay] = paymentIds;
    const [s1, s2] = await itemIds(pay);
    await post(owner.token, '/refunds', {
      paymentId: pay,
      amount: 250,
      treasuryAccountId: receivedInto.get(pay),
      idempotencyKey: randomUUID(),
    }).expect(
      201,
    );

    const ctx = await context(pay);
    expect(ctx.totals).toMatchObject({
      refunded: 250,
      refundable: 50,
      unattributedRefunded: 250,
    });
    expect(body(await quote(pay, [s1, s2]).expect(200))).toMatchObject({
      amount: 50,
      capped: true,
    });
    // And the amount-only route cannot take what an invoice refund already took.
    await refund(pay, [s1], 50).expect(201);
    await post(owner.token, '/refunds', {
      paymentId: pay,
      amount: 1,
      treasuryAccountId: receivedInto.get(pay),
      idempotencyKey: randomUUID(),
    }).expect(
      422,
    );
  });

  it('splits a lower invoice total over the lines so a full refund is exact', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100, 100, 100], []);
    await db().query(
      `UPDATE invoices SET total_amount = 250, subtotal_amount = 300, discount_amount = 50 WHERE id = $1`,
      [invoiceId],
    );
    const paid = body(
      await post(
        owner.token,
        `/invoices/${invoiceId}/payments`,
        { method: 'card', cardType: 'visa', amount: '250.00' },
        randomUUID(),
      ).expect(200),
    );
    const pay = paid.payment.id;
    const [movement] = await db().query(
      `SELECT "accountId" FROM treasury_movements WHERE source_key = $1`,
      [`payment:${pay}:collect`],
    );
    receivedInto.set(pay, movement.accountId);
    const ids = await itemIds(pay);
    expect(body(await refund(pay, ids, 250).expect(201))).toMatchObject({
      amount: 250,
    });
    expect((await context(pay)).invoice.paymentStatus).toBe('REFUNDED');
  });

  it('is refused without refunds.manage, anonymously, and for another clinic', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100], [100]);
    const [pay] = paymentIds;
    const [s1] = await itemIds(pay);

    await http()
      .get(`${API}/refunds/invoice-context?paymentId=${pay}`)
      .expect(401);
    await get(nurse, `/refunds/invoice-context?paymentId=${pay}`).expect(403);
    await quote(pay, [s1], nurse).expect(403);
    await refund(pay, [s1], 100, randomUUID(), nurse).expect(403);
    // The front desk holds refunds.manage (CashRegisterShifts1730191300000): the guard lets
    // the receptionist through to the refund context; the business rules still apply.
    await get(receptionist, `/refunds/invoice-context?paymentId=${pay}`).expect(
      200,
    );

    await get(
      foreign.token,
      `/refunds/invoice-context?paymentId=${pay}`,
    ).expect(404);
    await quote(pay, [s1], foreign.token).expect(404);
    await refund(pay, [s1], 100, randomUUID(), foreign.token).expect(404);

    // A line of another invoice cannot ride along.
    const other = await makeInvoice([40], [40]);
    const [alien] = await itemIds(other.paymentIds[0]);
    await refund(pay, [alien], 40).expect(422);
    await refund(pay, [s1, alien], 140).expect(422);

    expect(await refundRows(invoiceId)).toHaveLength(0);
  });

  it('keeps a branch-restricted user to their own branch', async () => {
    const { invoiceId, paymentIds } = await makeInvoice([100], [100]);
    const [pay] = paymentIds;
    const branch = await db()
      .getRepository(Branch)
      .save(
        db()
          .getRepository(Branch)
          .create({
            tenant: { id: owner.tenantId } as Tenant,
            name: 'Refund Branch',
            timezone: 'UTC',
            is_active: true,
          }),
      );
    const actor = await createLimitedActor(
      e2e,
      owner.tenantId,
      [PERMISSION.REFUNDS_MANAGE, PERMISSION.BRANCHES_UPDATE_OWN],
      'ir-branch',
    );
    await db()
      .getRepository(BranchUser)
      .save({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branch.id } as Branch,
        user: { id: actor.userId } as User,
      });

    // The invoice has no branch: only a clinic-wide caller reaches it.
    await get(actor.token, `/refunds/invoice-context?paymentId=${pay}`).expect(
      404,
    );
    await db().query(`UPDATE invoices SET "branchId" = $2 WHERE id = $1`, [
      invoiceId,
      branch.id,
    ]);
    await db().query(`UPDATE payments SET "branchId" = $2 WHERE id = $1`, [
      pay,
      branch.id,
    ]);
    await get(actor.token, `/refunds/invoice-context?paymentId=${pay}`).expect(
      200,
    );
  });

  it('holds a service while its refund is pending and releases it if that refund fails', async () => {
    const { paymentIds } = await makeInvoice([100], [100]);
    const [pay] = paymentIds;
    const [s1] = await itemIds(pay);
    const done = body(await refund(pay, [s1], 100).expect(201));
    // An asynchronous gateway (Tap) leaves the row PENDING until it decides.
    const setStatus = (status: string) =>
      db().query(`UPDATE refunds SET status = $2 WHERE id = $1`, [
        done.refunds[0].id,
        status,
      ]);
    await db().query(
      `UPDATE payments SET status = 'PAID', refunded_amount = 0 WHERE id = $1`,
      [pay],
    );

    await setStatus('PENDING');
    expect((await context(pay)).items[0].status).toBe('REFUNDED');
    await refund(pay, [s1], 100).expect(409);

    await setStatus('FAILED');
    expect((await context(pay)).items[0]).toMatchObject({
      status: 'AVAILABLE',
      refundableAmount: 100,
    });
  });

  it('says so when a payment has no invoice', async () => {
    const [p] = await db().query(
      `INSERT INTO payments ("tenantId", amount, status, purpose, currency, paid_at, platform_fee)
       VALUES ($1, 80, 'PAID', 'MANUAL', 'SAR', now(), 0) RETURNING id`,
      [owner.tenantId],
    );
    expect(await context(p.id)).toMatchObject({
      available: false,
      unavailableReason: 'NO_INVOICE',
      items: [],
    });
    await refund(p.id, [randomUUID()], 80).expect(422);
  });
});
