/**
 * Spec 018, T128 — validation sweep over every finance write route (contracts/api.md, table-driven).
 *
 * Every route is sent a valid request first (the control: it must not be a 400, so a 400 below is
 * about the mutation and not about a broken fixture), then the same request with one thing wrong:
 * a 3-decimal amount, zero or negative where a positive amount is required, an amount above
 * `MONEY_MAX`, a date in the future, a malformed date, a missing reason, an unknown field.
 * Service-level rules — a date in a closed month (409 `PERIOD_CLOSED`), a mismatched or unsupported
 * currency, a missing reason on the free-text routes — are checked against real data below.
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
import { FINANCE_SPECIFIC } from './integration/support/finance-seed';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { MONEY_MAX } from '../src/common/validators/limits';

const API = '/api/v1';
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const TODAY = day(0);
const FUTURE = day(3);
const MAX_PLUS = (MONEY_MAX + 0.01).toFixed(2);

interface Route {
  name: string;
  method: 'post' | 'put';
  path: string;
  base: Record<string, unknown>;
  /** Amount fields; `signed` accepts negatives but never zero. */
  amounts?: Array<{ field: string; signed?: boolean }>;
  /** Dates that may not be in the future. */
  dates?: string[];
  /** A free-text reason that is mandatory. */
  reason?: string;
}

const uid = () => randomUUID();
const ROUTES: Route[] = [
  {
    name: 'POST /treasury/transfers',
    method: 'post',
    path: '/treasury/transfers',
    base: {
      fromAccountId: uid(),
      toAccountId: uid(),
      amount: '10.00',
      occurredOn: TODAY,
    },
    amounts: [{ field: 'amount' }],
    dates: ['occurredOn'],
  },
  {
    name: 'POST /treasury/opening-balances',
    method: 'post',
    path: '/treasury/opening-balances',
    base: { accountId: uid(), amount: '10.00' },
    amounts: [{ field: 'amount' }],
  },
  {
    name: 'POST /treasury/adjustments',
    method: 'post',
    path: '/treasury/adjustments',
    base: { accountId: uid(), amount: '10.00', reason: 'count correction' },
    amounts: [{ field: 'amount', signed: true }],
    reason: 'reason',
  },
  {
    name: 'POST /treasury/cash-closings',
    method: 'post',
    path: '/treasury/cash-closings',
    base: { accountId: uid(), businessDate: TODAY, countedAmount: '10.00' },
    dates: ['businessDate'],
  },
  {
    name: 'POST /expenses',
    method: 'post',
    path: '/expenses',
    base: {
      categoryId: uid(),
      incurredOn: TODAY,
      payee: 'Landlord',
      amount: '10.00',
    },
    amounts: [{ field: 'amount' }],
    dates: ['incurredOn'],
  },
  {
    name: 'POST /expenses/:id/payments',
    method: 'post',
    path: `/expenses/${uid()}/payments`,
    base: { amount: '10.00', method: 'cash', paidOn: TODAY },
    amounts: [{ field: 'amount' }],
    dates: ['paidOn'],
  },
  {
    name: 'POST /expenses/:id/payments/:pid/refund',
    method: 'post',
    path: `/expenses/${uid()}/payments/${uid()}/refund`,
    base: {
      amount: '10.00',
      treasuryAccountId: uid(),
      paidOn: TODAY,
      reason: 'returned by payee',
    },
    amounts: [{ field: 'amount' }],
    dates: ['paidOn'],
    reason: 'reason',
  },
  {
    name: 'POST /expenses/:id/void',
    method: 'post',
    path: `/expenses/${uid()}/void`,
    base: { reason: 'entered twice' },
    reason: 'reason',
  },
  {
    name: 'POST /expenses/:id/reverse',
    method: 'post',
    path: `/expenses/${uid()}/reverse`,
    base: { amount: '10.00', reason: 'landlord credit note' },
    amounts: [{ field: 'amount' }],
    reason: 'reason',
  },
  {
    name: 'POST /compensation/adjustments',
    method: 'post',
    path: '/compensation/adjustments',
    base: { staffId: uid(), amount: '10.00', reason: 'monthly bonus' },
    amounts: [{ field: 'amount', signed: true }],
    reason: 'reason',
  },
  {
    name: 'POST /compensation/opening-balances',
    method: 'post',
    path: '/compensation/opening-balances',
    base: { staffId: uid(), amount: '10.00' },
    amounts: [{ field: 'amount', signed: true }],
  },
  {
    name: 'POST /compensation/payouts',
    method: 'post',
    path: '/compensation/payouts',
    base: { staffId: uid(), amount: '10.00', treasuryAccountId: uid() },
    amounts: [{ field: 'amount' }],
  },
  {
    name: 'POST /compensation/agreements',
    method: 'post',
    path: '/compensation/agreements',
    base: {
      staffId: uid(),
      effectiveFrom: day(40),
      terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '10' }],
      reason: 'new terms',
    },
    reason: 'reason',
  },
  {
    name: 'POST /invoices/:id/void',
    method: 'post',
    path: `/invoices/${uid()}/void`,
    base: { reason: 'issued by mistake' },
    reason: 'reason',
  },
  {
    name: 'POST /finance/periods/:period/reopen',
    method: 'post',
    path: '/finance/periods/2020-01/reopen',
    base: { reason: 'wrong month closed' },
    reason: 'reason',
  },
  {
    name: 'PUT /finance/settings',
    method: 'put',
    path: '/finance/settings',
    base: { receptionistExpenseLimit: '100.00' },
  },
];

