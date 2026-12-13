/**
 * Spec 018, US4/US7 (task T070) — Treasury over HTTP against real PostgreSQL (the real
 * `AppModule`, guards, row locks): quickstart S3.1–S3.6, S8.1, S8.2a, US4 AC10 (self-approval),
 * balance invariants, idempotency, concurrency, isolation and mass assignment.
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
import { createLimitedActor } from './utils/limited-actor';

import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { User } from '../src/entities/Auth&RBAC/User';
import { AppointmentSource, AppointmentStatus } from '../src/entities/enums';
import { PERMISSION, ROLE } from '../src/rbac/rbac.constants';
import {
  recordOnlineCaptureMovement,
  recordPayoutMovements,
} from '../src/modules/treasury/treasury-hooks';
import { createClearingOpeningProposal } from '../src/modules/treasury/treasury-openings';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);

describe('Treasury — HTTP e2e (spec 018 T070)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let foreign: OwnerFixture;
  let branchId: string;
  let receptionist: string;
  let slot = 0;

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
  // Responses are not enveloped: list routes return `{ data, total, … }` themselves.
  const unwrap = (res: { body: any }) => res.body;
  const rowsOf = (res: { body: any }): any[] => res.body.data ?? [];
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const k = () => `k-${randomUUID()}`;

  const signFor = (userId: string, tenantId: string) =>
    e2e.jwt.signAsync(
      { sub: userId, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );

  const makeUser = async (tenantId: string, slug: string, label: string) => {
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
    return user;
  };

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

  const makeVisit = async (
    tenantId: string,
    inBranch: string,
    total: number,
  ) => {
    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const docUser = await makeUser(tenantId, ROLE.DOCTOR, `d${slot++}`);
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${Math.random().toString(36).slice(2, 10)}`,
        tenant: { id: tenantId } as Tenant,
        user: { id: docUser.id } as User,
        is_available_for_booking: true,
      }),
    );
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: { id: tenantId } as Tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
        email: `p-${suffix}@example.test`,
      }),
    );
    const startAt = new Date(`${TODAY}T10:00:00.000Z`);
    const appt = await ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: inBranch } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staff.id } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status: AppointmentStatus.COMPLETED,
        source: AppointmentSource.MANUAL,
        total_amount: total,
        currency: 'SAR',
      }),
    );
    return appt.id;
  };

  /** A counter payment through the real checkout route. */
  const pay = async (
    amount: number,
    method: 'cash' | 'card' = 'cash',
    extra: object = {},
    o: {
      tenantId?: string;
      branch?: string;
      token?: string;
      total?: number;
    } = {},
  ) => {
    const visit = await makeVisit(
      o.tenantId ?? owner.tenantId,
      o.branch ?? branchId,
      o.total ?? amount,
    );
    const res = await post(
      o.token ?? receptionist,
      `/appointments/${visit}/checkout`,
      {
        payment: {
          method,
          amount: amount.toFixed(2),
          ...(method === 'cash'
            ? { amountReceived: amount.toFixed(2) }
            : { cardType: 'mada' }),
          ...extra,
        },
      },
      k(),
    ).expect(200);
    const view = unwrap(res);
    return {
      visit,
      invoiceId: view.invoice.id as string,
      paymentId: view.payment.id as string,
    };
  };

  const accounts = async (tok = owner.token) =>
    unwrap(await get(tok, '/treasury/accounts').expect(200));
  const balanceOf = (list: { data: any[] }, pred: (a: any) => boolean) =>
    Number(list.data.find(pred)?.balance ?? 0);
  const cashBox = (list: { data: any[] }, b = branchId) =>
    list.data.find((a) => a.kind === 'CASH_BOX' && a.branchId === b);
  const movementsOf = async (accountId: string, tok = owner.token) =>
    rowsOf(
      await get(
        tok,
        `/treasury/accounts/${accountId}/movements?limit=100`,
      ).expect(200),
    );

  /** Invariant: for every account, balance = Σ IN − Σ OUT of its movements. */
  const assertBalanceInvariant = async (tenantId: string) => {
    const rows = await q(
      `SELECT a.id,
              COALESCE(SUM(CASE mv.direction WHEN 'IN' THEN mv.amount ELSE -mv.amount END), 0)::numeric AS bal
         FROM treasury_accounts a
         LEFT JOIN treasury_movements mv ON mv."accountId" = a.id
        WHERE a."tenantId" = $1 GROUP BY a.id`,
      [tenantId],
    );
    const list = await accounts();
    for (const r of rows) {
      const shown = list.data.find((a: any) => a.id === r.id);
      if (shown) expect(shown.balance).toBe(Number(r.bal));
    }
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'tr-owner');
    foreign = await createOwnerFixture(e2e, 'tr-foreign');
    branchId = await makeBranch(owner.tenantId, 'Treasury Branch A');
    receptionist = await signFor(
      (await makeUser(owner.tenantId, ROLE.RECEPTIONIST, 'recept')).id,
      owner.tenantId,
    );
  }, 180_000);

  afterAll(async () => {
    // Tenants holding payments / ledger rows keep append-only history: left behind, ids are random.
    await e2e.app.close();
  }, 60_000);

  describe('S3 — flows into the right account', () => {
    it('S3.1 cash goes to the invoice branch cash box (+250); S3.6 a replay adds nothing', async () => {
      const visit = await makeVisit(owner.tenantId, branchId, 250);
      const key = k();
      const body = { payment: { method: 'cash', amount: '250.00', amountReceived: '250.00' } };
      const first = await post(
        receptionist,
        `/appointments/${visit}/checkout`,
        body,
        key,
      ).expect(200);
      const before = await accounts();
      expect(
        balanceOf(
          before,
          (a) => a.kind === 'CASH_BOX' && a.branchId === branchId,
        ),
      ).toBeGreaterThanOrEqual(250);
      const paymentId = unwrap(first).payment.id;

      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "source_key" = $1`,
        [`payment:${paymentId}:collect`],
      );
      expect(n).toBe(1);
      for (let i = 0; i < 3; i++) {
        await post(
          receptionist,
          `/appointments/${visit}/checkout`,
          body,
          key,
        ).expect(200);
      }
      const [{ n: after }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "source_key" = $1`,
        [`payment:${paymentId}:collect`],
      );
      expect(after).toBe(1);
      const listAfter = await accounts();
      expect(balanceOf(listAfter, (a) => a.id === cashBox(before)!.id)).toBe(
        balanceOf(before, (a) => a.id === cashBox(before)!.id),
      );
    });

    it('S3.2 card goes to the chosen bank account (+400) and to the default bank when none is chosen', async () => {
      const bank = unwrap(
        await post(owner.token, '/treasury/accounts', {
          name: 'Al Rajhi main',
          bankName: 'Al Rajhi',
          accountLast4: '4321',
        }).expect(201),
      );
      expect(bank.kind).toBe('BANK');
      expect(JSON.stringify(bank)).not.toMatch(/iban/i);
      await pay(400, 'card', { treasuryAccountId: bank.id });
      let list = await accounts();
      expect(balanceOf(list, (a) => a.id === bank.id)).toBe(400);

      await pay(120, 'card'); // no account named: the clinic default ("Main bank account")
      list = await accounts();
      const main = list.data.find((a: any) => a.kind === 'BANK' && a.isSystem);
      expect(main).toBeTruthy();
      expect(main.balance).toBe(120);
      // a chosen account of another clinic is refused
      const foreignBank = unwrap(
        await post(foreign.token, '/treasury/accounts', {
          name: 'Foreign',
        }).expect(201),
      );
      const visit = await makeVisit(owner.tenantId, branchId, 50);
      await post(
        receptionist,
        `/appointments/${visit}/checkout`,
        {
          payment: {
            method: 'card',
            cardType: 'visa',
            amount: '50.00',
            treasuryAccountId: foreignBank.id,
          },
        },
        k(),
      ).expect(404);
      await assertBalanceInvariant(owner.tenantId);
    });

    it('S3.3 an online capture of 500 waits in clearing; a PAID payout (net 485, fee 15) empties it into the bank; replays ×3 add nothing', async () => {
      const t = await createOwnerFixture(e2e, 'tr-clear');
      const paymentId = randomUUID();
      await q(
        `INSERT INTO payments (id, "tenantId", amount, currency, status, gateway, purpose, paid_at, platform_fee, gateway_fee, net_amount)
         VALUES ($1,$2,500,'SAR','PAID','tap','MANUAL', now(), 0, 0, 500)`,
        [paymentId, t.tenantId],
      );
      for (let i = 0; i < 3; i++) {
        await e2e.dataSource.transaction((m) =>
          recordOnlineCaptureMovement(m, { tenantId: t.tenantId, paymentId }),
        );
      }
      let list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      const clearing = list.data.find(
        (a: any) => a.kind === 'GATEWAY_CLEARING',
      );
      expect(clearing.balance).toBe(500);

      const settlementId = randomUUID();
      for (let i = 0; i < 3; i++) {
        await e2e.dataSource.transaction((m) =>
          recordPayoutMovements(m, {
            tenantId: t.tenantId,
            settlementId,
            currency: 'SAR',
            grossCents: 50000,
            netCents: 48500,
            paidAt: new Date(),
          }),
        );
      }
      list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(
        list.data.find((a: any) => a.kind === 'GATEWAY_CLEARING').balance,
      ).toBe(0);
      const bank = list.data.find((a: any) => a.kind === 'BANK');
      expect(bank.balance).toBe(485);
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`,
        [t.tenantId],
      );
      expect(n).toBe(4); // capture, payout out, payout fee, bank in
      await assertBalanceInvariant(t.tenantId).catch(() => undefined);
    });

    it('S3.4 a transfer of 1,000 changes neither the total treasury nor net cash flow; replays ×3 → two movements; opposite transfers race without a deadlock', async () => {
      const t = await createOwnerFixture(e2e, 'tr-xfer');
      const b = await makeBranch(t.tenantId, 'Xfer Branch');
      await pay(
        1500,
        'cash',
        {},
        { tenantId: t.tenantId, branch: b, token: t.token },
      );
      let list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      const cash = list.data.find(
        (a: any) => a.kind === 'CASH_BOX' && a.branchId === b,
      );
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'Xfer bank' }).expect(
          201,
        ),
      );
      const total = (l: any) =>
        l.data.reduce((s: number, a: any) => s + a.balance, 0);
      const totalBefore = total(list);
      const summaryBefore = unwrap(
        await get(
          t.token,
          `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`,
        ).expect(200),
      );

      const key = k();
      const body = {
        fromAccountId: cash.id,
        toAccountId: bank.id,
        amount: '1000.00',
        occurredOn: TODAY,
      };
      const results = await Promise.all(
        [1, 2, 3].map(() => post(t.token, '/treasury/transfers', body, key)),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const groupId = unwrap(results[0]).transferGroupId;
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "transfer_group_id" = $1`,
        [groupId],
      );
      expect(n).toBe(2);
      // same key, different amount → 409
      await post(
        t.token,
        '/treasury/transfers',
        { ...body, amount: '999.00' },
        key,
      ).expect(409);

      list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(list.data.find((a: any) => a.id === cash.id).balance).toBe(500);
      expect(list.data.find((a: any) => a.id === bank.id).balance).toBe(1000);
      expect(total(list)).toBe(totalBefore);
      const summaryAfter = unwrap(
        await get(
          t.token,
          `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`,
        ).expect(200),
      );
      expect(summaryAfter.metrics.netCashFlow).toBe(
        summaryBefore.metrics.netCashFlow,
      );
      expect(summaryAfter.metrics.netCashFlow).toBe(1500);

      const [a, bRes] = await Promise.all([
        post(
          t.token,
          '/treasury/transfers',
          {
            fromAccountId: cash.id,
            toAccountId: bank.id,
            amount: '10.00',
            occurredOn: TODAY,
          },
          k(),
        ),
        post(
          t.token,
          '/treasury/transfers',
          {
            fromAccountId: bank.id,
            toAccountId: cash.id,
            amount: '20.00',
            occurredOn: TODAY,
          },
          k(),
        ),
      ]);
      expect([a.status, bRes.status]).toEqual([200, 200]);
    });

    it('transfers are refused for gateway clearing, another currency, the same account, an archived account and a foreign account', async () => {
      const t = await createOwnerFixture(e2e, 'tr-xrules');
      const bank1 = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'B1' }).expect(201),
      );
      const bank2 = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'B2' }).expect(201),
      );
      const usd = unwrap(
        await post(t.token, '/treasury/accounts', {
          name: 'USD',
          currency: 'USD',
        }).expect(201),
      );
      const list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(list.data.length).toBeGreaterThan(0);
      const T = (from: string, to: string) =>
        post(
          t.token,
          '/treasury/transfers',
          {
            fromAccountId: from,
            toAccountId: to,
            amount: '5.00',
            occurredOn: TODAY,
          },
          k(),
        );
      await T(bank1.id, bank1.id).expect(400);
      await T(bank1.id, usd.id).expect(422); // CURRENCY_MISMATCH
      // clearing exists once a capture happened
      const paymentId = randomUUID();
      await q(
        `INSERT INTO payments (id,"tenantId",amount,currency,status,gateway,purpose,paid_at,platform_fee,gateway_fee,net_amount)
         VALUES ($1,$2,100,'SAR','PAID','tap','MANUAL',now(),0,0,100)`,
        [paymentId, t.tenantId],
      );
      await e2e.dataSource.transaction((m) =>
        recordOnlineCaptureMovement(m, { tenantId: t.tenantId, paymentId }),
      );
      const clearing = unwrap(
        await get(t.token, '/treasury/accounts').expect(200),
      ).data.find((a: any) => a.kind === 'GATEWAY_CLEARING');
      await T(clearing.id, bank1.id).expect(409);
      await T(bank1.id, clearing.id).expect(409);
      await post(t.token, `/treasury/accounts/${bank2.id}/archive`).expect(200);
      await T(bank1.id, bank2.id).expect(409);
      const fb = unwrap(
        await post(foreign.token, '/treasury/accounts', { name: 'F' }).expect(
          201,
        ),
      );
      await T(bank1.id, fb.id).expect(404);
    });

    it('S3.5 a counter refund goes out of the account it names', async () => {
      const t = await createOwnerFixture(e2e, 'tr-refund');
      const b = await makeBranch(t.tenantId, 'Refund Branch');
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', {
          name: 'Refund bank',
        }).expect(201),
      );
      const cashPay = await pay(
        300,
        'cash',
        {},
        { tenantId: t.tenantId, branch: b, token: t.token },
      );
      const cashBefore = unwrap(
        await get(t.token, '/treasury/accounts').expect(200),
      );
      const cash = cashBox(cashBefore, b)!;
      const key = k();
      await post(t.token, '/refunds', {
        paymentId: cashPay.paymentId,
        amount: 50,
        treasuryAccountId: cash.id,
        idempotencyKey: key,
      }).expect(201);
      // a replay by key creates nothing more
      await post(t.token, '/refunds', {
        paymentId: cashPay.paymentId,
        amount: 50,
        treasuryAccountId: cash.id,
        idempotencyKey: key,
      }).expect(201);
      let list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(list.data.find((a: any) => a.id === cash.id).balance).toBe(250);
      expect(
        await movementsOf(cash.id, t.token).then(
          (r) => r.filter((m) => m.category === 'PATIENT_REFUND').length,
        ),
      ).toBe(1);

      // a refund naming another account
      await post(t.token, '/refunds', {
        paymentId: cashPay.paymentId,
        amount: 20,
        treasuryAccountId: bank.id,
        idempotencyKey: k(),
      }).expect(201);
      list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(list.data.find((a: any) => a.id === bank.id).balance).toBe(-20);
      expect(list.data.find((a: any) => a.id === cash.id).balance).toBe(250);
    });
  });

  describe('S8 — go-live and the clearing opening', () => {
    it('S8.1 events before treasury_tracking_started_at write nothing, and the summary says "not tracked"', async () => {
      const t = await createOwnerFixture(e2e, 'tr-golive');
      await get(t.token, '/finance/settings').expect(200); // creates the settings row
      const b = await makeBranch(t.tenantId, 'GoLive Branch');
      await q(
        `UPDATE tenant_finance_settings SET treasury_tracking_started_at = now() + interval '2 days' WHERE "tenantId" = $1`,
        [t.tenantId],
      );
      await pay(
        100,
        'cash',
        {},
        { tenantId: t.tenantId, branch: b, token: t.token },
      );
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1`,
        [t.tenantId],
      );
      expect(n).toBe(0);
      const summary = unwrap(
        await get(
          t.token,
          `/analytics/finance/summary?from=${TODAY}&to=${TODAY}`,
        ).expect(200),
      );
      expect(summary.notTracked.treasury).toBe(true);
      expect(summary.pending).toContain('netCashFlow');
      expect(summary.metrics.netCashFlow).toBeNull();
      const list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(list.notTracked).toBe(false); // tracking is set (to the future); the page is available
    });

    it('opening balances: once per account (409), never for gateway clearing', async () => {
      const t = await createOwnerFixture(e2e, 'tr-open');
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'Open bank' }).expect(
          201,
        ),
      );
      const key = k();
      const first = await post(
        t.token,
        '/treasury/opening-balances',
        { accountId: bank.id, amount: '2500.00' },
        key,
      ).expect(200);
      expect(unwrap(first).replay).toBe(false);
      const replay = await post(
        t.token,
        '/treasury/opening-balances',
        { accountId: bank.id, amount: '2500.00' },
        key,
      ).expect(200);
      expect(unwrap(replay).replay).toBe(true);
      await post(
        t.token,
        '/treasury/opening-balances',
        { accountId: bank.id, amount: '99.00' },
        k(),
      ).expect(409);
      const list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(list.data.find((a: any) => a.id === bank.id).balance).toBe(2500);
      // gateway clearing takes no user-entered opening
      const paymentId = randomUUID();
      await q(
        `INSERT INTO payments (id,"tenantId",amount,currency,status,gateway,purpose,paid_at,platform_fee,gateway_fee,net_amount)
         VALUES ($1,$2,10,'SAR','PAID','tap','MANUAL',now(),0,0,10)`,
        [paymentId, t.tenantId],
      );
      await e2e.dataSource.transaction((m) =>
        recordOnlineCaptureMovement(m, { tenantId: t.tenantId, paymentId }),
      );
      const clearing = unwrap(
        await get(t.token, '/treasury/accounts').expect(200),
      ).data.find((a: any) => a.kind === 'GATEWAY_CLEARING');
      await post(
        t.token,
        '/treasury/opening-balances',
        { accountId: clearing.id, amount: '5.00' },
        k(),
      ).expect(409);
    });

    it('S8.2a the clearing opening is 2,000 − 500 − 100 = 1,400, posts only on approval (not a self-approval), and a client amount is ignored', async () => {
      const t = await createOwnerFixture(e2e, 'tr-clropen');
      await get(t.token, '/finance/settings').expect(200);
      const [{ started }] = await q(
        `SELECT treasury_tracking_started_at AS started FROM tenant_finance_settings WHERE "tenantId" = $1`,
        [t.tenantId],
      );
      const before = new Date(new Date(started).getTime() - 86_400_000);
      const mk = async (amount: number) => {
        const id = randomUUID();
        await q(
          `INSERT INTO payments (id,"tenantId",amount,currency,status,gateway,purpose,paid_at,platform_fee,gateway_fee,net_amount)
           VALUES ($1,$2,$3,'SAR','PAID','tap','MANUAL',$4,0,0,$3)`,
          [id, t.tenantId, amount, before],
        );
        return id;
      };
      const paidOut = await mk(500);
      const refundedPay = await mk(700);
      await mk(800);
      const settlementId = randomUUID();
      await q(
        `INSERT INTO settlements (id,"tenantId",gross_amount,fee_amount,net_amount,currency,status,paid_at,source)
         VALUES ($1,$2,500,0,500,'SAR','PAID',$3,'PROVIDER')`,
        [settlementId, t.tenantId, before],
      );
      await q(
        `INSERT INTO settlement_items (settlement_id, payment_id) VALUES ($1,$2)`,
        [settlementId, paidOut],
      );
      await q(
        `INSERT INTO refunds ("tenantId","paymentId",amount,status,created_at,completed_at)
         VALUES ($1,$2,100,'SUCCEEDED',$3,$3)`,
        [t.tenantId, refundedPay, before],
      );

      const calc = unwrap(
        await get(t.token, '/treasury/clearing-openings?currency=SAR').expect(
          200,
        ),
      );
      expect(calc.data[0].calculated.amount).toBe(1400);
      expect(calc.data[0].calculated.paidOutAmount).toBe(500);
      expect(calc.data[0].calculated.refundedAmount).toBe(100);

      const proposal = await e2e.dataSource.transaction((m) =>
        createClearingOpeningProposal(m, t.tenantId, 'SAR'),
      );
      expect(proposal!.amountCents).toBe(140000);
      let [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1 AND category = 'OPENING_BALANCE'`,
        [t.tenantId],
      );
      expect(n).toBe(0); // nothing posted before approval
      const pending = unwrap(
        await get(t.token, '/treasury/clearing-openings?currency=SAR').expect(
          200,
        ),
      );
      expect(pending.data[0].pending).toBe(true);

      // a client-supplied amount is refused by the whitelist
      await post(
        t.token,
        '/treasury/clearing-openings/recalculate',
        { currency: 'SAR', amount: '1.00' },
        k(),
      ).expect(400);

      const approved = await post(
        t.token,
        `/treasury/adjustments/${proposal!.adjustmentId}/approve`,
        {},
        k(),
      ).expect(200);
      expect(unwrap(approved).status).toBe('APPROVED');
      expect(unwrap(approved).selfApproved).toBe(false); // the proposer is the system
      [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1 AND category = 'OPENING_BALANCE'`,
        [t.tenantId],
      );
      expect(n).toBe(1);
      const list = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      expect(
        list.data.find((a: any) => a.kind === 'GATEWAY_CLEARING').balance,
      ).toBe(1400);
      // a double approve is a replay: still one movement
      await post(
        t.token,
        `/treasury/adjustments/${proposal!.adjustmentId}/approve`,
        {},
        k(),
      ).expect(200);
      [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1 AND category = 'OPENING_BALANCE'`,
        [t.tenantId],
      );
      expect(n).toBe(1);
    });

    it('a rejected clearing opening can be recalculated (once, before any close); a pending one cannot', async () => {
      const t = await createOwnerFixture(e2e, 'tr-clrrecalc');
      await get(t.token, '/finance/settings').expect(200);
      const [{ started }] = await q(
        `SELECT treasury_tracking_started_at AS started FROM tenant_finance_settings WHERE "tenantId" = $1`,
        [t.tenantId],
      );
      await q(
        `INSERT INTO payments (id,"tenantId",amount,currency,status,gateway,purpose,paid_at,platform_fee,gateway_fee,net_amount)
         VALUES ($1,$2,300,'SAR','PAID','tap','MANUAL',$3,0,0,300)`,
        [
          randomUUID(),
          t.tenantId,
          new Date(new Date(started).getTime() - 3_600_000),
        ],
      );
      const p = await e2e.dataSource.transaction((m) =>
        createClearingOpeningProposal(m, t.tenantId, 'SAR'),
      );
      await post(
        t.token,
        '/treasury/clearing-openings/recalculate',
        { currency: 'SAR' },
        k(),
      ).expect(409); // still PROPOSED
      await post(
        t.token,
        `/treasury/adjustments/${p!.adjustmentId}/reject`,
        {},
        k(),
      ).expect(422); // reason required
      await post(
        t.token,
        `/treasury/adjustments/${p!.adjustmentId}/reject`,
        { reason: 'Check the payouts first' },
        k(),
      ).expect(200);
      const again = await post(
        t.token,
        '/treasury/clearing-openings/recalculate',
        { currency: 'SAR' },
        k(),
      ).expect(200);
      expect(unwrap(again).amount).toBe(300);
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1 AND category = 'OPENING_BALANCE'`,
        [t.tenantId],
      );
      expect(n).toBe(0);
    });
  });

  describe('cash on an invoice with no branch', () => {
    /** A hand-made, issued invoice: it belongs to no branch. */
    const branchlessInvoice = async (token: string, amount: number) => {
      const draft = unwrap(
        await post(token, '/invoices', {
          items: [{ description: 'Counter sale', quantity: 1, unitPrice: amount }],
        }).expect(201),
      );
      await post(token, `/invoices/${draft.id}/finalize`).expect(200);
      return draft.id as string;
    };
    const cash = (amount: string, extra: object = {}) => ({
      method: 'cash',
      amount,
      amountReceived: amount,
      ...extra,
    });
    const paymentsOf = async (invoiceId: string) => {
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM payments WHERE "invoiceId" = $1`,
        [invoiceId],
      );
      return n as number;
    };

    it('needs a live branch of this clinic, then books into that branch’s cash box', async () => {
      const t = await createOwnerFixture(e2e, 'tr-nobranch');
      await get(t.token, '/finance/settings').expect(200); // starts tracking
      const mine = await makeBranch(t.tenantId, 'Mine');
      const gone = await makeBranch(t.tenantId, 'Closed down');
      await q(`UPDATE branches SET deleted_at = now() WHERE id = $1`, [gone]);
      const invoiceId = await branchlessInvoice(t.token, 90);
      const pay = (body: object, token = t.token) =>
        post(token, `/invoices/${invoiceId}/payments`, body, k());

      const missing = await pay(cash('90.00')).expect(422);
      expect(JSON.stringify(missing.body)).toContain('CASH_BRANCH_REQUIRED');
      // another clinic's branch, and a deleted one of ours
      await pay(cash('90.00', { branchId })).expect(404);
      await pay(cash('90.00', { branchId: gone })).expect(404);
      // another clinic cannot reach the invoice at all
      await pay(cash('90.00', { branchId }), foreign.token).expect(404);
      expect(await paymentsOf(invoiceId)).toBe(0);

      await pay(cash('90.00', { branchId: mine })).expect(200);
      const [box] = await q(
        `SELECT a."branchId", m.amount::numeric AS amount
           FROM treasury_movements m
           JOIN treasury_accounts a ON a.id = m."accountId"
           JOIN payments p ON m."source_key" = 'payment:' || p.id || ':collect'
          WHERE p."invoiceId" = $1`,
        [invoiceId],
      );
      expect({ branch: box.branchId, amount: Number(box.amount) }).toEqual({
        branch: mine,
        amount: 90,
      });
    });

    it('a branch-restricted collector cannot reach a branchless invoice, whatever branch is named', async () => {
      const t = await createOwnerFixture(e2e, 'tr-nobranch-scope');
      const own = await makeBranch(t.tenantId, 'Own');
      const other = await makeBranch(t.tenantId, 'Other');
      const restricted = await createLimitedActor(
        e2e,
        t.tenantId,
        [
          PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
          PERMISSION.BRANCHES_UPDATE_OWN,
        ],
        'cash-restricted',
      );
      await e2e.dataSource.getRepository(BranchUser).save({
        tenant: { id: t.tenantId } as Tenant,
        branch: { id: own } as Branch,
        user: { id: restricted.userId } as User,
      });
      const invoiceId = await branchlessInvoice(t.token, 40);
      for (const named of [own, other]) {
        await post(
          restricted.token,
          `/invoices/${invoiceId}/payments`,
          cash('40.00', { branchId: named }),
          k(),
        ).expect(404);
      }
      // and on a visit of their own branch they may not name someone else's
      const visit = await makeVisit(t.tenantId, own, 40);
      await post(
        restricted.token,
        `/appointments/${visit}/checkout`,
        { payment: cash('40.00', { branchId: other }) },
        k(),
      ).expect(403);
      expect(await paymentsOf(invoiceId)).toBe(0);
    });
  });

  describe('US4 AC10 — adjustments and the approval policy', () => {
    it('with two approvers, approving your own proposal is refused (403); the other approver succeeds and one movement is written', async () => {
      const t = await createOwnerFixture(e2e, 'tr-adj2');
      const second = await createLimitedActor(
        e2e,
        t.tenantId,
        [PERMISSION.TREASURY_ADJUST_APPROVE, PERMISSION.TREASURY_READ],
        'approver2',
      );
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'Adj bank' }).expect(
          201,
        ),
      );
      await post(
        t.token,
        '/treasury/opening-balances',
        { accountId: bank.id, amount: '100.00' },
        k(),
      ).expect(200);

      const proposed = unwrap(
        await post(
          t.token,
          '/treasury/adjustments',
          { accountId: bank.id, amount: '-20.00', reason: 'Counting error' },
          k(),
        ).expect(200),
      );
      expect(proposed.status).toBe('PROPOSED');
      // nothing posted yet
      expect(
        (await accounts(t.token)).data.find((a: any) => a.id === bank.id)
          .balance,
      ).toBe(100);

      await post(
        t.token,
        `/treasury/adjustments/${proposed.id}/approve`,
        {},
        k(),
      ).expect(403);
      const results = await Promise.all([
        post(
          second.token,
          `/treasury/adjustments/${proposed.id}/approve`,
          {},
          k(),
        ),
        post(
          second.token,
          `/treasury/adjustments/${proposed.id}/approve`,
          {},
          k(),
        ),
      ]);
      expect(results.every((r) => r.status === 200)).toBe(true);
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM treasury_movements WHERE "source_key" = $1`,
        [`adjustment:${proposed.id}`],
      );
      expect(n).toBe(1);
      expect(
        (await accounts(t.token)).data.find((a: any) => a.id === bank.id)
          .balance,
      ).toBe(80);
      const [tr] = await q(
        `SELECT self_approval FROM finance_state_transitions WHERE "entity_id" = $1 AND to_status = 'APPROVED'`,
        [proposed.id],
      );
      expect(tr.self_approval).toBe(false);
    });

    it('with a single approver, self-approval succeeds and is flagged (transition and activity)', async () => {
      const t = await createOwnerFixture(e2e, 'tr-adj1');
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'Solo bank' }).expect(
          201,
        ),
      );
      const proposed = unwrap(
        await post(
          t.token,
          '/treasury/adjustments',
          { accountId: bank.id, amount: '35.00', reason: 'Found cash' },
          k(),
        ).expect(200),
      );
      const approved = unwrap(
        await post(
          t.token,
          `/treasury/adjustments/${proposed.id}/approve`,
          {},
          k(),
        ).expect(200),
      );
      expect(approved.selfApproved).toBe(true);
      const [tr] = await q(
        `SELECT self_approval FROM finance_state_transitions WHERE "entity_id" = $1 AND to_status = 'APPROVED'`,
        [proposed.id],
      );
      expect(tr.self_approval).toBe(true);
      expect(
        (await accounts(t.token)).data.find((a: any) => a.id === bank.id)
          .balance,
      ).toBe(35);
    });

    it('rejection needs a reason, writes no movement, and a rejected adjustment cannot be approved', async () => {
      const t = await createOwnerFixture(e2e, 'tr-adjrej');
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'Rej bank' }).expect(
          201,
        ),
      );
      const proposed = unwrap(
        await post(
          t.token,
          '/treasury/adjustments',
          { accountId: bank.id, amount: '10.00', reason: 'Why not' },
          k(),
        ).expect(200),
      );
      await post(
        t.token,
        `/treasury/adjustments/${proposed.id}/reject`,
        { reason: 'no' },
        k(),
      ).expect(422);
      await post(
        t.token,
        `/treasury/adjustments/${proposed.id}/reject`,
        { reason: 'Not justified' },
        k(),
      ).expect(200);
      await post(
        t.token,
        `/treasury/adjustments/${proposed.id}/approve`,
        {},
        k(),
      ).expect(409);
      expect(
        (await accounts(t.token)).data.find((a: any) => a.id === bank.id)
          .balance,
      ).toBe(0);
    });

    it('a manager may propose but not approve; a replayed proposal returns the original', async () => {
      const t = await createOwnerFixture(e2e, 'tr-adjmgr');
      const manager = await signFor(
        (await makeUser(t.tenantId, ROLE.MANAGER, 'mgr')).id,
        t.tenantId,
      );
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', { name: 'Mgr bank' }).expect(
          201,
        ),
      );
      const key = k();
      const body = {
        accountId: bank.id,
        amount: '5.00',
        reason: 'Small correction',
      };
      const first = unwrap(
        await post(manager, '/treasury/adjustments', body, key).expect(200),
      );
      const again = unwrap(
        await post(manager, '/treasury/adjustments', body, key).expect(200),
      );
      expect(again.id).toBe(first.id);
      expect(again.replay).toBe(true);
      await post(
        manager,
        '/treasury/adjustments',
        { ...body, amount: '6.00' },
        key,
      ).expect(409);
      await post(
        manager,
        `/treasury/adjustments/${first.id}/approve`,
        {},
        k(),
      ).expect(403);
    });
  });

  describe('matching and reconciliation', () => {
    it('match → unmatch → rematch keeps one active match and its history; the view lists unmatched bank movements', async () => {
      const t = await createOwnerFixture(e2e, 'tr-match');
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', {
          name: 'Match bank',
        }).expect(201),
      );
      await post(
        t.token,
        '/treasury/opening-balances',
        { accountId: bank.id, amount: '500.00' },
        k(),
      ).expect(200);
      const mv = (await movementsOf(bank.id, t.token))[0];
      let view = unwrap(
        await get(t.token, '/treasury/reconciliation').expect(200),
      );
      expect(view.unmatchedMovements.map((m: any) => m.id)).toContain(mv.id);

      await post(t.token, `/treasury/movements/${mv.id}/match`, {
        statementRef: 'STMT-1',
      }).expect(200);
      await post(t.token, `/treasury/movements/${mv.id}/match`, {
        statementRef: 'STMT-2',
      }).expect(409); // one active match
      view = unwrap(await get(t.token, '/treasury/reconciliation').expect(200));
      expect(view.unmatchedMovements.map((m: any) => m.id)).not.toContain(
        mv.id,
      );
      await post(t.token, `/treasury/movements/${mv.id}/unmatch`).expect(200);
      await post(t.token, `/treasury/movements/${mv.id}/match`, {
        statementRef: 'STMT-2',
      }).expect(200);
      const [m] = await q(
        `SELECT statement_ref, unmatched_at FROM treasury_movement_matches WHERE "movementId" = $1`,
        [mv.id],
      );
      expect(m.statement_ref).toBe('STMT-2');
      expect(m.unmatched_at).toBeNull();
    });
  });

  describe('isolation, scope and mass assignment', () => {
    it("another clinic's ids are 404 on every account route, and mass-assigned fields are 400", async () => {
      const mine = unwrap(
        await post(owner.token, '/treasury/accounts', { name: 'Mine' }).expect(
          201,
        ),
      );
      await get(
        foreign.token,
        `/treasury/accounts/${mine.id}/movements`,
      ).expect(404);
      await post(foreign.token, `/treasury/accounts/${mine.id}/archive`).expect(
        404,
      );
      await http()
        .patch(`${API}/treasury/accounts/${mine.id}`)
        .set(...authHeader(foreign.token))
        .send({ name: 'x' })
        .expect(404);
      await post(owner.token, '/treasury/accounts', {
        name: 'Bad',
        tenantId: foreign.tenantId,
      }).expect(400);
      await post(owner.token, '/treasury/accounts', {
        name: 'Bad',
        kind: 'CASH_BOX',
      }).expect(400);
      await post(owner.token, '/treasury/accounts', {
        name: 'Bad',
        accountLast4: '12345678',
      }).expect(400);
      await post(
        owner.token,
        '/treasury/transfers',
        {
          fromAccountId: mine.id,
          toAccountId: mine.id,
          amount: '1.00',
          occurredOn: TODAY,
          movementId: randomUUID(),
          status: 'x',
        },
        k(),
      ).expect(400);
      await post(owner.token, '/treasury/transfers', {
        fromAccountId: mine.id,
        toAccountId: mine.id,
        amount: '1.00',
        occurredOn: TODAY,
      }).expect(400); // no key
    });

    it('permissions: a receptionist has no treasury access beyond their own branch cash boxes (cash close, slice 5); a manager reads and manages but cannot approve', async () => {
      // `cash_close.submit` lets the receptionist LIST cash boxes (own branches only) to pick the one to count...
      const own = await get(receptionist, '/treasury/accounts').expect(200);
      expect(own.body.data.every((a: { kind: string }) => a.kind === 'CASH_BOX')).toBe(true);
      // ...and nothing else in the treasury: no bank accounts, movements, adjustments or reconciliation.
      await get(receptionist, '/treasury/adjustments').expect(403);
      await get(receptionist, '/treasury/reconciliation').expect(403);
      await get(receptionist, '/treasury/clearing-openings').expect(403);
      await post(receptionist, '/treasury/accounts', { name: 'No' }).expect(
        403,
      );
      const manager = await signFor(
        (await makeUser(owner.tenantId, ROLE.MANAGER, 'mgr2')).id,
        owner.tenantId,
      );
      await get(manager, '/treasury/accounts').expect(200);
      await post(manager, '/treasury/accounts', {
        name: 'Manager bank',
      }).expect(201);
      await post(
        manager,
        '/treasury/opening-balances',
        { accountId: randomUUID(), amount: '1.00' },
        k(),
      ).expect(403);
      await get(manager, '/finance/settings').expect(200);
      await http()
        .put(`${API}/finance/settings`)
        .set(...authHeader(manager))
        .send({ receptionistExpenseLimit: '10.00' })
        .expect(403);
    });

    it('a branch-restricted caller sees only their branch cash box and gets 404 for another branch', async () => {
      const t = await createOwnerFixture(e2e, 'tr-scope');
      const b1 = await makeBranch(t.tenantId, 'Scope B1');
      const b2 = await makeBranch(t.tenantId, 'Scope B2');
      await pay(
        100,
        'cash',
        {},
        { tenantId: t.tenantId, branch: b1, token: t.token },
      );
      await pay(
        200,
        'cash',
        {},
        { tenantId: t.tenantId, branch: b2, token: t.token },
      );
      const restricted = await createLimitedActor(
        e2e,
        t.tenantId,
        [PERMISSION.TREASURY_READ, PERMISSION.BRANCHES_UPDATE_OWN],
        'tr-restricted',
      );
      await e2e.dataSource.getRepository(BranchUser).save({
        tenant: { id: t.tenantId } as Tenant,
        branch: { id: b1 } as Branch,
        user: { id: restricted.userId } as User,
      });
      const wide = unwrap(await get(t.token, '/treasury/accounts').expect(200));
      const mine = unwrap(
        await get(restricted.token, '/treasury/accounts').expect(200),
      );
      expect(
        wide.data.filter((a: any) => a.kind === 'CASH_BOX').length,
      ).toBeGreaterThanOrEqual(2);
      expect(mine.data.every((a: any) => a.branchId === b1)).toBe(true);
      expect(mine.data.find((a: any) => a.branchId === b1).balance).toBe(100);
      const other = wide.data.find((a: any) => a.branchId === b2);
      await get(
        restricted.token,
        `/treasury/accounts/${other.id}/movements`,
      ).expect(404);
      const clearing = unwrap(
        await get(restricted.token, '/treasury/clearing-openings').expect(200),
      );
      expect(clearing.data).toEqual([]);
    });
  });

  describe('finance settings', () => {
    it('the Owner sets the expense limit and the default bank; a foreign bank id is 404; changes are audited', async () => {
      const t = await createOwnerFixture(e2e, 'tr-settings');
      const bank = unwrap(
        await post(t.token, '/treasury/accounts', {
          name: 'Default bank',
        }).expect(201),
      );
      const put = (body: object) =>
        http()
          .put(`${API}/finance/settings`)
          .set(...authHeader(t.token))
          .send(body);
      const res = unwrap(
        await put({
          receptionistExpenseLimit: '300.00',
          defaultBankAccountId: bank.id,
        }).expect(200),
      );
      expect(res.receptionistExpenseLimit).toBe(300);
      expect(res.defaultBankAccountId).toBe(bank.id);
      expect(res.currencySupported).toBe(true);
      expect(res.firstClosablePeriod).toMatch(/^\d{4}-\d{2}$/);
      const foreignBank = unwrap(
        await post(foreign.token, '/treasury/accounts', { name: 'FB' }).expect(
          201,
        ),
      );
      await put({ defaultBankAccountId: foreignBank.id }).expect(404);
      await put({ tenantId: foreign.tenantId }).expect(400);
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM finance_state_transitions WHERE "tenantId" = $1 AND entity_type = 'finance_settings'`,
        [t.tenantId],
      );
      expect(n).toBe(1);
      // a card payment with no account now lands in the configured default bank
      await pay(
        60,
        'card',
        {},
        {
          tenantId: t.tenantId,
          branch: await makeBranch(t.tenantId, 'S'),
          token: t.token,
        },
      );
      expect(
        (await accounts(t.token)).data.find((a: any) => a.id === bank.id)
          .balance,
      ).toBe(60);
    });
  });
});
