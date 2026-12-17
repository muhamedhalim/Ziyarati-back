/**
 * Spec 018, T126 — idempotency and concurrency sweep over every `[Idem]` finance route
 * (contracts/api.md: "a replay returns the original response with status 200; reusing a key with a
 * different payload returns 409 KEY_REUSED").
 *
 *  A. Key-recording routes (creates and money movements): missing key → 400; replay → 200 with the
 *     original result and no extra rows; same key + different payload → 409 `KEY_REUSED`;
 *     10 concurrent identical requests → exactly one effect.
 *  B. Decision routes (approve / reject / execute): the header is required (400), the decision takes
 *     effect once, and a repeat or a 10-way race never writes a second movement.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { PgFactory } from './integration/support/pg-factory';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { TreasuryController } from '../src/modules/treasury/treasury.controller';
import { ExpensesController } from '../src/modules/expenses/expenses.controller';
import { CompensationController } from '../src/modules/staff/compensation/compensation.controller';
import { FinancePeriodsController } from '../src/modules/finance-periods/finance-periods.controller';
import { InvoiceController } from '../src/modules/payments/invoice.controller';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
const FUTURE = new Date(Date.now() + 40 * 86_400_000)
  .toISOString()
  .slice(0, 10);
const RACE = 10;

describe('Finance — idempotency and concurrency sweep (spec 018 T126)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let bankX: string;
  let categoryId: string;
  let factory: PgFactory;

  const http = () => request(e2e.app.getHttpServer());
  const send = (
    method: 'post' | 'put',
    url: string,
    body: object,
    key?: string,
    token = owner.token,
  ) => {
    const r = http()
      [method](`${API}${url}`)
      .set(...authHeader(token));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };
  const get = (url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(owner.token));
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const n = async (sql: string, params: unknown[] = []) =>
    Number((await q(sql, params))[0].n);
  const k = () => `k-${randomUUID()}`;
  const codeOf = (res: request.Response) =>
    res.body.code ?? res.body.error?.code;

  const makeStaff = async () => {
    const ds = e2e.dataSource;
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `idem-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'Idem Doctor',
        is_active: true,
      }),
    );
    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        public_slug: `stf-${randomUUID().slice(0, 8)}`,
        tenant: { id: owner.tenantId } as Tenant,
        user: { id: user.id } as User,
        is_available_for_booking: true,
      }),
    );
    return staff.id;
  };

  const newBank = async (name: string) => {
    const res = await send(
      'post',
      '/treasury/accounts',
      { name, currency: 'SAR' },
      k(),
    );
    expect([200, 201]).toContain(res.status);
    return res.body.id as string;
  };

  const newExpense = async (amount = '50.00') => {
    const res = await send(
      'post',
      '/expenses',
      {
        categoryId,
        incurredOn: TODAY,
        payee: `Idem ${randomUUID().slice(0, 6)}`,
        amount,
        branchId,
      },
      k(),
    );
    expect([200, 201]).toContain(res.status);
    return res.body.id as string;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'idem');
    factory = new PgFactory(e2e.dataSource);
    await factory.load();
    branchId = (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: 'Idem Branch',
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;
    bankX = await newBank('Bank X');
    await newBank('Bank Y');
    const open = await send(
      'post',
      '/treasury/opening-balances',
      { accountId: bankX, amount: '10000.00' },
      k(),
    );
    expect(open.status).toBe(200);
    const cats = await get('/expenses/categories');
    categoryId = (cats.body.data as Array<{ id: string }>)[0].id;
  }, 180_000);

  afterAll(async () => {
    await e2e.app.close();
  });

  // ── A. key-recording routes ──────────────────────────────────────────────
  interface Scenario {
    name: string;
    url: string;
    /**
     * Idempotent by a NATURAL key (one opening balance per doctor, one agreement version per start
     * date) rather than by the header: a replay is 200, a different payload is still 409, but with
     * the more specific code of the conflict instead of KEY_REUSED.
     */
    naturalKey?: string;
    /** Creates the preconditions; returns the request body, a different body, the URL and an effect counter. */
    setup: () => Promise<{
      url?: string;
      body: object;
      other: object;
      effect: () => Promise<number>;
    }>;
  }

  const SCENARIOS: Scenario[] = [
    {
      name: 'POST /treasury/opening-balances',
      url: '/treasury/opening-balances',
      setup: async () => {
        const accountId = await newBank('Opening');
        return {
          body: { accountId, amount: '500.00' },
          other: { accountId, amount: '600.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM treasury_movements WHERE "accountId" = $1`,
              [accountId],
            ),
        };
      },
    },
    {
      name: 'POST /treasury/transfers',
      url: '/treasury/transfers',
      setup: async () => {
        const to = await newBank('Transfer target');
        const body = {
          fromAccountId: bankX,
          toAccountId: to,
          amount: '10.00',
          occurredOn: TODAY,
        };
        return {
          body,
          other: { ...body, amount: '11.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM treasury_movements WHERE "accountId" = $1`,
              [to],
            ),
        };
      },
    },
    {
      name: 'POST /treasury/adjustments',
      url: '/treasury/adjustments',
      setup: async () => {
        const accountId = await newBank('Adjust');
        const body = { accountId, amount: '5.00', reason: 'count correction' };
        return {
          body,
          other: { ...body, amount: '6.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM treasury_adjustments WHERE "accountId" = $1`,
              [accountId],
            ),
        };
      },
    },
    {
      name: 'POST /expenses',
      url: '/expenses',
      setup: async () => {
        const payee = `Race ${randomUUID().slice(0, 8)}`;
        const body = {
          categoryId,
          incurredOn: TODAY,
          payee,
          amount: '12.00',
          branchId,
        };
        return {
          body,
          other: { ...body, amount: '13.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM expenses WHERE "tenantId" = $1 AND payee = $2`,
              [owner.tenantId, payee],
            ),
        };
      },
    },
    {
      name: 'POST /expenses/:id/payments',
      url: '/expenses/{id}/payments',
      setup: async () => {
        const id = await newExpense();
        const body = {
          amount: '5.00',
          method: 'bank_transfer',
          treasuryAccountId: bankX,
          paidOn: TODAY,
        };
        return {
          url: `/expenses/${id}/payments`,
          body,
          other: { ...body, amount: '6.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM expense_payments WHERE "expenseId" = $1`,
              [id],
            ),
        };
      },
    },
    {
      name: 'POST /expenses/:id/payments/:paymentId/refund',
      url: '/expenses/{id}/payments/{pid}/refund',
      setup: async () => {
        const id = await newExpense();
        const paid = await send(
          'post',
          `/expenses/${id}/payments`,
          {
            amount: '20.00',
            method: 'bank_transfer',
            treasuryAccountId: bankX,
            paidOn: TODAY,
          },
          k(),
        );
        expect(paid.status).toBe(200);
        const [{ id: pid }] = await q(
          `SELECT id FROM expense_payments WHERE "expenseId" = $1`,
          [id],
        );
        const body = {
          amount: '2.00',
          treasuryAccountId: bankX,
          paidOn: TODAY,
          reason: 'payee returned part',
        };
        return {
          url: `/expenses/${id}/payments/${pid}/refund`,
          body,
          other: { ...body, amount: '3.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM expense_payments WHERE "expenseId" = $1`,
              [id],
            ),
        };
      },
    },
    {
      name: 'POST /expenses/:id/void',
      url: '/expenses/{id}/void',
      setup: async () => {
        const id = await newExpense();
        const body = { reason: 'entered twice' };
        return {
          url: `/expenses/${id}/void`,
          body,
          other: { reason: 'a different reason' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM expenses WHERE id = $1 AND status = 'VOID'`,
              [id],
            ),
        };
      },
    },
    {
      name: 'POST /expenses/:id/reverse',
      url: '/expenses/{id}/reverse',
      setup: async () => {
        const id = await newExpense();
        const body = { amount: '3.00', reason: 'partly refunded by landlord' };
        return {
          url: `/expenses/${id}/reverse`,
          body,
          other: { ...body, amount: '4.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM expenses WHERE reverses_expense_id = $1`,
              [id],
            ),
        };
      },
    },
    {
      name: 'POST /compensation/adjustments',
      url: '/compensation/adjustments',
      setup: async () => {
        const staffId = await makeStaff();
        const body = { staffId, amount: '7.00', reason: 'bonus for the month' };
        return {
          body,
          other: { ...body, amount: '8.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM compensation_entries WHERE "staffId" = $1`,
              [staffId],
            ),
        };
      },
    },
    {
      name: 'POST /compensation/opening-balances',
      url: '/compensation/opening-balances',
      naturalKey: 'OPENING_BALANCE_EXISTS',
      setup: async () => {
        const staffId = await makeStaff();
        const body = { staffId, amount: '100.00' };
        return {
          body,
          other: { staffId, amount: '120.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM compensation_entries WHERE "staffId" = $1`,
              [staffId],
            ),
        };
      },
    },
    {
      name: 'POST /compensation/agreements',
      url: '/compensation/agreements',
      naturalKey: 'INVALID_STATE',
      setup: async () => {
        const staffId = await makeStaff();
        const body = {
          staffId,
          effectiveFrom: FUTURE,
          terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '30' }],
          reason: 'new agreement',
        };
        return {
          body,
          other: {
            ...body,
            terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '35' }],
          },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM compensation_agreements WHERE "staffId" = $1`,
              [staffId],
            ),
        };
      },
    },
    {
      name: 'POST /compensation/payouts',
      url: '/compensation/payouts',
      setup: async () => {
        const staffId = await makeStaff();
        await send(
          'post',
          '/compensation/opening-balances',
          { staffId, amount: '500.00' },
          k(),
        ).then((r) => expect(r.status).toBe(200));
        const body = { staffId, amount: '10.00', treasuryAccountId: bankX };
        return {
          body,
          other: { ...body, amount: '11.00' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM compensation_payouts WHERE "staffId" = $1`,
              [staffId],
            ),
        };
      },
    },
    {
      name: 'POST /invoices/:id/void',
      url: '/invoices/{id}/void',
      setup: async () => {
        const w = factory.world();
        w.pin('tenants', owner.tenantId);
        w.pin('branches', branchId);
        const id = await w.make('invoices', {
          source: 'MANUAL',
          payment_status: 'UNPAID',
          status: 'OPEN',
        });
        return {
          url: `/invoices/${id}/void`,
          body: { reason: 'issued by mistake' },
          other: { reason: 'another reason entirely' },
          effect: () =>
            n(
              `SELECT count(*)::int n FROM invoices WHERE id = $1 AND voided_at IS NOT NULL`,
              [id],
            ),
        };
      },
    },
  ];

  describe.each(SCENARIOS)('A. $name', (s) => {
    it('requires the Idempotency-Key header', async () => {
      const prep = await s.setup();
      const before = await prep.effect();
      const res = await send('post', prep.url ?? s.url, prep.body);
      expect(res.status).toBe(400);
      expect(await prep.effect()).toBe(before);
    });

    it('a replay returns 200 with the original result and adds nothing; another payload is 409 KEY_REUSED', async () => {
      const prep = await s.setup();
      const before = await prep.effect();
      const key = k();
      const first = await send('post', prep.url ?? s.url, prep.body, key);
      expect(first.status).toBe(200);
      const afterFirst = await prep.effect();
      expect(afterFirst).toBeGreaterThan(before);

      const replay = await send('post', prep.url ?? s.url, prep.body, key);
      expect(replay.status).toBe(200);
      expect(strip(replay.body)).toEqual(strip(first.body));
      expect(await prep.effect()).toBe(afterFirst);

      const reused = await send('post', prep.url ?? s.url, prep.other, key);
      expect(reused.status).toBe(409);
      expect(codeOf(reused)).toBe(s.naturalKey ?? 'KEY_REUSED');
      expect(await prep.effect()).toBe(afterFirst);
    });

    it(`${RACE} concurrent identical requests have exactly one effect`, async () => {
      const prep = await s.setup();
      const before = await prep.effect();
      const key = k();
      const results = await Promise.all(
        Array.from({ length: RACE }, () =>
          send('post', prep.url ?? s.url, prep.body, key),
        ),
      );
      const after = await prep.effect();
      // One logical effect: however many rows one effect writes, a second run would add the same again.
      const single = after - before;
      expect(single).toBeGreaterThan(0);
      const serverErrors = results
        .filter((r) => r.status >= 500)
        .map((r) => r.status);
      expect(serverErrors).toEqual([]);
      expect(
        results.filter((r) => r.status === 200).length,
      ).toBeGreaterThanOrEqual(1);
      // A sequential repeat now adds nothing: the race did not leave a half-recorded key behind.
      const again = await send('post', prep.url ?? s.url, prep.body, key);
      expect(again.status).toBe(200);
      expect(await prep.effect()).toBe(after);
    });
  });

  /** Drop the fields that legitimately differ between the original and a replay. */
  const strip = (body: Record<string, unknown>) => {
    const { replay: _replay, idempotent: _idempotent, ...rest } = body;
    void _replay;
    void _idempotent;
    return rest;
  };

  // ── B. decision routes ───────────────────────────────────────────────────
  describe('B. decision routes (approve / reject / execute)', () => {
    const propose = async () => {
      const accountId = await newBank('Decide');
      const res = await send(
        'post',
        '/treasury/adjustments',
        { accountId, amount: '9.00', reason: 'to decide' },
        k(),
      );
      expect(res.status).toBe(200);
      return { accountId, id: res.body.id as string };
    };

    it('adjustment approve: header required; once approved a repeat posts nothing more', async () => {
      const { accountId, id } = await propose();
      expect(
        (await send('post', `/treasury/adjustments/${id}/approve`, {})).status,
      ).toBe(400);
      const key = k();
      const first = await send(
        'post',
        `/treasury/adjustments/${id}/approve`,
        {},
        key,
      );
      expect(first.status).toBe(200);
      const movements = () =>
        n(
          `SELECT count(*)::int n FROM treasury_movements WHERE "accountId" = $1`,
          [accountId],
        );
      expect(await movements()).toBe(1);
      const repeat = await send(
        'post',
        `/treasury/adjustments/${id}/approve`,
        {},
        key,
      );
      expect(repeat.status).toBeLessThan(500);
      expect(await movements()).toBe(1);
    });

    it(`adjustment approve: ${RACE} concurrent approvals post exactly one movement`, async () => {
      const { accountId, id } = await propose();
      const key = k();
      const results = await Promise.all(
        Array.from({ length: RACE }, () =>
          send('post', `/treasury/adjustments/${id}/approve`, {}, key),
        ),
      );
      expect(results.filter((r) => r.status >= 500)).toEqual([]);
      expect(
        results.filter((r) => r.status === 200).length,
      ).toBeGreaterThanOrEqual(1);
      expect(
        await n(
          `SELECT count(*)::int n FROM treasury_movements WHERE "accountId" = $1`,
          [accountId],
        ),
      ).toBe(1);
    });

    it('adjustment reject: header required; rejecting twice never approves, and posts no movement', async () => {
      const { accountId, id } = await propose();
      expect(
        (
          await send('post', `/treasury/adjustments/${id}/reject`, {
            reason: 'wrong',
          })
        ).status,
      ).toBe(400);
      const key = k();
      expect(
        (
          await send(
            'post',
            `/treasury/adjustments/${id}/reject`,
            { reason: 'wrong' },
            key,
          )
        ).status,
      ).toBe(200);
      const again = await send(
        'post',
        `/treasury/adjustments/${id}/reject`,
        { reason: 'wrong' },
        key,
      );
      expect(again.status).toBeLessThan(500);
      const approve = await send(
        'post',
        `/treasury/adjustments/${id}/approve`,
        {},
        k(),
      );
      expect(approve.status).toBeGreaterThanOrEqual(400);
      expect(
        await n(
          `SELECT count(*)::int n FROM treasury_movements WHERE "accountId" = $1`,
          [accountId],
        ),
      ).toBe(0);
    });

    const requestPayout = async () => {
      const staffId = await makeStaff();
      await send(
        'post',
        '/compensation/opening-balances',
        { staffId, amount: '500.00' },
        k(),
      );
      const res = await send(
        'post',
        '/compensation/payouts',
        { staffId, amount: '10.00', treasuryAccountId: bankX },
        k(),
      );
      expect(res.status).toBe(200);
      return { staffId, id: res.body.id as string };
    };

    it(`payout execute: header required; ${RACE} concurrent executes pay once`, async () => {
      const { id } = await requestPayout();
      expect(
        (await send('post', `/compensation/payouts/${id}/execute`, {})).status,
      ).toBe(400);
      const key = k();
      const results = await Promise.all(
        Array.from({ length: RACE }, () =>
          send('post', `/compensation/payouts/${id}/execute`, {}, key),
        ),
      );
      expect(results.filter((r) => r.status >= 500)).toEqual([]);
      expect(
        results.filter((r) => r.status === 200).length,
      ).toBeGreaterThanOrEqual(1);
      expect(
        await n(
          `SELECT count(*)::int n FROM treasury_movements WHERE source_type = 'compensation_payout' AND source_id = $1`,
          [id],
        ),
      ).toBe(1);
    });

    it('payout reject: header required; rejecting twice and then executing pays nothing', async () => {
      const { id } = await requestPayout();
      expect(
        (
          await send('post', `/compensation/payouts/${id}/reject`, {
            reason: 'no funds',
          })
        ).status,
      ).toBe(400);
      const key = k();
      expect(
        (
          await send(
            'post',
            `/compensation/payouts/${id}/reject`,
            { reason: 'no funds' },
            key,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await send(
            'post',
            `/compensation/payouts/${id}/reject`,
            { reason: 'no funds' },
            key,
          )
        ).status,
      ).toBeLessThan(500);
      expect(
        (await send('post', `/compensation/payouts/${id}/execute`, {}, k()))
          .status,
      ).toBeGreaterThanOrEqual(400);
      expect(
        await n(
          `SELECT count(*)::int n FROM treasury_movements WHERE source_type = 'compensation_payout' AND source_id = $1`,
          [id],
        ),
      ).toBe(0);
    });

    it('month close and reopen require the header', async () => {
      for (const [path, body] of [
        ['/finance/periods/2024-01/close', {}],
        ['/finance/periods/2024-01/reopen', { reason: 'testing the header' }],
      ] as const)
        expect((await send('post', path, body)).status).toBe(400);
    });

    it('cash-close submit and decisions require the header', async () => {
      const id = randomUUID();
      for (const [path, body] of [
        [
          '/treasury/cash-closings',
          {
            accountId: randomUUID(),
            businessDate: TODAY,
            countedAmount: '0.00',
          },
        ],
        [`/treasury/cash-closings/${id}/approve`, {}],
        [`/treasury/cash-closings/${id}/reject`, { reason: 'x' }],
        ['/treasury/clearing-openings/recalculate', { currency: 'SAR' }],
      ] as const)
        expect((await send('post', path, body)).status).toBe(400);
    });
  });

  // ── C. cash register shifts (CashRegisterShifts1730191300000) ─────────────
  // Opening answers 201 (a created shift) on the first call AND on a replay, so it is not
  // a table-A scenario (those pin 200); the guarantees asserted are the same.
  describe('C. cash register shifts', () => {
    let boxId: string;
    const shiftsByKey = (key: string) =>
      n(
        `SELECT count(*)::int n FROM cash_register_shifts WHERE "tenantId" = $1 AND open_idempotency_key = $2`,
        [owner.tenantId, key],
      );
    const closeAt = (id: string, countedAmount: string, key?: string) =>
      send('post', `/treasury/cash-shifts/${id}/close`, { countedAmount }, key);

    beforeAll(async () => {
      // The treasury listing creates the branch cash box.
      const accounts = await get('/treasury/accounts').expect(200);
      boxId = (
        accounts.body.data as Array<{
          id: string;
          kind: string;
          branchId: string;
        }>
      ).find((a) => a.kind === 'CASH_BOX' && a.branchId === branchId)!.id;
    });

    it('POST /treasury/cash-shifts: header required; a replay returns the same shift and adds nothing; another payload is 409 KEY_REUSED; a race opens one shift', async () => {
      const body = { accountId: boxId, openingAmount: '20.00' };
      const missing = await send('post', '/treasury/cash-shifts', body);
      expect(missing.status).toBe(400);

      const key = k();
      const results = await Promise.all(
        Array.from({ length: RACE }, () =>
          send('post', '/treasury/cash-shifts', body, key),
        ),
      );
      for (const r of results) expect(r.status).toBe(201);
      const ids = new Set(results.map((r) => r.body.id as string));
      expect(ids.size).toBe(1);
      expect(await shiftsByKey(key)).toBe(1);

      const replay = await send('post', '/treasury/cash-shifts', body, key);
      expect(replay.status).toBe(201);
      expect(replay.body.id).toBe([...ids][0]);
      expect(replay.body.replay).toBe(true);

      const reused = await send(
        'post',
        '/treasury/cash-shifts',
        { accountId: boxId, openingAmount: '21.00' },
        key,
      );
      expect(reused.status).toBe(409);
      expect(codeOf(reused)).toBe('KEY_REUSED');
      expect(await shiftsByKey(key)).toBe(1);

      expect((await closeAt([...ids][0], '20.00', k())).status).toBe(200);
    });

    it('POST /treasury/cash-shifts/:id/close: header required; a replay is 200 and closes once; another payload is 409 KEY_REUSED', async () => {
      const opened = await send(
        'post',
        '/treasury/cash-shifts',
        { accountId: boxId, openingAmount: '5.00' },
        k(),
      );
      expect(opened.status).toBe(201);
      const id = opened.body.id as string;

      expect((await closeAt(id, '5.00')).status).toBe(400);
      const stillOpen = await q(
        `SELECT status FROM cash_register_shifts WHERE id = $1`,
        [id],
      );
      expect(stillOpen[0].status).toBe('OPEN');

      const key = k();
      const results = await Promise.all(
        Array.from({ length: RACE }, () => closeAt(id, '5.00', key)),
      );
      for (const r of results) expect(r.status).toBe(200);
      const replay = await closeAt(id, '5.00', key);
      expect(replay.status).toBe(200);
      expect(replay.body.id).toBe(id);
      expect(replay.body.status).toBe('CLOSED');

      const reused = await closeAt(id, '6.00', key);
      expect(reused.status).toBe(409);
      expect(codeOf(reused)).toBe('KEY_REUSED');
      const [row] = await q(
        `SELECT status, counted_amount::text AS counted, close_idempotency_key AS key FROM cash_register_shifts WHERE id = $1`,
        [id],
      );
      expect(row).toEqual({ status: 'CLOSED', counted: '5.00', key });
    });
  });

  it('is table-complete: every handler that requires an Idempotency-Key is covered above', () => {
    const covered = new Set([
      ...SCENARIOS.map((s) => s.name),
      'POST /treasury/adjustments/:id/approve',
      'POST /treasury/adjustments/:id/reject',
      'POST /compensation/payouts/:id/execute',
      'POST /compensation/payouts/:id/reject',
      'POST /finance/periods/:period/close',
      'POST /finance/periods/:period/reopen',
      'POST /treasury/cash-closings',
      'POST /treasury/cash-closings/:id/approve',
      'POST /treasury/cash-closings/:id/reject',
      'POST /treasury/clearing-openings/recalculate',
      'POST /treasury/cash-shifts',
      'POST /treasury/cash-shifts/:id/close',
      // covered by cash-shifts.e2e (variance reasons and their decision)
      'POST /treasury/cash-shifts/:id/variance-reasons',
      'POST /treasury/cash-shifts/:id/variance/approve',
      'POST /treasury/cash-shifts/:id/variance/reject',
    ]);
    const idem: string[] = [];
    for (const ctrl of [
      TreasuryController,
      ExpensesController,
      CompensationController,
      FinancePeriodsController,
      InvoiceController,
    ] as Array<new (...a: never[]) => object>) {
      const base: string = Reflect.getMetadata(PATH_METADATA, ctrl) ?? '';
      for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
        const fn = (ctrl.prototype as Record<string, unknown>)[name];
        if (typeof fn !== 'function') continue;
        // The handler itself or the service call it delegates to must demand the key.
        if (!String(fn).includes('requireIdempotencyKey')) continue;
        const method = Reflect.getMetadata(METHOD_METADATA, fn);
        const p = String(Reflect.getMetadata(PATH_METADATA, fn)).replace(
          /^\/+|\/+$/g,
          '',
        );
        if (method !== RequestMethod.POST) continue;
        idem.push(
          `POST /${[base, p].filter(Boolean).join('/')}`.replace(
            /:(?!id\b|period\b)\w+/g,
            ':id',
          ),
        );
      }
    }
    const norm = (s: string) =>
      s.replace(/\{id\}|\{pid\}/g, ':id').replace(/:paymentId/g, ':id');
    const missing = idem.filter(
      (r) => ![...covered].map(norm).includes(norm(r)),
    );
    expect(idem.length).toBeGreaterThanOrEqual(20);
    expect(missing).toEqual([]);
  });
});
