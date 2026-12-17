/**
 * Split payments — one invoice settled with several methods — over HTTP against
 * the real app and a real PostgreSQL. Every money assertion is read back from
 * the database (payments, ledger, treasury movements, invoice, sales), not only
 * from the response.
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

import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { ROLE } from '../src/rbac/rbac.constants';
import { recordSaleForCompletedVisit } from '../src/modules/consultation-sales/consultation-sales.service';

const API = '/api/v1';
const DAY = 86_400_000;
const isoDay = (offset: number) =>
  new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

interface Line {
  method: string;
  amount: string;
  cardType?: string;
  amountReceived?: string;
  treasuryAccountId?: string;
  branchId?: string;
}

const cash = (amount: string, amountReceived = amount): Line => ({
  method: 'cash',
  amount,
  amountReceived,
});
const visa = (amount: string, treasuryAccountId?: string): Line => ({
  method: 'card',
  cardType: 'visa',
  amount,
  ...(treasuryAccountId ? { treasuryAccountId } : {}),
});
const transfer = (amount: string, treasuryAccountId?: string): Line => ({
  method: 'bank_transfer',
  amount,
  ...(treasuryAccountId ? { treasuryAccountId } : {}),
});

describe('Split payments — HTTP e2e', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchA = '';
  let branchB = '';
  let recep: { userId: string; token: string };
  let managerB = '';
  let doctor = '';
  let nurse = '';
  let boxA = '';
  let bankDefault = '';
  let bankSecond = '';
  let foreignBank = '';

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
  const data = (r: { body: any }) => r.body.data ?? r.body;

  const signFor = (userId: string, tenantId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '30m',
      },
    );

  const makeBranch = async (tenantId: string, name: string) =>
    (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: tenantId } as Tenant,
          name,
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;

  const makeUser = async (slug: string, label: string, branchId?: string) => {
    const ds = e2e.dataSource;
    const suffix = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `${suffix}@example.test`,
        full_name: `T ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, slug);
    if (branchId) {
      await ds.getRepository(BranchUser).save({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        user: { id: user.id } as User,
      });
    }
    return {
      userId: user.id,
      token: await signFor(user.id, owner.tenantId),
    };
  };

  /** A completed visit with a server-side fee, not yet invoiced. */
  const makeVisit = async (total: number, branchId = branchA) => {
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const user = await makeUser(ROLE.DOCTOR, 'd');
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${suffix}`,
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: user.userId } as User,
        is_available_for_booking: true,
      }),
    );
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: owner.tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
        email: `p-${suffix}@example.test`,
      }),
    );
    const startAt = new Date(`${isoDay(0)}T10:00:00.000Z`);
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: owner.tenantId } as Tenant,
        branch: { id: branchId } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staff.id } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status: AppointmentStatus.COMPLETED,
        completed_at: new Date(),
        source: AppointmentSource.MANUAL,
        total_amount: total,
        currency: 'SAR',
      }),
    );
    // What completing the visit does in production: it becomes a sale.
    await ds.transaction((m) =>
      recordSaleForCompletedVisit(m, owner.tenantId, appt.id, user.userId),
    );
    return appt.id;
  };

  /** An issued, unpaid invoice for a completed visit. */
  const makeInvoice = async (total: number, branchId = branchA) => {
    const visit = await makeVisit(total, branchId);
    const res = await post(
      owner.token,
      `/appointments/${visit}/checkout`,
      {},
      k(),
    ).expect(200);
    return { visit, invoiceId: data(res).invoice.id as string };
  };

  const pay = (tok: string, invoiceId: string, body: object, key = k()) =>
    post(tok, `/invoices/${invoiceId}/payments`, body, key);
  const split = (
    invoiceId: string,
    payments: Line[],
    key = k(),
    tok = recep.token,
  ) => pay(tok, invoiceId, { payments }, key);

  const paymentRows = (invoiceId: string) =>
    q(
      `SELECT id, amount::text, payment_method AS method, card_type, status, gateway,
              split_group_id, idempotency_key, amount_received::text, change_due::text,
              refunded_amount::text
         FROM payments WHERE "invoiceId" = $1
        ORDER BY payment_method, card_type NULLS FIRST`,
      [invoiceId],
    );
  const invoiceRow = async (invoiceId: string) =>
    (
      await q(
        `SELECT total_amount::text, paid_amount::text, payment_status FROM invoices WHERE id = $1`,
        [invoiceId],
      )
    )[0];
  const movements = (invoiceId: string) =>
    q(
      `SELECT m.direction, m.amount::text, m."accountId", m.payment_method AS method,
              m.category, m."shiftId", m.source_type
         FROM treasury_movements m
        WHERE (m.source_type = 'payment' AND m.source_id IN
                 (SELECT id FROM payments WHERE "invoiceId" = $1))
           OR (m.source_type = 'refund' AND m.source_id IN
                 (SELECT id FROM refunds WHERE "invoiceId" = $1 OR "paymentId" IN
                    (SELECT id FROM payments WHERE "invoiceId" = $1)))
        ORDER BY m.direction, m.payment_method`,
      [invoiceId],
    );
  const ledgerCount = async (invoiceId: string) =>
    (
      await q(
        `SELECT count(*)::int AS n FROM transactions
          WHERE "paymentId" IN (SELECT id FROM payments WHERE "invoiceId" = $1)`,
        [invoiceId],
      )
    )[0].n as number;
  /** Signed balance of one treasury account, from its movements. */
  const balanceOf = async (accountId: string) =>
    Number(
      (
        await q(
          `SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE -amount END), 0)::text AS b
             FROM treasury_movements WHERE "accountId" = $1`,
          [accountId],
        )
      )[0].b,
    );
  const balances = async () => ({
    box: await balanceOf(boxA),
    bank: await balanceOf(bankDefault),
    bank2: await balanceOf(bankSecond),
  });

  /** Nothing at all was recorded against this invoice. */
  const expectUntouched = async (invoiceId: string) => {
    expect(await paymentRows(invoiceId)).toEqual([]);
    expect(await movements(invoiceId)).toEqual([]);
    expect(await ledgerCount(invoiceId)).toBe(0);
    expect(await invoiceRow(invoiceId)).toMatchObject({
      paid_amount: '0.00',
      payment_status: 'UNPAID',
    });
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'split-owner');
    foreign = await createOwnerFixture(e2e, 'split-foreign');
    for (const f of [owner, foreign]) {
      await get(f.token, '/finance/settings').expect(200);
      await q(
        `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2020-01-01T00:00:00Z' WHERE "tenantId" = $1`,
        [f.tenantId],
      );
      await q(
        `INSERT INTO tenant_settings ("tenant_id", "currency") VALUES ($1, 'SAR')
         ON CONFLICT ("tenant_id") DO UPDATE SET "currency" = 'SAR'`,
        [f.tenantId],
      );
    }
    branchA = await makeBranch(owner.tenantId, 'Split Branch A');
    branchB = await makeBranch(owner.tenantId, 'Split Branch B');
    recep = await makeUser(ROLE.RECEPTIONIST, 'recep', branchA);
    managerB = (await makeUser(ROLE.BRANCH_MANAGER, 'bm', branchB)).token;
    doctor = (await makeUser(ROLE.DOCTOR, 'doc', branchA)).token;
    nurse = (await makeUser(ROLE.NURSE, 'nurse', branchA)).token;

    const bank = async (tok: string, name: string) =>
      data(await post(tok, '/treasury/accounts', { name }).expect(201))
        .id as string;
    bankSecond = await bank(owner.token, 'Second bank');
    foreignBank = await bank(foreign.token, 'Their bank');

    const accounts = data(
      await get(owner.token, '/treasury/accounts').expect(200),
    );
    const list = Array.isArray(accounts) ? accounts : accounts.data;
    boxA = list.find(
      (a: any) => a.kind === 'CASH_BOX' && a.branchId === branchA,
    ).id;
    // The default bank account appears with the first card payment.
    const { invoiceId } = await makeInvoice(1);
    await pay(owner.token, invoiceId, {
      method: 'card',
      amount: '1.00',
      cardType: 'mada',
    }).expect(200);
    bankDefault = (
      await q(
        `SELECT "accountId" FROM treasury_movements
          WHERE "tenantId" = $1 AND source_type = 'payment'`,
        [owner.tenantId],
      )
    )[0].accountId;
    expect(bankDefault).not.toBe(bankSecond);
  }, 240_000);

  afterAll(async () => {
    // Append-only ledger rows forbid tearing the tenants down; ids are random per run.
    await e2e.app.close();
  }, 30_000);

  describe('the single-method flow is unchanged', () => {
    it('1) 1,000 in cash: one payment, the cash box grows by 1,000, no split group', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const before = await balances();
      await pay(recep.token, invoiceId, {
        method: 'cash',
        amount: '1000.00',
        amountReceived: '1000.00',
      }).expect(200);
      const rows = await paymentRows(invoiceId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        amount: '1000.00',
        method: 'cash',
        split_group_id: null,
        status: 'PAID',
      });
      expect(await invoiceRow(invoiceId)).toMatchObject({
        paid_amount: '1000.00',
        payment_status: 'PAID',
      });
      const after = await balances();
      expect(after.box - before.box).toBe(1000);
      expect(after.bank - before.bank).toBe(0);
    });

    it('2) 1,000 by Visa: one payment, the bank account grows by 1,000', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const before = await balances();
      await pay(recep.token, invoiceId, {
        method: 'card',
        amount: '1000.00',
        cardType: 'visa',
      }).expect(200);
      expect(await paymentRows(invoiceId)).toEqual([
        expect.objectContaining({
          amount: '1000.00',
          method: 'card',
          card_type: 'visa',
          split_group_id: null,
        }),
      ]);
      const after = await balances();
      expect(after.bank - before.bank).toBe(1000);
      expect(after.box - before.box).toBe(0);
    });
  });

  describe('a split payment', () => {
    it('3) + 10) 500 cash + 500 Visa: two linked payments, each with its own ledger row and movement', async () => {
      const { invoiceId, visit } = await makeInvoice(1000);
      const before = await balances();
      const key = k();
      const res = data(
        await split(
          invoiceId,
          [cash('500.00', '600.00'), visa('500.00')],
          key,
        ).expect(200),
      );
      expect(res.invoice).toMatchObject({
        paid: 1000,
        balanceDue: 0,
        paymentStatus: 'PAID',
      });
      expect(res.payments).toHaveLength(2);

      const rows = await paymentRows(invoiceId);
      expect(rows.map((r: any) => [r.method, r.amount, r.status])).toEqual([
        ['card', '500.00', 'PAID'],
        ['cash', '500.00', 'PAID'],
      ]);
      expect(rows[0].split_group_id).toBeTruthy();
      expect(rows[1].split_group_id).toBe(rows[0].split_group_id);
      expect(rows[1]).toMatchObject({
        amount_received: '600.00',
        change_due: '100.00',
      });
      expect(new Set(rows.map((r: any) => r.idempotency_key)).size).toBe(2);
      expect(await ledgerCount(invoiceId)).toBe(2);
      expect(
        (await movements(invoiceId)).map((m: any) => [
          m.method,
          m.direction,
          m.amount,
          m.accountId,
        ]),
      ).toEqual([
        ['card', 'IN', '500.00', bankDefault],
        ['cash', 'IN', '500.00', boxA],
      ]);
      const after = await balances();
      expect(after.box - before.box).toBe(500);
      expect(after.bank - before.bank).toBe(500);

      // One sale for the visit, of the invoice's value — not one per method.
      const sales = await q(
        `SELECT amount::text FROM consultation_sales WHERE "appointmentId" = $1`,
        [visit],
      );
      expect(sales).toEqual([{ amount: '1000.00' }]);

      // The invoice screen reads each payment and the group that links them.
      const detail = data(
        await get(recep.token, `/invoices/${invoiceId}/detail`).expect(200),
      );
      expect(detail.payments).toHaveLength(2);
      expect(
        new Set(detail.payments.map((p: any) => p.splitGroupId)).size,
      ).toBe(1);
    });

    it('4) 300 cash + 400 Visa + 300 bank transfer to a chosen account', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const before = await balances();
      await split(invoiceId, [
        cash('300.00'),
        visa('400.00'),
        transfer('300.00', bankSecond),
      ]).expect(200);
      expect(
        (await paymentRows(invoiceId)).map((r: any) => [r.method, r.amount]),
      ).toEqual([
        ['bank_transfer', '300.00'],
        ['card', '400.00'],
        ['cash', '300.00'],
      ]);
      expect(await invoiceRow(invoiceId)).toMatchObject({
        paid_amount: '1000.00',
        payment_status: 'PAID',
      });
      const after = await balances();
      expect([
        after.box - before.box,
        after.bank - before.bank,
        after.bank2 - before.bank2,
      ]).toEqual([300, 400, 300]);
    });

    it('two card types are two methods; halalas add up exactly', async () => {
      const { invoiceId } = await makeInvoice(100.3);
      await split(invoiceId, [
        { method: 'card', cardType: 'mada', amount: '0.10' },
        visa('0.20'),
        cash('100.00'),
      ]).expect(200);
      expect(await invoiceRow(invoiceId)).toMatchObject({
        paid_amount: '100.30',
        payment_status: 'PAID',
      });
    });

    it('works at end of visit (checkout issues the invoice and records the split together)', async () => {
      const visit = await makeVisit(800);
      const res = data(
        await post(
          recep.token,
          `/appointments/${visit}/checkout`,
          { payments: [cash('300.00'), visa('500.00')] },
          k(),
        ).expect(200),
      );
      expect(res.invoiceCreated).toBe(true);
      expect(res.invoice).toMatchObject({ paid: 800, paymentStatus: 'PAID' });
      expect(await paymentRows(res.invoice.id)).toHaveLength(2);
    });

    it('17) a part-paid invoice can have its REMAINDER split', async () => {
      const { invoiceId } = await makeInvoice(1000);
      await pay(recep.token, invoiceId, {
        method: 'card',
        amount: '400.00',
        cardType: 'mada',
      }).expect(200);
      await split(invoiceId, [cash('300.00'), visa('300.00')]).expect(200);
      expect(await paymentRows(invoiceId)).toHaveLength(3);
      expect(await invoiceRow(invoiceId)).toMatchObject({
        paid_amount: '1000.00',
        payment_status: 'PAID',
      });
    });
  });

  describe('refusals record nothing', () => {
    it('5) a total below the amount due → 422 SPLIT_TOTAL_MISMATCH', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const res = await split(invoiceId, [
        cash('400.00'),
        visa('500.00'),
      ]).expect(422);
      expect(JSON.stringify(res.body)).toContain('SPLIT_TOTAL_MISMATCH');
      await expectUntouched(invoiceId);
    });

    it('6) a total above the amount due → 422 SPLIT_TOTAL_MISMATCH', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const res = await split(invoiceId, [
        cash('600.00'),
        visa('500.00'),
      ]).expect(422);
      expect(JSON.stringify(res.body)).toContain('SPLIT_TOTAL_MISMATCH');
      await expectUntouched(invoiceId);
    });

    it('a mismatch at end of visit does not even issue the invoice', async () => {
      const visit = await makeVisit(1000);
      await post(
        recep.token,
        `/appointments/${visit}/checkout`,
        { payments: [cash('1.00'), visa('2.00')] },
        k(),
      ).expect(422);
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM invoices WHERE "appointmentId" = $1`,
        [visit],
      );
      expect(n).toBe(0);
    });

    it('7) negative and zero amounts are rejected', async () => {
      const { invoiceId } = await makeInvoice(100);
      await split(invoiceId, [cash('-50.00'), visa('150.00')]).expect(400);
      const zero = await split(invoiceId, [cash('0.00'), visa('100.00')]);
      expect([400, 422]).toContain(zero.status);
      await expectUntouched(invoiceId);
    });

    it('8) a missing or unknown method, a single line, a repeated method, or mixed request shapes', async () => {
      const { invoiceId } = await makeInvoice(100);
      await split(invoiceId, [
        { amount: '50.00' } as Line,
        visa('50.00'),
      ]).expect(400);
      await split(invoiceId, [
        { method: 'bitcoin', amount: '50.00' },
        visa('50.00'),
      ]).expect(400);
      await split(invoiceId, [visa('100.00')]).expect(400);
      const dup = await split(invoiceId, [visa('50.00'), visa('50.00')]).expect(
        422,
      );
      expect(JSON.stringify(dup.body)).toContain('SPLIT_DUPLICATE_METHOD');
      await pay(recep.token, invoiceId, {
        payments: [cash('50.00'), visa('50.00')],
        method: 'cash',
        amount: '100.00',
        amountReceived: '100.00',
      }).expect(422);
      await pay(recep.token, invoiceId, { payments: null }).expect(400);
      // A card needs its type; cash needs what was handed over.
      await split(invoiceId, [
        { method: 'card', amount: '50.00' },
        cash('50.00'),
      ]).expect(400);
      await split(invoiceId, [
        { method: 'cash', amount: '50.00' },
        visa('50.00'),
      ]).expect(400);
      await expectUntouched(invoiceId);
    });

    it('9) an account that does not exist, is another clinic’s, or is not a bank account', async () => {
      const { invoiceId } = await makeInvoice(100);
      for (const account of [randomUUID(), foreignBank, boxA]) {
        const res = await split(invoiceId, [
          cash('50.00'),
          visa('50.00', account),
        ]);
        expect([404, 422]).toContain(res.status);
        await expectUntouched(invoiceId);
      }
    });

    it('the Idempotency-Key is required', async () => {
      const { invoiceId } = await makeInvoice(100);
      await post(recep.token, `/invoices/${invoiceId}/payments`, {
        payments: [cash('50.00'), visa('50.00')],
      }).expect(400);
      await expectUntouched(invoiceId);
    });
  });

  describe('15) double submission', () => {
    it('the same key returns the same rows; other lines under it are a 409', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const key = k();
      const lines = [cash('500.00'), visa('500.00')];
      const first = data(await split(invoiceId, lines, key).expect(200));
      const again = data(await split(invoiceId, lines, key).expect(200));
      // The order the client lists the lines in does not matter.
      await split(invoiceId, [...lines].reverse(), key).expect(200);
      expect(again.payments.map((p: any) => p.id).sort()).toEqual(
        first.payments.map((p: any) => p.id).sort(),
      );
      expect(again.payments.every((p: any) => p.replay)).toBe(true);
      await split(invoiceId, [cash('400.00'), visa('600.00')], key).expect(409);
      // Nor can the key be reused for a single payment.
      await pay(
        recep.token,
        invoiceId,
        { method: 'cash', amount: '500.00', amountReceived: '500.00' },
        key,
      ).expect(409);
      // A new attempt on the settled invoice is refused.
      await split(invoiceId, lines).expect(409);
      expect(await paymentRows(invoiceId)).toHaveLength(2);
      expect(await movements(invoiceId)).toHaveLength(2);
    });

    it('a burst of identical requests records the split once', async () => {
      const { invoiceId } = await makeInvoice(600);
      const key = k();
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          split(invoiceId, [cash('100.00'), visa('500.00')], key),
        ),
      );
      expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
      expect(await paymentRows(invoiceId)).toHaveLength(2);
      expect(await movements(invoiceId)).toHaveLength(2);
    });

    it('concurrent DIFFERENT attempts: exactly one settles the invoice', async () => {
      const { invoiceId } = await makeInvoice(600);
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          split(invoiceId, [cash('100.00'), visa('500.00')]),
        ),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(4);
      expect(await paymentRows(invoiceId)).toHaveLength(2);
      expect(await invoiceRow(invoiceId)).toMatchObject({
        paid_amount: '600.00',
      });
    });
  });

  describe('16) a failure part-way leaves nothing behind', () => {
    it('a later line that is refused takes the earlier lines with it', async () => {
      const { invoiceId } = await makeInvoice(1000);
      const before = await balances();
      // The card line is recorded first; the cash line (last) is short.
      const res = await split(invoiceId, [
        cash('500.00', '499.99'),
        visa('500.00'),
      ]).expect(422);
      expect(JSON.stringify(res.body)).toContain('CASH_RECEIVED_BELOW_BALANCE');
      await expectUntouched(invoiceId);
      expect(await balances()).toEqual(before);
    });

    it('a database failure on the second line rolls back the first; the same key then succeeds', async () => {
      const { invoiceId } = await makeInvoice(700);
      const before = await balances();
      const key = k();
      const lines = [cash('123.45'), visa('576.55')];
      await q(`
        CREATE FUNCTION zt_split_fault() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN
          IF NEW.amount = 123.45 THEN RAISE EXCEPTION 'injected fault'; END IF;
          RETURN NEW;
        END $$`);
      await q(`CREATE TRIGGER zt_split_fault BEFORE INSERT ON treasury_movements
                 FOR EACH ROW EXECUTE FUNCTION zt_split_fault()`);
      try {
        await split(invoiceId, lines, key).expect(500);
        await expectUntouched(invoiceId);
        expect(await balances()).toEqual(before);
      } finally {
        await q(`DROP TRIGGER zt_split_fault ON treasury_movements`);
        await q(`DROP FUNCTION zt_split_fault()`);
      }
      await split(invoiceId, lines, key).expect(200);
      expect(await paymentRows(invoiceId)).toHaveLength(2);
    });
  });

  describe('20) cash shift', () => {
    it('only the cash line lands in the drawer, and the shift balances', async () => {
      const shift = data(
        await post(
          recep.token,
          '/treasury/cash-shifts',
          { accountId: boxA, openingAmount: '200.00' },
          k(),
        ).expect(201),
      );
      const { invoiceId } = await makeInvoice(1000);
      await split(invoiceId, [cash('300.00', '500.00'), visa('700.00')]).expect(
        200,
      );
      const rows = await movements(invoiceId);
      expect(rows.map((m: any) => [m.method, m.shiftId])).toEqual([
        ['card', null],
        ['cash', shift.id],
      ]);
      const live = data(
        await get(recep.token, '/treasury/cash-shifts/current').expect(200),
      );
      expect(live.shift).toMatchObject({
        cashIn: 300,
        cashOut: 0,
        expectedAmount: 500,
      });
      const closed = data(
        await post(
          recep.token,
          `/treasury/cash-shifts/${shift.id}/close`,
          { countedAmount: '500.00' },
          k(),
        ).expect(200),
      );
      expect(closed).toMatchObject({ expectedAmount: 500, difference: 0 });
    });
  });

  describe('12) + 13) + 19) reports', () => {
    let branch = '';
    const range = () => `from=${isoDay(-2)}&to=${isoDay(0)}&branchId=${branch}`;

    beforeAll(async () => {
      branch = await makeBranch(owner.tenantId, 'Report Branch');
      await get(owner.token, '/treasury/accounts').expect(200);
      const first = await makeInvoice(1000, branch);
      await split(
        first.invoiceId,
        [cash('500.00'), visa('500.00')],
        k(),
        owner.token,
      ).expect(200);
      const second = await makeInvoice(1000, branch);
      await split(
        second.invoiceId,
        [cash('300.00'), visa('400.00'), transfer('300.00')],
        k(),
        owner.token,
      ).expect(200);
    });

    it('sales are counted once per visit and broken down by method', async () => {
      const report = data(
        await get(owner.token, `/analytics/sales/breakdown?${range()}`).expect(
          200,
        ),
      );
      expect(report.summary).toMatchObject({
        totalSales: 2000,
        salesCount: 2,
        collected: 2000,
      });
      const byMethod = Object.fromEntries(
        report.byPaymentMethod.map((r: any) => [r.key, r.sales]),
      );
      expect(byMethod).toEqual({
        'counter:cash': 800,
        'counter:card': 900,
        'counter:bank_transfer': 300,
      });
    });

    it('collections and the finance summary show 2,000 collected, not 4,000', async () => {
      const summary = data(
        await get(owner.token, `/analytics/finance/summary?${range()}`).expect(
          200,
        ),
      );
      expect(summary.metrics).toMatchObject({
        grossCollections: 2000,
        collectedRevenue: 2000,
        outstandingReceivables: 0,
      });
      const [{ total }] = await q(
        `SELECT SUM(amount)::text AS total FROM payments WHERE "tenantId" = $1 AND "branchId" = $2`,
        [owner.tenantId, branch],
      );
      expect(total).toBe('2000.00');
    });

    it('a refund is reported as a refund: it does not move the sale between methods', async () => {
      const [card] = await q(
        `SELECT p.id FROM payments p
          WHERE p."tenantId" = $1 AND p."branchId" = $2 AND p.payment_method = 'card'
            AND p.amount = 500`,
        [owner.tenantId, branch],
      );
      await post(owner.token, '/refunds', {
        paymentId: card.id,
        amount: 100,
        treasuryAccountId: bankDefault,
        idempotencyKey: k(),
      }).expect(201);
      // A different window so no cached report answers.
      const window = `from=${isoDay(-3)}&to=${isoDay(0)}&branchId=${branch}`;
      const report = data(
        await get(owner.token, `/analytics/sales/breakdown?${window}`).expect(
          200,
        ),
      );
      const byMethod = Object.fromEntries(
        report.byPaymentMethod.map((r: any) => [r.key, r.sales]),
      );
      // Sales are what was sold; the methods still add up to that total.
      expect(report.summary).toMatchObject({ totalSales: 2000, salesCount: 2 });
      expect(byMethod).toEqual({
        'counter:cash': 800,
        'counter:card': 900,
        'counter:bank_transfer': 300,
      });
      // The money report nets the refund.
      const summary = data(
        await get(owner.token, `/analytics/finance/summary?${window}`).expect(
          200,
        ),
      );
      expect(summary.metrics).toMatchObject({
        grossCollections: 2000,
        collectedRevenue: 1900,
        refunds: expect.objectContaining({ total: 100 }),
      });
    });

    it('the invoice list finds a split invoice under each of its methods, once', async () => {
      for (const method of ['cash', 'card', 'bank_transfer']) {
        const res = await get(
          owner.token,
          `/invoices?method=${method}&branchId=${branch}`,
        ).expect(200);
        const ids = res.body.data.map((i: any) => i.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(res.body.total).toBe(method === 'bank_transfer' ? 1 : 2);
      }
    });
  });

  describe('14) refunds', () => {
    const itemIds = async (paymentId: string) => {
      const res = await get(
        owner.token,
        `/refunds/invoice-context?paymentId=${paymentId}`,
      ).expect(200);
      return data(res).items.map((i: any) => i.id) as string[];
    };

    it('a full invoice refund records one refund per method: the named bank pays the card and transfer legs, the cash leg leaves the drawer it was paid into', async () => {
      const { invoiceId } = await makeInvoice(1000);
      await split(invoiceId, [
        cash('300.00'),
        visa('400.00'),
        transfer('300.00', bankSecond),
      ]).expect(200);
      const before = await balances();
      const rows = await paymentRows(invoiceId);
      const anchor = rows[0].id as string;
      const body = {
        paymentId: anchor,
        itemIds: await itemIds(anchor),
        expectedAmount: 1000,
      };
      // Counter money: the account it leaves from must be named.
      await post(owner.token, '/refunds/invoice', body, k()).expect(422);
      await post(
        owner.token,
        '/refunds/invoice',
        { ...body, treasuryAccountId: bankDefault },
        k(),
      ).expect(201);

      const refunds = await q(
        `SELECT "paymentId", amount::text, status, treasury_account_id
           FROM refunds WHERE "invoiceId" = $1`,
        [invoiceId],
      );
      expect(refunds).toHaveLength(3);
      for (const p of rows) {
        expect(refunds).toContainEqual({
          paymentId: p.id,
          amount: p.amount,
          status: 'SUCCEEDED',
          // One account field cannot say two things: a bank account named for the
          // refund pays the electronic legs, the cash leg goes back out of the
          // drawer (so the daily cash close counts it as cash out).
          treasury_account_id: p.method === 'cash' ? boxA : bankDefault,
        });
      }
      const after = await balances();
      expect([
        after.box - before.box,
        after.bank - before.bank,
        after.bank2 - before.bank2,
      ]).toEqual([-300, -700, 0]);

      // Nothing is left to give back, by either route.
      for (const p of rows) {
        await post(owner.token, '/refunds', {
          paymentId: p.id,
          amount: 1,
          treasuryAccountId: bankDefault,
          idempotencyKey: k(),
        }).expect(422);
      }
    });

    it('each method’s payment can be refunded on its own, back to where it went, never above what it took', async () => {
      const { invoiceId } = await makeInvoice(1000);
      await split(invoiceId, [cash('500.00'), visa('500.00')]).expect(200);
      const rows = await paymentRows(invoiceId);
      const card = rows.find((r: any) => r.method === 'card');
      const cashRow = rows.find((r: any) => r.method === 'cash');
      const before = await balances();
      const refund = (paymentId: string, amount: number, account: string) =>
        post(owner.token, '/refunds', {
          paymentId,
          amount,
          treasuryAccountId: account,
          idempotencyKey: k(),
        });

      await refund(card.id, 500.01, bankDefault).expect(422);
      await refund(card.id, 200, bankDefault).expect(201);
      let after = await balances();
      expect(after.bank - before.bank).toBe(-200);
      expect(after.box - before.box).toBe(0);
      expect(
        (await paymentRows(invoiceId)).map((r: any) => [
          r.method,
          r.refunded_amount,
        ]),
      ).toEqual([
        ['card', '200.00'],
        ['cash', '0.00'],
      ]);

      await refund(cashRow.id, 500, boxA).expect(201);
      await refund(card.id, 300.01, bankDefault).expect(422);
      await refund(card.id, 300, bankDefault).expect(201);
      after = await balances();
      expect(after.bank - before.bank).toBe(-500);
      expect(after.box - before.box).toBe(-500);
      // Refunded in total = paid in total.
      const [{ total }] = await q(
        `SELECT SUM(r.amount)::text AS total FROM refunds r
           JOIN payments p ON p.id = r."paymentId"
          WHERE p."invoiceId" = $1 AND r.status = 'SUCCEEDED'`,
        [invoiceId],
      );
      expect(total).toBe('1000.00');
    });
  });

  describe('18) invoices paid before splits existed', () => {
    it('a payment with no group reads exactly as before', async () => {
      const { invoiceId } = await makeInvoice(50);
      await pay(recep.token, invoiceId, {
        method: 'cash',
        amount: '50.00',
        amountReceived: '50.00',
      }).expect(200);
      const detail = data(
        await get(owner.token, `/invoices/${invoiceId}/detail`).expect(200),
      );
      expect(detail.payments).toEqual([
        expect.objectContaining({ amount: 50, splitGroupId: null }),
      ]);
    });
  });

  describe('21) permissions and isolation', () => {
    it('anonymous, doctor, nurse, a branch manager of another branch and another clinic cannot split', async () => {
      const { invoiceId, visit } = await makeInvoice(100);
      const body = { payments: [cash('50.00'), visa('50.00')] };
      await http()
        .post(`${API}/invoices/${invoiceId}/payments`)
        .set('Idempotency-Key', k())
        .send(body)
        .expect(401);
      await pay(doctor, invoiceId, body).expect(403);
      await pay(nurse, invoiceId, body).expect(403);
      const elsewhere = await pay(managerB, invoiceId, body);
      expect([403, 404]).toContain(elsewhere.status);
      await pay(foreign.token, invoiceId, body).expect(404);
      await post(
        foreign.token,
        `/appointments/${visit}/checkout`,
        body,
        k(),
      ).expect(404);
      await expectUntouched(invoiceId);
    });

    it('a line’s branch never overrides the invoice’s branch: cash goes to the invoice’s drawer', async () => {
      const { invoiceId } = await makeInvoice(100);
      await split(invoiceId, [
        { ...cash('50.00'), branchId: branchB },
        visa('50.00'),
      ]).expect(200);
      const cashMove = (await movements(invoiceId)).find(
        (m: any) => m.method === 'cash',
      );
      expect(cashMove.accountId).toBe(boxA);
      const rows = await q(
        `SELECT DISTINCT "branchId" FROM payments WHERE "invoiceId" = $1`,
        [invoiceId],
      );
      expect(rows).toEqual([{ branchId: branchA }]);
    });
  });
});
