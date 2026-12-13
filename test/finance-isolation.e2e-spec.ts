/**
 * Spec 018, T125 — tenant and branch isolation sweep (quickstart S9, FR-060–FR-073, SC-006).
 *
 *  - Clinic B's ids used by clinic A's OWNER give 404 on every finance route that takes an id
 *    (never 403, never 200: A cannot learn that the id exists);
 *  - a branch manager's foreign `branchId` filter gives 403 on every branch-filtered read, and
 *    their own branch is allowed;
 *  - a branch manager sees no other branch in lists, details or analytics;
 *  - mass assignment of server-owned fields is rejected with 400 (`forbidNonWhitelisted`);
 *  - captured logs hold no bank details or compensation figures.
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
import { PgFactory, type World } from './integration/support/pg-factory';
import { FINANCE_SPECIFIC } from './integration/support/finance-seed';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { BranchUser } from '../src/entities/Multi Branch/BranchUser';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { ROLE } from '../src/rbac/rbac.constants';

const API = '/api/v1';
const TODAY = new Date().toISOString().slice(0, 10);
const MONTH_START = `${TODAY.slice(0, 8)}01`;

describe('Finance — tenant and branch isolation (spec 018 T125)', () => {
  let e2e: E2eApp;
  let a: OwnerFixture;
  let b: OwnerFixture;
  let branchA1: string;
  let branchA2: string;
  let branchB: string;
  let bm: { userId: string; token: string };
  /** Clinic B's rows, by kind. */
  const bIds: Record<string, string> = {};
  const logs: string[] = [];
  const restore: Array<() => void> = [];

  const http = () => request(e2e.app.getHttpServer());
  const call = (
    method: 'get' | 'post' | 'put' | 'patch',
    token: string,
    url: string,
    body: object = {},
  ) => {
    const r = http()
      [method](`${API}${url}`)
      .set(...authHeader(token));
    if (method === 'get') return r;
    return r.set('Idempotency-Key', `i-${randomUUID()}`).send(body);
  };
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);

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

  /** Clinic B's rows, written straight into the tables (real FKs, real CHECKs). */
  const seedClinicB = async () => {
    const f = new PgFactory(e2e.dataSource);
    await f.load();
    const w: World = f.world();
    w.pin('tenants', b.tenantId);
    w.pin('branches', branchB);
    bIds.acct = await w.make(
      'treasury_accounts',
      FINANCE_SPECIFIC.treasury_accounts,
    );
    bIds.mov = await w.make(
      'treasury_movements',
      FINANCE_SPECIFIC.treasury_movements,
    );
    bIds.adj = await w.make('treasury_adjustments', {
      source: 'MANUAL',
      status: 'PROPOSED',
      amount: 5,
    });
    const box = await w.make('treasury_accounts', {
      kind: 'CASH_BOX',
      currency: 'SAR',
      name: 'Box',
      branchId: branchB,
    });
    bIds.close = await w.make('cash_closings', {
      accountId: box,
      branchId: branchB,
      latest_submission_id: null,
    });
    bIds.cat = await w.make(
      'expense_categories',
      FINANCE_SPECIFIC.expense_categories,
    );
    bIds.exp = await w.make('expenses', {
      ...FINANCE_SPECIFIC.expenses,
      categoryId: bIds.cat,
    });
    bIds.pay = await w.make('expense_payments', {
      expenseId: bIds.exp,
      method: 'cash',
    });
    bIds.rule = await w.make('recurring_expense_rules', {
      ...FINANCE_SPECIFIC.recurring_expense_rules,
      categoryId: bIds.cat,
      // Ended, so the shared recurring-expense generator (which sweeps every tenant) never picks it up.
      status: 'ENDED',
    });
    bIds.staff = await w.make('staff_profiles', {
      public_slug: `iso-${randomUUID()}`.slice(0, 40),
    });
    bIds.payout = await w.make('compensation_payouts', {});
    bIds.inv = await w.make('invoices', {
      source: 'MANUAL',
      payment_status: 'UNPAID',
    });
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    // Capture everything the process writes while this suite runs (log-leak assertion).
    for (const stream of [process.stdout, process.stderr] as const) {
      const orig = stream.write.bind(stream);
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(String(chunk));
        return (orig as (...x: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
      restore.push(() => (stream.write = orig as typeof stream.write));
    }
    a = await createOwnerFixture(e2e, 'iso-a');
    b = await createOwnerFixture(e2e, 'iso-b');
    branchA1 = await makeBranch(a.tenantId, 'A1');
    branchA2 = await makeBranch(a.tenantId, 'A2');
    branchB = await makeBranch(b.tenantId, 'B1');

    const ds = e2e.dataSource;
    const suffix = randomUUID().slice(0, 8);
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: a.tenantId } as Tenant,
        email: `bm-${suffix}@example.test`,
        full_name: `BM ${suffix}`,
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, user.id, ROLE.BRANCH_MANAGER);
    await ds.getRepository(BranchUser).save({
      tenant: { id: a.tenantId } as Tenant,
      branch: { id: branchA1 } as Branch,
      user: { id: user.id } as User,
    });
    bm = { userId: user.id, token: await signFor(user.id, a.tenantId) };
    await seedClinicB();
  }, 180_000);

  afterAll(async () => {
    restore.forEach((r) => r());
    await e2e.app.close();
  });

  // ── 1. clinic B's ids → 404 ──────────────────────────────────────────────
  const reason = { reason: 'because of a test' };
  const FOREIGN: Array<[string, string, string, object?]> = [
    ['patch', '/treasury/accounts/{acct}', 'rename', { name: 'x' }],
    ['post', '/treasury/accounts/{acct}/archive', 'archive'],
    ['get', '/treasury/accounts/{acct}/movements', 'movements'],
    ['post', '/treasury/adjustments/{adj}/approve', 'approve adjustment', {}],
    ['post', '/treasury/adjustments/{adj}/reject', 'reject adjustment', reason],
    ['post', '/treasury/cash-closings/{close}/approve', 'approve close', {}],
    ['post', '/treasury/cash-closings/{close}/reject', 'reject close', reason],
    [
      'post',
      '/treasury/movements/{mov}/match',
      'match',
      { statementRef: 'ref-1' },
    ],
    ['post', '/treasury/movements/{mov}/unmatch', 'unmatch', {}],
    ['get', '/expenses/{exp}', 'expense detail'],
    ['get', '/expenses/{exp}/receipt', 'receipt'],
    [
      'post',
      '/expenses/{exp}/payments',
      'pay',
      { amount: '1.00', method: 'cash', paidOn: TODAY },
    ],
    [
      'post',
      '/expenses/{exp}/payments/{pay}/refund',
      'refund payment',
      {
        amount: '1.00',
        treasuryAccountId: randomUUID(),
        paidOn: TODAY,
        ...reason,
      },
    ],
    ['post', '/expenses/{exp}/reverse', 'reverse', reason],
    ['post', '/expenses/{exp}/void', 'void', reason],
    [
      'patch',
      '/expenses/categories/{cat}',
      'edit category',
      { name: 'renamed' },
    ],
    ['post', '/expenses/categories/{cat}/archive', 'archive category'],
    ['post', '/expenses/recurring-rules/{rule}/end', 'end rule', {}],
    ['post', '/expenses/recurring-rules/{rule}/pause', 'pause rule', {}],
    ['post', '/expenses/recurring-rules/{rule}/resume', 'resume rule', {}],
    ['get', '/compensation/statements/{staff}', 'statement'],
    ['post', '/compensation/payouts/{payout}/execute', 'execute payout', {}],
    ['post', '/compensation/payouts/{payout}/reject', 'reject payout', reason],
    ['post', '/invoices/{inv}/void', 'void invoice', reason],
  ];
  const fill = (path: string) =>
    path.replace(/\{(\w+)\}/g, (_m, k: string) => bIds[k]);

  it('seeded a real row of clinic B for every id the routes take', () => {
    for (const k of [
      'acct',
      'mov',
      'adj',
      'close',
      'cat',
      'exp',
      'pay',
      'rule',
      'staff',
      'payout',
      'inv',
    ])
      expect(bIds[k]).toMatch(/^[0-9a-f-]{36}$/);
    // …and the rows are B's.
    return Promise.all(
      [
        ['treasury_accounts', bIds.acct],
        ['expenses', bIds.exp],
        ['invoices', bIds.inv],
      ].map(async ([t, id]) => {
        const [row] = await q(`SELECT "tenantId" FROM ${t} WHERE id = $1`, [
          id,
        ]);
        expect(row.tenantId).toBe(b.tenantId);
      }),
    );
  });

  it.each(FOREIGN.map((r) => [`${r[0].toUpperCase()} ${r[1]}`, r] as const))(
    'clinic A owner: %s on a clinic B id → 404',
    async (_label, [method, path, , body]) => {
      const res = await call(
        method as 'get' | 'post' | 'patch',
        a.token,
        fill(path),
        body ?? {},
      );
      expect(res.status).toBe(404);
    },
  );

  it('clinic A’s statement of a clinic B staff member does not exist, yet A’s own route works (control)', async () => {
    const control = await call(
      'get',
      a.token,
      `/compensation/statements/${randomUUID()}`,
    );
    expect(control.status).toBe(404); // unknown id: same answer as a foreign one
    const own = await call('get', a.token, '/compensation/agreements');
    expect(own.status).toBe(200);
  });

  it('a closed month of clinic B is invisible to clinic A', async () => {
    await q(
      `INSERT INTO financial_periods ("tenantId", period, status, snapshot) VALUES ($1,'2025-01','CLOSED','{}'::jsonb)`,
      [b.tenantId],
    );
    const res = await call('get', a.token, '/finance/periods/2025-01/snapshot');
    expect([404, 409]).toContain(res.status);
    expect(JSON.stringify(res.body)).not.toContain(b.tenantId);
  });

  // ── 2. foreign branchId → 403, own branch allowed ───────────────────────
  // Every finance read that takes a `branchId` filter. (The other lists — treasury accounts and
  // adjustments, payments, refunds, transactions, settlements — take no such filter: they are
  // narrowed to the caller's branches automatically and a `branchId` there is a 400.)
  const BRANCH_READS = [
    '/expenses',
    '/treasury/cash-closings',
    `/analytics/finance/summary?from=${MONTH_START}&to=${TODAY}`,
    `/analytics/finance/breakdown?dimension=branch&from=${MONTH_START}&to=${TODAY}`,
    `/analytics/finance/profit?from=${MONTH_START}&to=${TODAY}`,
    `/analytics/finance/cash-flow?from=${MONTH_START}&to=${TODAY}`,
    '/analytics/finance/receivables',
    '/invoices',
  ];
  const AUTO_SCOPED_LISTS = [
    '/treasury/accounts',
    '/treasury/adjustments',
    '/payments',
    '/refunds',
    '/transactions',
    '/settlements',
  ];
  const withBranch = (url: string, id: string) =>
    `${url}${url.includes('?') ? '&' : '?'}branchId=${id}`;

  it.each(BRANCH_READS)(
    'branch manager: %s with a foreign branchId → 403',
    async (url) => {
      const foreign = await call('get', bm.token, withBranch(url, branchA2));
      expect(foreign.status).toBe(403);
      const other = await call('get', bm.token, withBranch(url, branchB));
      expect([403, 404]).toContain(other.status);
    },
  );

  it.each(AUTO_SCOPED_LISTS)(
    'branch manager: %s is narrowed automatically and takes no branchId filter',
    async (url) => {
      const plain = await call('get', bm.token, url);
      expect([200, 403]).toContain(plain.status); // settlements need settlements.read, which a branch manager lacks
      const filtered = await call('get', bm.token, withBranch(url, branchA2));
      expect([400, 403]).toContain(filtered.status); // unknown field / no permission: never a way to peek at another branch
    },
  );

  it('branch manager: their own branchId is accepted on the same reads', async () => {
    const wrong: string[] = [];
    for (const url of BRANCH_READS) {
      const res = await call('get', bm.token, withBranch(url, branchA1));
      if (res.status === 403 || res.status >= 500)
        wrong.push(`${url}: ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  // ── 3. a branch manager never sees another branch ────────────────────────
  it('branch manager: lists, details and analytics exclude the clinic’s other branches', async () => {
    const cats = await call('get', a.token, '/expenses/categories');
    expect(cats.status).toBe(200);
    const categoryId = (cats.body.data as Array<{ id: string }>)[0]?.id;
    expect(categoryId).toBeDefined();
    const mk = async (branchId: string, payee: string) =>
      call('post', a.token, '/expenses', {
        categoryId,
        incurredOn: TODAY,
        payee,
        amount: '100.00',
        branchId,
      });
    const own = await mk(branchA1, 'Own branch landlord');
    const other = await mk(branchA2, 'Other branch landlord');
    expect([200, 201]).toContain(own.status);
    expect([200, 201]).toContain(other.status);

    const list = await call('get', bm.token, '/expenses');
    expect(list.status).toBe(200);
    const payees = JSON.stringify(list.body);
    expect(payees).toContain('Own branch landlord');
    expect(payees).not.toContain('Other branch landlord');

    const detail = await call('get', bm.token, `/expenses/${other.body.id}`);
    expect(detail.status).toBe(404);

    const ownerSummary = await call(
      'get',
      a.token,
      `/analytics/finance/summary?from=${MONTH_START}&to=${TODAY}`,
    );
    const bmSummary = await call(
      'get',
      bm.token,
      `/analytics/finance/summary?from=${MONTH_START}&to=${TODAY}`,
    );
    expect(ownerSummary.status).toBe(200);
    expect(bmSummary.status).toBe(200);
    const figure = (body: {
      metrics?: Record<string, { value?: string | number } | string | number>;
    }) => JSON.stringify(body);
    expect(figure(bmSummary.body)).not.toBe(figure(ownerSummary.body));

    const accounts = await call('get', bm.token, '/treasury/accounts');
    expect(accounts.status).toBe(200);
    for (const acct of accounts.body.data as Array<{
      branchId?: string | null;
    }>)
      if (acct.branchId) expect(acct.branchId).toBe(branchA1);
  });

  // ── 4. mass assignment → 400 ─────────────────────────────────────────────
  const MASS: Array<[string, string, string[]]> = [
    ['post', '/expenses', ['status', 'paid_amount', 'tenantId', 'balance_due']],
    [
      'post',
      '/treasury/transfers',
      ['movementId', 'tenantId', 'source_type', 'source_id'],
    ],
    [
      'post',
      '/treasury/adjustments',
      ['status', 'movementId', 'tenantId', 'source_key'],
    ],
    ['post', '/treasury/opening-balances', ['movementId', 'tenantId']],
    [
      'post',
      '/compensation/adjustments',
      ['status', 'tenantId', 'source_type'],
    ],
    ['post', '/compensation/payouts', ['status', 'tenantId', 'paid_amount']],
    ['put', '/finance/settings', ['tenantId', 'status']],
  ];
  it.each(MASS.map((m) => [`${m[0].toUpperCase()} ${m[1]}`, m] as const))(
    'owner: %s rejects server-owned fields with 400',
    async (_label, [method, path, fields]) => {
      const body = Object.fromEntries(fields.map((f) => [f, 'x']));
      const res = await call(method as 'post' | 'put', a.token, path, body);
      expect(res.status).toBe(400);
      const text = JSON.stringify(res.body);
      for (const f of fields)
        expect(text).toContain(`property ${f} should not exist`);
    },
  );

  // ── 5. no bank details or earnings in logs ───────────────────────────────
  it('logs hold no bank details and no compensation figures', async () => {
    const BANK = 'ZqxcanaryBank';
    const LAST4 = '7391';
    const AMOUNT = '987654.32';
    const created = await call('post', a.token, '/treasury/accounts', {
      name: 'Canary account',
      bankName: BANK,
      accountLast4: LAST4,
      currency: 'SAR',
    });
    expect([200, 201, 400, 422]).toContain(created.status);
    await call('get', a.token, '/treasury/accounts');
    // A rejected payout / adjustment with a recognisable amount must not echo it into logs.
    await call('post', a.token, '/compensation/payouts', {
      staffId: randomUUID(),
      amount: AMOUNT,
    });
    await call('post', a.token, '/compensation/adjustments', {
      staffId: randomUUID(),
      amount: AMOUNT,
      reason: 'canary',
    });
    await call('get', a.token, `/compensation/statements/${randomUUID()}`);
    const captured = logs.join('\n');
    expect(captured).not.toContain(BANK);
    expect(captured).not.toContain(LAST4);
    expect(captured).not.toContain(AMOUNT);
  });
});