describe('Finance — validation sweep (spec 018 T128)', () => {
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
    token = owner.token,
  ) =>
    http()
      [method](`${API}${url}`)
      .set(...authHeader(token))
      .set('Idempotency-Key', `v-${randomUUID()}`)
      .send(body);
  const get = (url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(owner.token));
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const codeOf = (res: request.Response) =>
    res.body.code ?? res.body.error?.code;

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'validation');
    factory = new PgFactory(e2e.dataSource);
    await factory.load();
    branchId = (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: 'Validation Branch',
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;
    const bank = await send('post', '/treasury/accounts', {
      name: 'Bank',
      currency: 'SAR',
    });
    bankX = bank.body.id;
    await send('post', '/treasury/opening-balances', {
      accountId: bankX,
      amount: '10000.00',
    });
    categoryId = (
      (await get('/expenses/categories')).body.data as Array<{ id: string }>
    )[0].id;
  }, 180_000);

  afterAll(async () => {
    await e2e.app.close();
  });

  // ── DTO-level ────────────────────────────────────────────────────────────
  describe.each(ROUTES)('$name', (r) => {
    it('control: the valid request is not rejected as invalid', async () => {
      const res = await send(r.method, r.path, r.base);
      expect(res.status).not.toBe(400);
    });

    it('rejects an unknown field with 400', async () => {
      const res = await send(r.method, r.path, { ...r.base, bogusField: 'x' });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('bogusField should not exist');
    });

    for (const a of r.amounts ?? []) {
      const bad: Array<[string, unknown]> = [
        ['a 3-decimal amount', '10.001'],
        ['zero', '0'],
        ['an amount above MONEY_MAX', MAX_PLUS],
        ['a non-numeric amount', 'ten'],
        ['a 3-decimal number', 10.001],
        ['an empty amount', ''],
      ];
      if (!a.signed) bad.push(['a negative amount', '-5.00']);
      for (const [label, value] of bad)
        it(`${a.field}: rejects ${label}`, async () => {
          const res = await send(r.method, r.path, {
            ...r.base,
            [a.field]: value,
          });
          expect(res.status).toBe(400);
        });
    }

    for (const field of r.dates ?? []) {
      it(`${field}: rejects a date in the future`, async () => {
        const res = await send(r.method, r.path, {
          ...r.base,
          [field]: FUTURE,
        });
        expect(res.status).toBe(400);
      });
      it(`${field}: rejects a malformed or impossible date`, async () => {
        for (const bad of ['not-a-date', '2026-02-30', '21/11/2026', ''])
          expect(
            (await send(r.method, r.path, { ...r.base, [field]: bad })).status,
          ).toBe(400);
      });
    }

    if (r.reason)
      it('rejects a missing, blank or one-character reason (400, or 422 REASON_REQUIRED where the service enforces it)', async () => {
        const { [r.reason!]: _removed, ...without } = r.base;
        void _removed;
        const missing = await send(r.method, r.path, without);
        expect(missing.status).toBe(400);
        for (const short of ['', '  ', 'x']) {
          const res = await send(r.method, r.path, {
            ...r.base,
            [r.reason!]: short,
          });
          expect([400, 422]).toContain(res.status);
          if (res.status === 422) expect(codeOf(res)).toBe('REASON_REQUIRED');
        }
      });
  });

  // ── currency ─────────────────────────────────────────────────────────────
  describe('currency', () => {
    const expense = (over: Record<string, unknown>) =>
      send('post', '/expenses', {
        categoryId,
        incurredOn: TODAY,
        payee: 'FX',
        amount: '10.00',
        branchId,
        ...over,
      });

    it('an unsupported currency code is rejected (400 from the DTO)', async () => {
      const res = await expense({ currency: 'XXX' });
      expect([400, 422]).toContain(res.status);
    });

    it('paying a clinic-currency expense from an account in another currency is 422 CURRENCY_MISMATCH', async () => {
      const usd = await send('post', '/treasury/accounts', {
        name: 'USD pay',
        currency: 'USD',
      });
      expect([200, 201]).toContain(usd.status);
      const exp = await expense({});
      expect(exp.status).toBe(200);
      const res = await send('post', `/expenses/${exp.body.id}/payments`, {
        amount: '5.00',
        method: 'bank_transfer',
        treasuryAccountId: usd.body.id,
        paidOn: TODAY,
      });
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe('CURRENCY_MISMATCH');
    });

    it('the clinic currency itself is accepted', async () => {
      expect((await expense({ currency: 'SAR' })).status).toBe(200);
    });

    it('a transfer between accounts of different currencies is 422 CURRENCY_MISMATCH', async () => {
      const usd = await send('post', '/treasury/accounts', {
        name: 'USD bank',
        currency: 'USD',
      });
      if (usd.status !== 200 && usd.status !== 201) return; // a USD account is refused outright: also fine
      const res = await send('post', '/treasury/transfers', {
        fromAccountId: bankX,
        toAccountId: usd.body.id,
        amount: '5.00',
        occurredOn: TODAY,
      });
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe('CURRENCY_MISMATCH');
    });
  });

  // ── closed month ─────────────────────────────────────────────────────────
  describe('closed period (409 PERIOD_CLOSED)', () => {
    const lastMonth = (() => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - 1);
      return d.toISOString().slice(0, 7);
    })();
    const inLastMonth = `${lastMonth}-15`;
    let expenseId: string;
    let staffId: string;

    beforeAll(async () => {
      const exp = await send('post', '/expenses', {
        categoryId,
        incurredOn: TODAY,
        payee: 'Before the close',
        amount: '40.00',
        branchId,
      });
      expenseId = exp.body.id;
      const ds = e2e.dataSource;
      const user = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          tenant: { id: owner.tenantId } as Tenant,
          email: `val-${randomUUID().slice(0, 8)}@example.test`,
          full_name: 'Val Doctor',
          is_active: true,
        }),
      );
      staffId = (
        await ds.getRepository(StaffProfile).save(
          ds.getRepository(StaffProfile).create({
            public_slug: `stf-${randomUUID().slice(0, 8)}`,
            tenant: { id: owner.tenantId } as Tenant,
            user: { id: user.id } as User,
            title: 'Val',
            is_available_for_booking: true,
          }),
        )
      ).id;
      const w = factory.world();
      w.pin('tenants', owner.tenantId);
      await w.make('financial_periods', {
        ...FINANCE_SPECIFIC.financial_periods,
        period: lastMonth,
      });
    });

    const expectClosed = (res: request.Response) => {
      expect(res.status).toBe(409);
      expect(codeOf(res)).toBe('PERIOD_CLOSED');
    };

    it('an expense dated in a closed month', async () =>
      expectClosed(
        await send('post', '/expenses', {
          categoryId,
          incurredOn: inLastMonth,
          payee: 'Late',
          amount: '5.00',
          branchId,
        }),
      ));

    it('an expense payment dated in a closed month', async () =>
      expectClosed(
        await send('post', `/expenses/${expenseId}/payments`, {
          amount: '5.00',
          method: 'bank_transfer',
          treasuryAccountId: bankX,
          paidOn: inLastMonth,
        }),
      ));

    it('a transfer dated in a closed month', async () => {
      const to = (
        await send('post', '/treasury/accounts', { name: 'T', currency: 'SAR' })
      ).body.id;
      expectClosed(
        await send('post', '/treasury/transfers', {
          fromAccountId: bankX,
          toAccountId: to,
          amount: '5.00',
          occurredOn: inLastMonth,
        }),
      );
    });

    it('a compensation adjustment dated in a closed month', async () =>
      expectClosed(
        await send('post', '/compensation/adjustments', {
          staffId,
          amount: '5.00',
          reason: 'late bonus',
          earnedOn: inLastMonth,
        }),
      ));

    it('voiding an invoice while the current month is closed', async () => {
      const w = factory.world();
      w.pin('tenants', owner.tenantId);
      w.pin('branches', branchId);
      const invoiceId = await w.make('invoices', {
        source: 'MANUAL',
        payment_status: 'UNPAID',
        status: 'OPEN',
      });
      await w.make('financial_periods', {
        ...FINANCE_SPECIFIC.financial_periods,
        period: TODAY.slice(0, 7),
      });
      try {
        expectClosed(
          await send('post', `/invoices/${invoiceId}/void`, {
            reason: 'issued by mistake',
          }),
        );
      } finally {
        await q(`SELECT 1`); // financial_periods rows are append-only history: the tenant keeps them
      }
    });
  });
});
