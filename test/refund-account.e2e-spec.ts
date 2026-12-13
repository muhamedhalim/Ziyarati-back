/**
 * "Pay the refund from": a counter refund must name the account it leaves, and
 * that account must actually be debited — over HTTP, real app, real PostgreSQL.
 *
 * Every balance below is read from `treasury_movements` with SQL (balance =
 * Σ IN − Σ OUT, the treasury's own definition), never from the API response. A
 * refund is money going back to the patient, so it takes the account DOWN.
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

describe('Refunds — the "Pay the refund from" account (real Postgres)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let receptionist: string;
  /** Balances measured by the successful scenarios, printed for the report. */
  const report: Array<Record<string, unknown>> = [];

  const sql = (query: string, params: unknown[] = []) =>
    e2e.dataSource.query(query, params);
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

  // ───────────────────────────── database reads ──────────────────────────── //

  const balanceOf = async (accountId: string): Promise<number> => {
    const [row] = await sql(
      `SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0)::float AS b
         FROM treasury_movements WHERE "accountId" = $1`,
      [accountId],
    );
    return row.b;
  };

  /** Everything a refund could touch, for "nothing changed" assertions. */
  const footprint = async (tenantId: string) => {
    const one = (query: string) => sql(query, [tenantId]);
    return {
      balances: await one(
        `SELECT "accountId", SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END)::float AS b
           FROM treasury_movements WHERE "tenantId" = $1 GROUP BY "accountId" ORDER BY "accountId"`,
      ),
      movements: await one(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`,
      ),
      refunds: await one(
        `SELECT count(*)::int AS n FROM refunds WHERE "tenantId" = $1`,
      ),
      refundItems: await one(
        `SELECT count(*)::int AS n FROM refund_items WHERE "tenantId" = $1`,
      ),
      ledger: await one(
        `SELECT count(*)::int AS n FROM transactions WHERE "tenantId" = $1 AND type = 'refund'`,
      ),
      payments: await one(
        `SELECT id, status, refunded_amount::float AS refunded FROM payments
          WHERE "tenantId" = $1 ORDER BY id`,
      ),
      invoices: await one(
        `SELECT id, status, payment_status, paid_amount::float AS paid FROM invoices
          WHERE "tenantId" = $1 ORDER BY id`,
      ),
    };
  };

  const refundsOf = (paymentId: string) =>
    sql(
      `SELECT id, amount::float AS amount, status, treasury_account_id
         FROM refunds WHERE "paymentId" = $1 ORDER BY created_at`,
      [paymentId],
    );
  const refundMovements = (refundId: string) =>
    sql(
      `SELECT "accountId", direction, amount::float AS amount, category, source_key
         FROM treasury_movements WHERE source_type = 'refund' AND source_id = $1`,
      [refundId],
    );
  const refundLedger = (paymentId: string) =>
    sql(
      `SELECT amount::float AS amount, status FROM transactions
        WHERE "paymentId" = $1 AND type = 'refund'`,
      [paymentId],
    );

  // ──────────────────────────────── fixtures ─────────────────────────────── //

  const bankAccount = async (tok = owner.token, extra: object = {}) =>
    body(
      await post(tok, '/treasury/accounts', {
        name: `Bank ${randomUUID().slice(0, 8)}`,
        ...extra,
      }).expect(201),
    ).id as string;

  /** A finalised 500 SAR invoice (200 + 300) paid by card INTO `accountId`. */
  const paidInvoice = async (accountId: string) => {
    const invoiceId: string = body(
      await post(owner.token, '/invoices', {
        items: [
          { description: 'Service A', quantity: 1, unitPrice: 200 },
          { description: 'Service B', quantity: 1, unitPrice: 300 },
        ],
      }).expect(201),
    ).id;
    await post(owner.token, `/invoices/${invoiceId}/finalize`, {}).expect(200);
    const paid = body(
      await post(
        owner.token,
        `/invoices/${invoiceId}/payments`,
        {
          method: 'card',
          cardType: 'mada',
          amount: '500.00',
          treasuryAccountId: accountId,
        },
        randomUUID(),
      ).expect(200),
    );
    const paymentId: string = paid.payment.id;
    const items: Array<{ id: string }> = body(
      await get(
        owner.token,
        `/refunds/invoice-context?paymentId=${paymentId}`,
      ).expect(200),
    ).items;
    return {
      invoiceId,
      paymentId,
      serviceA: items[0].id,
      serviceB: items[1].id,
    };
  };

  /** An account holding exactly 800: 300 opening + the 500 collected into it. */
  const accountWith800 = async () => {
    const accountId = await bankAccount();
    await post(
      owner.token,
      '/treasury/opening-balances',
      { accountId, amount: '300.00' },
      randomUUID(),
    ).expect(200);
    const invoice = await paidInvoice(accountId);
    expect(await balanceOf(accountId)).toBe(800);
    return { accountId, ...invoice };
  };

  /** POST /refunds — the by-amount refund. */
  const refund = (
    paymentId: string,
    amount: number,
    accountId: string | undefined,
    key: string | undefined = randomUUID(),
    tok = owner.token,
  ) =>
    post(tok, '/refunds', {
      paymentId,
      amount,
      treasuryAccountId: accountId,
      idempotencyKey: key,
    });

  /** POST /refunds/invoice — the by-service refund (what the dialog uses). */
  const serviceRefund = (
    paymentId: string,
    itemIds: string[],
    expectedAmount: number,
    accountId: string | undefined,
    key: string = randomUUID(),
    tok = owner.token,
  ) =>
    post(
      tok,
      '/refunds/invoice',
      { paymentId, itemIds, expectedAmount, treasuryAccountId: accountId },
      key,
    );

  async function staffToken(role: string): Promise<string> {
    const users = e2e.dataSource.getRepository(User);
    const user = await users.save(
      users.create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `ra-${randomUUID().slice(0, 8)}@example.test`,
        full_name: role,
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
    owner = await createOwnerFixture(e2e, 'ra-owner');
    foreign = await createOwnerFixture(e2e, 'ra-foreign');
    receptionist = await staffToken(ROLE.RECEPTIONIST);
    // Invoices and bank accounts must agree on the clinic's currency.
    for (const t of [owner, foreign]) {
      // Treasury tracks from the clinic's creation (the database's clock) and a
      // payment is stamped by the app's: keep the two from disagreeing.
      await sql(
        `UPDATE tenants SET created_at = now() - interval '1 day' WHERE id = $1`,
        [t.tenantId],
      );
      await sql(
        `INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1, 'SAR')`,
        [t.tenantId],
      );
    }
  }, 180_000);

  afterAll(async () => {
    console.log(`BALANCES\n${report.map((r) => JSON.stringify(r)).join('\n')}`);
    // The owner tenant holds append-only ledger rows, so it is left in place.
    await cleanupTenant(e2e, foreign.tenantId);
    await e2e.app.close();
  });

  // ─────────────────────────── 1. successful refund ──────────────────────── //

  describe('Test 1 — a successful refund debits the chosen account', () => {
    it('by amount: 800 − 200 = 600, one refund, one movement, one ledger row', async () => {
      const t = await accountWith800();
      const bystander = await accountWith800();
      const before = await balanceOf(t.accountId);

      const res = await refund(t.paymentId, 200, t.accountId).expect(201);

      const after = await balanceOf(t.accountId);
      report.push({ scenario: 'by amount', before, refund: 200, after });
      expect(after).toBe(600);
      expect(await balanceOf(bystander.accountId)).toBe(800);

      const rows = await refundsOf(t.paymentId);
      expect(rows).toEqual([
        {
          id: body(res).id,
          amount: 200,
          status: 'SUCCEEDED',
          treasury_account_id: t.accountId,
        },
      ]);
      expect(await refundMovements(rows[0].id)).toEqual([
        {
          accountId: t.accountId,
          direction: 'OUT',
          amount: 200,
          category: 'PATIENT_REFUND',
          source_key: `refund:${rows[0].id}:paid`,
        },
      ]);
      expect(await refundLedger(t.paymentId)).toEqual([
        { amount: 200, status: 'succeeded' },
      ]);
      const [payment] = await sql(
        `SELECT status, refunded_amount::float AS refunded FROM payments WHERE id = $1`,
        [t.paymentId],
      );
      expect(payment).toEqual({ status: 'PARTIALLY_REFUNDED', refunded: 200 });
      // The treasury screen reports what the ledger holds.
      const list = body(
        await get(owner.token, '/treasury/accounts').expect(200),
      );
      expect(
        (list.data ?? list).find((a: { id: string }) => a.id === t.accountId)
          .balance,
      ).toBe(600);
    });

    it('by service (the dialog path): 800 − 200 = 600 from the chosen account', async () => {
      const t = await accountWith800();
      await serviceRefund(t.paymentId, [t.serviceA], 200, t.accountId).expect(
        201,
      );
      const after = await balanceOf(t.accountId);
      report.push({ scenario: 'by service', before: 800, refund: 200, after });
      expect(after).toBe(600);
      const [row] = await refundsOf(t.paymentId);
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        treasury_account_id: t.accountId,
      });
      expect(await refundMovements(row.id)).toHaveLength(1);
    });

    it('debits the account named, not the one that received the money', async () => {
      const t = await accountWith800();
      const other = await bankAccount();
      await refund(t.paymentId, 200, other).expect(201);
      report.push({
        scenario: 'another account',
        receiving: await balanceOf(t.accountId),
        chosen: await balanceOf(other),
      });
      expect(await balanceOf(t.accountId)).toBe(800);
      expect(await balanceOf(other)).toBe(-200);
    });

    it('a receptionist (no treasury.read) can list the payout accounts and refund', async () => {
      const t = await accountWith800();
      const list = body(
        await get(
          receptionist,
          `/refunds/payout-accounts?paymentId=${t.paymentId}`,
        ).expect(200),
      );
      const offered = list.accounts.find(
        (a: { id: string }) => a.id === t.accountId,
      );
      expect(offered).toBeDefined();
      // Names to choose from — never balances or bank details.
      expect(Object.keys(offered).sort()).toEqual([
        'branchName',
        'id',
        'kind',
        'name',
      ]);
      await refund(
        t.paymentId,
        200,
        t.accountId,
        randomUUID(),
        receptionist,
      ).expect(201);
      expect(await balanceOf(t.accountId)).toBe(600);
    });
  });

  // ──────────────────────────── 2. missing account ───────────────────────── //

  describe('Test 2 — no account, no refund', () => {
    it.each([
      ['by amount', (t: any) => refund(t.paymentId, 200, undefined)],
      [
        'by service',
        (t: any) => serviceRefund(t.paymentId, [t.serviceA], 200, undefined),
      ],
    ])('%s is refused and writes nothing', async (_name, send) => {
      const t = await accountWith800();
      const before = await footprint(owner.tenantId);

      const res = await send(t).expect(422);

      expect(res.body.context).toMatchObject({
        reason: 'REFUND_ACCOUNT_REQUIRED',
        field: 'treasuryAccountId',
      });
      expect(await footprint(owner.tenantId)).toEqual(before);
      expect(await balanceOf(t.accountId)).toBe(800);
    });

    it('an empty string or null is not an account', async () => {
      const t = await accountWith800();
      const before = await footprint(owner.tenantId);
      await refund(t.paymentId, 200, '').expect(400);
      await refund(t.paymentId, 200, null as unknown as string).expect(422);
      expect(await footprint(owner.tenantId)).toEqual(before);
    });

    it('a counter refund without an idempotency key is refused', async () => {
      const t = await accountWith800();
      const before = await footprint(owner.tenantId);
      await post(owner.token, '/refunds', {
        paymentId: t.paymentId,
        amount: 200,
        treasuryAccountId: t.accountId,
      }).expect(400);
      expect(await footprint(owner.tenantId)).toEqual(before);
    });
  });

  // ───────────────────────────── 3. wrong account ────────────────────────── //

  describe('Test 3 — an account that may not be used', () => {
    const rejected = async (
      t: { paymentId: string; serviceA: string },
      accountId: string,
      status: number,
      tok = owner.token,
    ) => {
      const before = await footprint(owner.tenantId);
      const theirs = await footprint(foreign.tenantId);
      await refund(t.paymentId, 200, accountId, randomUUID(), tok).expect(
        status,
      );
      await serviceRefund(
        t.paymentId,
        [t.serviceA],
        200,
        accountId,
        randomUUID(),
        tok,
      ).expect(status);
      expect(await footprint(owner.tenantId)).toEqual(before);
      expect(await footprint(foreign.tenantId)).toEqual(theirs);
    };

    it('does not exist → 404', async () => {
      await rejected(await accountWith800(), randomUUID(), 404);
    });

    it('belongs to another clinic → 404', async () => {
      const theirs = await bankAccount(foreign.token);
      await rejected(await accountWith800(), theirs, 404);
    });

    it('is archived → 404', async () => {
      const t = await accountWith800();
      const gone = await bankAccount();
      await post(owner.token, `/treasury/accounts/${gone}/archive`, {}).expect(
        200,
      );
      await rejected(t, gone, 404);
    });

    it('is in another currency → 422', async () => {
      const usd = await bankAccount(owner.token, { currency: 'USD' });
      await rejected(await accountWith800(), usd, 422);
    });

    it('is gateway clearing → 404', async () => {
      const t = await accountWith800();
      const [clearing] = await sql(
        `INSERT INTO treasury_accounts ("tenantId", kind, currency, name, is_system)
         VALUES ($1, 'GATEWAY_CLEARING', 'SAR', 'Gateway clearing', true)
         ON CONFLICT ("tenantId", currency) WHERE kind = 'GATEWAY_CLEARING'
         DO UPDATE SET name = excluded.name RETURNING id`,
        [owner.tenantId],
      );
      await rejected(t, clearing.id, 404);
    });

    it('a branch-restricted user cannot use another branch’s cash box, or refund another branch’s payment', async () => {
      const branches = e2e.dataSource.getRepository(Branch);
      const [mine, theirs] = await branches.save(
        ['Mine', 'Theirs'].map((name) =>
          branches.create({
            tenant: { id: owner.tenantId } as Tenant,
            name: `${name} ${randomUUID().slice(0, 6)}`,
            timezone: 'UTC',
            is_active: true,
          }),
        ),
      );
      const actor = await createLimitedActor(
        e2e,
        owner.tenantId,
        [PERMISSION.REFUNDS_MANAGE, PERMISSION.BRANCHES_UPDATE_OWN],
        'ra-branch',
      );
      await e2e.dataSource.getRepository(BranchUser).save({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: mine.id } as Branch,
        user: { id: actor.userId } as User,
      });
      // The treasury screen creates the cash box of every branch.
      const list = body(
        await get(owner.token, '/treasury/accounts').expect(200),
      );
      const boxOf = (branchId: string): string =>
        (list.data ?? list).find(
          (a: { kind: string; branchId: string }) =>
            a.kind === 'CASH_BOX' && a.branchId === branchId,
        ).id;

      const t = await accountWith800();
      const move = async (branchId: string) => {
        await sql(`UPDATE invoices SET "branchId" = $2 WHERE id = $1`, [
          t.invoiceId,
          branchId,
        ]);
        await sql(`UPDATE payments SET "branchId" = $2 WHERE id = $1`, [
          t.paymentId,
          branchId,
        ]);
      };

      await move(mine.id);
      await rejected(t, boxOf(theirs.id), 404, actor.token);
      const offered = body(
        await get(
          actor.token,
          `/refunds/payout-accounts?paymentId=${t.paymentId}`,
        ).expect(200),
      ).accounts.map((a: { id: string }) => a.id);
      expect(offered).toContain(boxOf(mine.id));
      expect(offered).not.toContain(boxOf(theirs.id));

      // The payment now belongs to the other branch: not this user's to refund.
      await move(theirs.id);
      await rejected(t, boxOf(mine.id), 404, actor.token);
      await get(
        actor.token,
        `/refunds/payout-accounts?paymentId=${t.paymentId}`,
      ).expect(404);
    });

    it('another clinic can neither refund nor list accounts for this payment', async () => {
      const t = await accountWith800();
      const theirs = await bankAccount(foreign.token);
      const before = await footprint(owner.tenantId);
      await refund(
        t.paymentId,
        200,
        theirs,
        randomUUID(),
        foreign.token,
      ).expect(404);
      await get(
        foreign.token,
        `/refunds/payout-accounts?paymentId=${t.paymentId}`,
      ).expect(404);
      expect(await footprint(owner.tenantId)).toEqual(before);
    });
  });

  // ──────────────────────── 4. more than is refundable ───────────────────── //

  it('Test 4 — refunding more than is left is refused and moves nothing', async () => {
    const t = await accountWith800();
    let before = await footprint(owner.tenantId);
    await refund(t.paymentId, 600, t.accountId).expect(422);
    await serviceRefund(t.paymentId, [t.serviceA], 999, t.accountId).expect(
      409,
    );
    await refund(t.paymentId, 0, t.accountId).expect(400);
    await refund(t.paymentId, -5, t.accountId).expect(400);
    expect(await footprint(owner.tenantId)).toEqual(before);

    await refund(t.paymentId, 400, t.accountId).expect(201);
    before = await footprint(owner.tenantId);
    await refund(t.paymentId, 100.01, t.accountId).expect(422);
    expect(await footprint(owner.tenantId)).toEqual(before);
    expect(await balanceOf(t.accountId)).toBe(400);
  });

  // ─────────────────────────── 5. duplicate request ──────────────────────── //

  describe('Test 5 — the same request twice', () => {
    it('by amount: one refund, one debit', async () => {
      const t = await accountWith800();
      const key = randomUUID();
      const first = body(
        await refund(t.paymentId, 200, t.accountId, key).expect(201),
      );
      const second = body(
        await refund(t.paymentId, 200, t.accountId, key).expect(201),
      );
      expect(second.id).toBe(first.id);
      expect(await refundsOf(t.paymentId)).toHaveLength(1);
      expect(await refundMovements(first.id)).toHaveLength(1);
      expect(await refundLedger(t.paymentId)).toHaveLength(1);
      report.push({
        scenario: 'sent twice',
        before: 800,
        after: await balanceOf(t.accountId),
      });
      expect(await balanceOf(t.accountId)).toBe(600);
    });

    it('by service: one refund, one debit', async () => {
      const t = await accountWith800();
      const key = randomUUID();
      const send = () =>
        serviceRefund(t.paymentId, [t.serviceA], 200, t.accountId, key);
      await send().expect(201);
      expect(body(await send().expect(201)).replay).toBe(true);
      expect(await refundsOf(t.paymentId)).toHaveLength(1);
      expect(await balanceOf(t.accountId)).toBe(600);
    });

    it('five copies in flight at once: one refund, one debit', async () => {
      const t = await accountWith800();
      const key = randomUUID();
      // The whole remaining amount: a copy that lost the race must get the
      // original back, not "nothing left to refund".
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          refund(t.paymentId, 500, t.accountId, key),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      expect(new Set(results.map((r) => body(r).id)).size).toBe(1);
      expect(await refundsOf(t.paymentId)).toHaveLength(1);
      expect(await balanceOf(t.accountId)).toBe(300);
    });

    it('the same key for a different request is a conflict, not a silent replay', async () => {
      const t = await accountWith800();
      const other = await bankAccount();
      const key = randomUUID();
      await refund(t.paymentId, 200, t.accountId, key).expect(201);
      const before = await footprint(owner.tenantId);
      await refund(t.paymentId, 100, t.accountId, key).expect(409);
      await refund(t.paymentId, 200, other, key).expect(409);
      expect(await footprint(owner.tenantId)).toEqual(before);
    });
  });

  // ────────────────────────── 6. transaction rollback ────────────────────── //

  describe('Test 6 — the balance update fails after the refund started', () => {
    /** A real database failure on the treasury write, for this clinic only. */
    const breakTreasury = async () => {
      await sql(`
        CREATE OR REPLACE FUNCTION e2e_refuse_refund_movement() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'simulated treasury failure'; END $$ LANGUAGE plpgsql`);
      await sql(`
        CREATE TRIGGER e2e_refuse_refund_movement BEFORE INSERT ON treasury_movements
        FOR EACH ROW WHEN (NEW.category = 'PATIENT_REFUND' AND NEW."tenantId" = '${owner.tenantId}')
        EXECUTE FUNCTION e2e_refuse_refund_movement()`);
    };
    const repair = () =>
      sql(
        `DROP TRIGGER IF EXISTS e2e_refuse_refund_movement ON treasury_movements`,
      );
    afterEach(repair);

    it.each([
      [
        'by amount',
        (t: any, key: string) => refund(t.paymentId, 200, t.accountId, key),
      ],
      [
        'by service',
        (t: any, key: string) =>
          serviceRefund(t.paymentId, [t.serviceA], 200, t.accountId, key),
      ],
    ])(
      '%s: nothing is committed, and the same request succeeds once repaired',
      async (_name, send) => {
        const t = await accountWith800();
        const before = await footprint(owner.tenantId);
        const key = randomUUID();

        await breakTreasury();
        const failed = await send(t, key);
        expect(failed.status).toBeGreaterThanOrEqual(500);
        expect(await footprint(owner.tenantId)).toEqual(before);
        expect(await refundsOf(t.paymentId)).toEqual([]);
        expect(await balanceOf(t.accountId)).toBe(800);

        await repair();
        await send(t, key).expect(201);
        expect(await refundsOf(t.paymentId)).toHaveLength(1);
        report.push({
          scenario: `rollback then retry (${_name})`,
          before: 800,
          afterFailure: 800,
          afterRetry: await balanceOf(t.accountId),
        });
        expect(await balanceOf(t.accountId)).toBe(600);
      },
    );
  });

  // ─────────────────────────── 7. concurrent refunds ─────────────────────── //

  describe('Test 7 — refunds racing on one payment', () => {
    it('8 × 200 on a 500 payment: exactly two succeed and only those are debited', async () => {
      const t = await accountWith800();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => refund(t.paymentId, 200, t.accountId)),
      );
      const codes = results.map((r) => r.status).sort();
      expect(codes).toEqual([201, 201, 422, 422, 422, 422, 422, 422]);
      const rows = await refundsOf(t.paymentId);
      expect(rows.map((r: any) => [r.amount, r.status])).toEqual([
        [200, 'SUCCEEDED'],
        [200, 'SUCCEEDED'],
      ]);
      for (const r of rows) {
        expect(await refundMovements(r.id)).toHaveLength(1);
      }
      report.push({
        scenario: '8 concurrent × 200 on 500',
        before: 800,
        after: await balanceOf(t.accountId),
      });
      expect(await balanceOf(t.accountId)).toBe(400);
    });

    it('the same service refunded at once through the dialog path: one wins', async () => {
      const t = await accountWith800();
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          serviceRefund(t.paymentId, [t.serviceB], 300, t.accountId),
        ),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(5);
      expect(await refundsOf(t.paymentId)).toHaveLength(1);
      expect(await balanceOf(t.accountId)).toBe(500);
    });
  });
});
