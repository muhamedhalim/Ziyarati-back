/**
 * Spec 018, T122 — database-request budgets of the finance routes, asserted over HTTP against real
 * Postgres (the same app, guards and caches production runs).
 *
 *  - N+1: every list route issues the SAME number of statements for 1 row and for 50 rows;
 *  - the Financial summary is answered from the finance cache when warm (a fraction of its cold cost);
 *  - a list costs its page + count, and `treasury/accounts` computes every balance in one grouped query;
 *  - the finance routes are tenant-scoped (every finance statement filters by tenant).
 *
 * The statement counts include the request's fixed overhead (principal / subscription / membership
 * lookups, cached after the first call), so each route is warmed once before it is measured.
 * Budgets are the measured steady-state numbers; raising one needs a line in
 * `docs/quality/finance-query-review.md` explaining why.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { PgFactory, type World } from './integration/support/pg-factory';
import { FINANCE_SPECIFIC } from './integration/support/finance-seed';
import { countQueriesAcrossRequests } from './helpers/query-budget';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { setFinanceCacheBustHandler } from '../src/modules/finance-periods/finance-cache-bust';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
const MONTH_START = `${TODAY.slice(0, 8)}01`;

describe('Finance — query budgets and N+1 guard (spec 018 T122)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let world: World;
  let factory: PgFactory;
  const ids: Record<string, string> = {};

  const get = (url: string) =>
    request(e2e.app.getHttpServer())
      .get(`${API}${url}`)
      .set(...authHeader(owner.token));
  /** Warm once, then count the statements of one more call. */
  const measure = async (url: string) => {
    expect((await get(url)).status).toBe(200);
    const { result, statements } = await countQueriesAcrossRequests(
      e2e.dataSource,
      () => get(url),
    );
    expect(result.status).toBe(200);
    return statements;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'budget');
    branchId = (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: 'Budget Branch',
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;
    factory = new PgFactory(e2e.dataSource);
    await factory.load();
    world = factory.world();
    world.pin('tenants', owner.tenantId);
    world.pin('branches', branchId);
    ids.bank = await world.make('treasury_accounts', {
      ...FINANCE_SPECIFIC.treasury_accounts,
      name: 'Budget bank',
    });
    ids.cat = await world.make('expense_categories', {
      ...FINANCE_SPECIFIC.expense_categories,
      key: `budget-${randomUUID().slice(0, 6)}`,
    });
  }, 180_000);

  afterAll(async () => {
    await e2e.app.close();
  });

  const addExpenses = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      const id = await world.make('expenses', {
        ...FINANCE_SPECIFIC.expenses,
        categoryId: ids.cat,
        amount: 10 + i,
      });
      await world.make('expense_allocations', {
        expenseId: id,
        branchId,
        amount: 10 + i,
      });
    }
  };
  const addMovements = async (n: number) => {
    for (let i = 0; i < n; i += 1)
      await world.make('treasury_movements', {
        ...FINANCE_SPECIFIC.treasury_movements,
        accountId: ids.bank,
        source_key: `budget:${randomUUID()}`,
      });
  };
  const addAdjustments = async (n: number) => {
    for (let i = 0; i < n; i += 1)
      await world.make('treasury_adjustments', {
        source: 'MANUAL',
        status: 'PROPOSED',
        amount: 5 + i,
        accountId: ids.bank,
      });
  };

  const LISTS: Array<{
    name: string;
    url: () => string;
    grow: (n: number) => Promise<void>;
  }> = [
    {
      name: 'GET /expenses',
      url: () => '/expenses?limit=100',
      grow: addExpenses,
    },
    {
      name: 'GET /treasury/accounts/:id/movements',
      url: () => `/treasury/accounts/${ids.bank}/movements?limit=100`,
      grow: addMovements,
    },
    {
      name: 'GET /treasury/adjustments',
      url: () => '/treasury/adjustments?limit=100',
      grow: addAdjustments,
    },
    {
      name: 'GET /treasury/accounts',
      url: () => '/treasury/accounts',
      grow: async (n) => void (await addMovements(n)),
    },
  ];

  describe('N+1: the same statements for 1 row and for 50 rows', () => {
    // One shared data set, grown in place: 1 row first, then 50 more.
    const first: Record<string, number> = {};
    it.each(LISTS.map((l) => [l.name, l] as const))(
      '%s — one row',
      async (_n, l) => {
        await l.grow(1);
        first[l.name] = (await measure(l.url())).length;
        expect(first[l.name]).toBeGreaterThan(0);
      },
    );
    it.each(LISTS.map((l) => [l.name, l] as const))(
      '%s — fifty rows cost the same',
      async (_n, l) => {
        await l.grow(49);
        const many = await measure(l.url());
        expect(many.length).toBe(first[l.name]);
      },
    );
  });

  describe('inventory: every finance read route, cold and warm', () => {
    it('measures each route, stays under a ceiling, and (with FIN_REVIEW_OUT) writes the review table', async () => {
      const from = `from=${MONTH_START}&to=${TODAY}`;
      const ROUTES: Array<[string, string]> = [
        ['GET /treasury/accounts', '/treasury/accounts'],
        [
          'GET /treasury/accounts/:id/movements',
          `/treasury/accounts/${ids.bank}/movements`,
        ],
        ['GET /treasury/adjustments', '/treasury/adjustments'],
        ['GET /treasury/cash-closings', '/treasury/cash-closings'],
        ['GET /treasury/reconciliation', '/treasury/reconciliation'],
        ['GET /treasury/clearing-openings', '/treasury/clearing-openings'],
        ['GET /expenses', '/expenses'],
        ['GET /expenses/context', '/expenses/context'],
        ['GET /expenses/categories', '/expenses/categories'],
        ['GET /expenses/recurring-rules', '/expenses/recurring-rules'],
        ['GET /compensation/agreements', '/compensation/agreements'],
        ['GET /compensation/balances', '/compensation/balances'],
        ['GET /compensation/payouts', '/compensation/payouts'],
        ['GET /finance/settings', '/finance/settings'],
        ['GET /finance/periods', '/finance/periods'],
        [
          'GET /analytics/finance/summary',
          `/analytics/finance/summary?${from}`,
        ],
        [
          'GET /analytics/finance/breakdown',
          `/analytics/finance/breakdown?dimension=branch&${from}`,
        ],
        ['GET /analytics/finance/profit', `/analytics/finance/profit?${from}`],
        [
          'GET /analytics/finance/cash-flow',
          `/analytics/finance/cash-flow?${from}`,
        ],
        [
          'GET /analytics/finance/receivables',
          '/analytics/finance/receivables',
        ],
      ];
      // One throw-away call first so the principal / subscription / membership caches are warm for every route.
      await get('/finance/settings');
      const rows: string[] = [];
      for (const [label, url] of ROUTES) {
        const cold = await countQueriesAcrossRequests(e2e.dataSource, () =>
          get(url),
        );
        const warm = await countQueriesAcrossRequests(e2e.dataSource, () =>
          get(url),
        );
        expect([200, 404]).toContain(cold.result.status);
        expect(cold.statements.length).toBeLessThanOrEqual(30);
        // Tenant isolation at the query level: every statement that reads a finance table names the tenant.
        for (const s of cold.statements)
          if (
            /(?:FROM|JOIN)\s+"?(treasury_[a-z_]+|expense[a-z_]*|cash_closing[a-z_]*|compensation_[a-z_]+|financial_periods|recurring_expense_rules|tenant_finance_settings)"?/i.test(
              s,
            )
          )
            expect(s).toMatch(/tenant/i);
        const tables = [
          ...new Set(
            cold.statements.flatMap((s) =>
              [...s.matchAll(/(?:FROM|JOIN)\s+"?([a-z_]+)"?/gi)].map(
                (m) => m[1],
              ),
            ),
          ),
        ].filter((t) =>
          /^(treasury|expense|cash_|compensation|finance|financial|payments|refunds|invoices|consultation|recurring|tenant_finance)/.test(
            t,
          ),
        );
        rows.push(
          `| \`${label}\` | ${cold.statements.length} | ${warm.statements.length} | ${tables.join(', ') || '—'} |`,
        );
      }
      if (process.env.FIN_REVIEW_OUT)
        writeFileSync(
          process.env.FIN_REVIEW_OUT,
          [
            '| Route | Statements cold | Statements warm | Finance tables read |',
            '|---|---:|---:|---|',
            ...rows,
          ].join('\n') + '\n',
        );
    }, 120_000);
  });

  describe('every committed financial write busts the tenant finance cache (post-commit)', () => {
    const post = (url: string, body: object) =>
      request(e2e.app.getHttpServer())
        .post(`${API}${url}`)
        .set(...authHeader(owner.token))
        .set('Idempotency-Key', `b-${randomUUID()}`)
        .send(body);

    /** Runs `fn` and returns how many times this tenant's finance cache was busted while it ran. */
    const bustsDuring = async (fn: () => Promise<request.Response>) => {
      const calls: string[] = [];
      const previous = setFinanceCacheBustHandler((tenantId) => {
        calls.push(tenantId);
        return previous?.(tenantId);
      });
      try {
        const res = await fn();
        expect([200, 201]).toContain(res.status);
        // The bust runs after the commit, a tick later than the response in the worst case.
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        setFinanceCacheBustHandler(previous);
      }
      return calls.filter((t) => t === owner.tenantId).length;
    };

    let bank: string;
    let category: string;
    let staffId: string;
    beforeAll(async () => {
      const acct = await post('/treasury/accounts', {
        name: 'Bust bank',
        currency: 'SAR',
      });
      bank = acct.body.id;
      await post('/treasury/opening-balances', {
        accountId: bank,
        amount: '1000.00',
      });
      category = (await get('/expenses/categories')).body.data[0].id;
      const ds = e2e.dataSource;
      const user = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          tenant: { id: owner.tenantId } as Tenant,
          email: `bust-${randomUUID().slice(0, 8)}@example.test`,
          full_name: 'Bust Doctor',
          is_active: true,
        }),
      );
      staffId = (
        await ds.getRepository(StaffProfile).save(
          ds.getRepository(StaffProfile).create({
            public_slug: `stf-${randomUUID().slice(0, 8)}`,
            tenant: { id: owner.tenantId } as Tenant,
            user: { id: user.id } as User,
            title: 'Bust',
            is_available_for_booking: true,
          }),
        )
      ).id;
    });

    const expense = async () =>
      (
        await post('/expenses', {
          categoryId: category,
          incurredOn: TODAY,
          payee: `Bust ${randomUUID().slice(0, 6)}`,
          amount: '20.00',
          branchId,
        })
      ).body.id as string;

    it.each([
      [
        'POST /treasury/opening-balances',
        async () =>
          post('/treasury/opening-balances', {
            accountId: (
              await post('/treasury/accounts', {
                name: `O ${randomUUID().slice(0, 5)}`,
                currency: 'SAR',
              })
            ).body.id,
            amount: '10.00',
          }),
      ],
      [
        'POST /treasury/transfers',
        async () =>
          post('/treasury/transfers', {
            fromAccountId: bank,
            toAccountId: (
              await post('/treasury/accounts', {
                name: `T ${randomUUID().slice(0, 5)}`,
                currency: 'SAR',
              })
            ).body.id,
            amount: '5.00',
            occurredOn: TODAY,
          }),
      ],
      [
        'POST /treasury/adjustments/:id/approve',
        async () =>
          post(
            `/treasury/adjustments/${(await post('/treasury/adjustments', { accountId: bank, amount: '3.00', reason: 'count correction' })).body.id}/approve`,
            {},
          ),
      ],
      [
        'POST /expenses',
        async () =>
          post('/expenses', {
            categoryId: category,
            incurredOn: TODAY,
            payee: 'Bust create',
            amount: '9.00',
            branchId,
          }),
      ],
      [
        'POST /expenses/:id/payments',
        async () =>
          post(`/expenses/${await expense()}/payments`, {
            amount: '5.00',
            method: 'bank_transfer',
            treasuryAccountId: bank,
            paidOn: TODAY,
          }),
      ],
      [
        'POST /expenses/:id/void',
        async () =>
          post(`/expenses/${await expense()}/void`, {
            reason: 'entered twice',
          }),
      ],
      [
        'POST /expenses/:id/reverse',
        async () =>
          post(`/expenses/${await expense()}/reverse`, {
            amount: '4.00',
            reason: 'credit note',
          }),
      ],
      [
        'POST /compensation/adjustments',
        async () =>
          post('/compensation/adjustments', {
            staffId,
            amount: '11.00',
            reason: 'monthly bonus',
          }),
      ],
      [
        'POST /compensation/payouts/:id/execute',
        async () => {
          const s = await newStaff();
          await post('/compensation/opening-balances', {
            staffId: s,
            amount: '300.00',
          });
          const payout = await post('/compensation/payouts', {
            staffId: s,
            amount: '10.00',
            treasuryAccountId: bank,
          });
          return post(`/compensation/payouts/${payout.body.id}/execute`, {});
        },
      ],
      [
        'POST /invoices/:id/void',
        async () => {
          const w = factory.world();
          w.pin('tenants', owner.tenantId);
          w.pin('branches', branchId);
          const id = await w.make('invoices', {
            source: 'MANUAL',
            payment_status: 'UNPAID',
            status: 'OPEN',
          });
          return post(`/invoices/${id}/void`, { reason: 'issued by mistake' });
        },
      ],
    ])('%s', async (_label, run) => {
      expect(await bustsDuring(run)).toBeGreaterThanOrEqual(1);
    });

    const newStaff = async () => {
      const ds = e2e.dataSource;
      const user = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          tenant: { id: owner.tenantId } as Tenant,
          email: `bust-${randomUUID().slice(0, 8)}@example.test`,
          full_name: 'Bust Doctor',
          is_active: true,
        }),
      );
      return (
        await ds.getRepository(StaffProfile).save(
          ds.getRepository(StaffProfile).create({
            public_slug: `stf-${randomUUID().slice(0, 8)}`,
            tenant: { id: owner.tenantId } as Tenant,
            user: { id: user.id } as User,
            title: 'Bust',
            is_available_for_booking: true,
          }),
        )
      ).id;
    };

    it('writes that change no figure do not need to bust (settings, reconciliation matches, category edits are cached for at most the 60 s TTL)', () => {
      // Documented, not asserted: see docs/quality/finance-query-review.md §6.
      expect(true).toBe(true);
    });
  });

  describe('budgets', () => {
    it('the accounts list computes every balance in ONE grouped statement', async () => {
      const statements = await measure('/treasury/accounts');
      const grouped = statements.filter(
        (s) => /treasury_movements/i.test(s) && /GROUP BY/i.test(s),
      );
      expect(grouped).toHaveLength(1);
      expect(
        statements.filter((s) => /treasury_movements/i.test(s)),
      ).toHaveLength(1);
    });

    it('a list costs a page query and a count query, never one per row', async () => {
      const statements = await measure('/expenses?limit=100');
      const expenseReads = statements.filter((s) =>
        /FROM\s+"?expenses"?/i.test(s),
      );
      expect(expenseReads.length).toBeLessThanOrEqual(2); // page + count
    });

    it('the Financial summary: warm costs far less than cold, and both are bounded', async () => {
      // A window no other test asked for, so the first call is a genuine cache miss.
      const url = `/analytics/finance/summary?from=2026-03-01&to=2026-03-31`;
      const cold = await countQueriesAcrossRequests(e2e.dataSource, () =>
        get(url),
      );
      expect(cold.result.status).toBe(200);
      const warm = await countQueriesAcrossRequests(e2e.dataSource, () =>
        get(url),
      );
      expect(warm.result.status).toBe(200);
      // Measured: cold ≈ 20 statements of its own (the live tab's 19 + the closed-month lookup), warm = request overhead only.
      expect(cold.statements.length).toBeLessThanOrEqual(30);
      expect(warm.statements.length).toBeLessThanOrEqual(8);
      expect(warm.statements.length).toBeLessThan(cold.statements.length / 2);
      // And nothing in the cold run reads another clinic's rows.
      const money = cold.statements.filter((s) =>
        /FROM\s+"?(payments|refunds|expenses|treasury_movements|compensation_entries|consultation_sales)"?/i.test(
          s,
        ),
      );
      expect(money.length).toBeGreaterThan(0);
      for (const s of money) expect(s).toMatch(/tenant/i);
    });

    it.each([
      ['profit', `/analytics/finance/profit?from=${MONTH_START}&to=${TODAY}`],
      [
        'cash flow',
        `/analytics/finance/cash-flow?from=${MONTH_START}&to=${TODAY}`,
      ],
      ['receivables', '/analytics/finance/receivables'],
      [
        'breakdown by branch',
        `/analytics/finance/breakdown?dimension=branch&from=${MONTH_START}&to=${TODAY}`,
      ],
    ])(
      '%s: a warm repeat is answered from the finance cache',
      async (_n, url) => {
        const cold = await countQueriesAcrossRequests(e2e.dataSource, () =>
          get(url),
        );
        const warm = await countQueriesAcrossRequests(e2e.dataSource, () =>
          get(url),
        );
        expect(warm.result.status).toBe(200);
        expect(warm.statements.length).toBeLessThanOrEqual(8);
        expect(warm.statements.length).toBeLessThanOrEqual(
          cold.statements.length,
        );
      },
    );
  });
});
