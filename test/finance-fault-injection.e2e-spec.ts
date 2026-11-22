/**
 * Spec 018, T127 — partial-failure fault injection (quickstart S11, FR-080, data-model §4 "one-to-one").
 *
 * For every money-moving operation, a failure is injected AFTER each of its database writes in turn
 * (statement 1, 2, … N). Each time the request must fail and the clinic's financial tables must be
 * byte-for-byte what they were before — nothing half-written, no stuck key — and the very same request
 * (same Idempotency-Key) must then succeed once the fault is gone.
 *
 * The fault is injected at the query-runner level (TypeORM), so it covers every write however it is
 * issued. Writes to `audit_logs` are not counted: the activity feed is a best-effort post-commit
 * mirror, deliberately outside the transaction (FR-065/FR-086).
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { PgFactory } from './integration/support/pg-factory';

import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { User } from '../src/entities/Auth&RBAC/User';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { ensureCashBox } from '../src/modules/treasury/treasury-accounts';
import { recordTreasuryMovement } from '../src/modules/treasury/treasury-movements';
import { FINANCE_TABLES } from '../src/modules/data-governance/finance-immutable-tables';
import { recordPayoutMovements } from '../src/modules/treasury/treasury-hooks';
import { recordPayoutFeeExpense } from '../src/modules/expenses/expense-system';

const API = '/api/v1';
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const TODAY = day(0);
const FUTURE = day(40);

// ── the fault ───────────────────────────────────────────────────────────────
const FAULT = { armed: false, failAt: 0, writes: 0, lastSql: '' };
const WRITE =
  /^\s*(INSERT\s|UPDATE\s|DELETE\s|WITH\b[\s\S]*?\b(INSERT|UPDATE|DELETE)\s)/i;
const originalQuery = PostgresQueryRunner.prototype.query;
function installFault() {
  PostgresQueryRunner.prototype.query = async function patched(
    this: PostgresQueryRunner,
    sql: string,
    ...rest: unknown[]
  ) {
    const result = await (
      originalQuery as (...a: unknown[]) => Promise<unknown>
    ).call(this, sql, ...rest);
    if (FAULT.armed && WRITE.test(sql) && !/"?audit_logs"?/i.test(sql)) {
      FAULT.writes += 1;
      if (FAULT.writes === FAULT.failAt) {
        FAULT.lastSql = sql.replace(/\s+/g, ' ').trim().slice(0, 110);
        throw new Error('injected-fault');
      }
    }
    return result;
  } as typeof originalQuery;
}
const arm = (failAt: number) =>
  Object.assign(FAULT, { armed: true, failAt, writes: 0 });
const disarm = () => Object.assign(FAULT, { armed: false, failAt: 0 });

describe('Finance — partial-failure fault injection (spec 018 T127)', () => {
  let e2e: E2eApp;
  let owner: OwnerFixture;
  let branchId: string;
  let bankX: string;
  let categoryId: string;
  let factory: PgFactory;
  const snapshotTables: Array<{ table: string; column: string }> = [];

  const http = () => request(e2e.app.getHttpServer());
  const post = (url: string, body: object, key: string) =>
    http()
      .post(`${API}${url}`)
      .set(...authHeader(owner.token))
      .set('Idempotency-Key', key)
      .send(body);
  const get = (url: string) =>
    http()
      .get(`${API}${url}`)
      .set(...authHeader(owner.token));
  const q = (sql: string, params: unknown[] = []) =>
    e2e.dataSource.query(sql, params);
  const k = () => `f-${randomUUID()}`;

  const makeBranch = async (name: string) =>
    (
      await e2e.dataSource.getRepository(Branch).save(
        e2e.dataSource.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name,
          timezone: 'UTC',
          is_active: true,
        }),
      )
    ).id;

  const makeStaff = async () => {
    const ds = e2e.dataSource;
    const user = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        tenant: { id: owner.tenantId } as Tenant,
        email: `fault-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'Fault Doctor',
        is_active: true,
      }),
    );
    return (
      await ds.getRepository(StaffProfile).save(
        ds.getRepository(StaffProfile).create({
          public_slug: `stf-${randomUUID().slice(0, 8)}`,
          tenant: { id: owner.tenantId } as Tenant,
          user: { id: user.id } as User,
          title: 'Fault',
          is_available_for_booking: true,
        }),
      )
    ).id;
  };

  const newBank = async (name: string) => {
    const res = await post(
      '/treasury/accounts',
      { name, currency: 'SAR' },
      k(),
    );
    expect([200, 201]).toContain(res.status);
    return res.body.id as string;
  };
  const newExpense = async (amount = '50.00') => {
    const res = await post(
      '/expenses',
      {
        categoryId,
        incurredOn: TODAY,
        payee: `Fault ${randomUUID().slice(0, 6)}`,
        amount,
        branchId,
      },
      k(),
    );
    expect(res.status).toBe(200);
    return res.body.id as string;
  };

  /** A content fingerprint of every tenant-scoped financial table (rows, not just counts). */
  const snapshot = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const { table, column } of snapshotTables) {
      const [row] = await q(
        `SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM "${table}" t WHERE t."${column}" = $1`,
        [owner.tenantId],
      );
      out[table] = row.h;
    }
    return out;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    owner = await createOwnerFixture(e2e, 'fault');
    factory = new PgFactory(e2e.dataSource);
    await factory.load();
    branchId = await makeBranch('Fault Branch');
    bankX = await newBank('Bank X');
    expect(
      (
        await post(
          '/treasury/opening-balances',
          { accountId: bankX, amount: '100000.00' },
          k(),
        )
      ).status,
    ).toBe(200);
    categoryId = (
      (await get('/expenses/categories')).body.data as Array<{ id: string }>
    )[0].id;

    const tables = [
      ...FINANCE_TABLES,
      'invoices',
      'payments',
      'refunds',
      'transactions',
      'appointments',
      'audit_logs',
    ];
    const cols: Array<{ table_name: string; column_name: string }> = await q(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1::text[]) AND column_name IN ('tenantId','tenant_id')`,
      [tables],
    );
    for (const c of cols)
      if (c.table_name !== 'audit_logs')
        snapshotTables.push({ table: c.table_name, column: c.column_name });
    expect(snapshotTables.length).toBeGreaterThan(15);
    installFault();
  }, 180_000);

  afterAll(async () => {
    disarm();
    PostgresQueryRunner.prototype.query = originalQuery;
    await e2e.app.close();
  });

  interface Op {
    name: string;
    /** Fresh preconditions; returns the request to run (same key on every attempt). */
    setup: () => Promise<{
      run: () => Promise<{ status: number; body?: unknown }>;
    }>;
    /** Skip injection points past this many writes (e.g. the counted trailing statements). */
    minWrites?: number;
  }

  const OPS: Op[] = [
    {
      name: 'expense create with pay-now',
      setup: async () => {
        const key = k();
        const body = {
          categoryId,
          incurredOn: TODAY,
          payee: `FI ${randomUUID().slice(0, 6)}`,
          amount: '30.00',
          branchId,
          payNow: {
            method: 'bank_transfer',
            treasuryAccountId: bankX,
            paidOn: TODAY,
          },
        };
        return { run: () => post('/expenses', body, key) };
      },
    },
    {
      name: 'expense payment',
      setup: async () => {
        const id = await newExpense();
        const key = k();
        const body = {
          amount: '20.00',
          method: 'bank_transfer',
          treasuryAccountId: bankX,
          paidOn: TODAY,
        };
        return { run: () => post(`/expenses/${id}/payments`, body, key) };
      },
    },
    {
      name: 'payee refund of an expense payment',
      setup: async () => {
        const id = await newExpense();
        expect(
          (
            await post(
              `/expenses/${id}/payments`,
              {
                amount: '20.00',
                method: 'bank_transfer',
                treasuryAccountId: bankX,
                paidOn: TODAY,
              },
              k(),
            )
          ).status,
        ).toBe(200);
        const [{ id: pid }] = await q(
          `SELECT id FROM expense_payments WHERE "expenseId" = $1`,
          [id],
        );
        const key = k();
        const body = {
          amount: '5.00',
          treasuryAccountId: bankX,
          paidOn: TODAY,
          reason: 'part returned',
        };
        return {
          run: () => post(`/expenses/${id}/payments/${pid}/refund`, body, key),
        };
      },
    },
    {
      name: 'expense void',
      setup: async () => {
        const id = await newExpense();
        const key = k();
        return {
          run: () =>
            post(`/expenses/${id}/void`, { reason: 'entered twice' }, key),
        };
      },
    },
    {
      name: 'expense reverse',
      setup: async () => {
        const id = await newExpense();
        const key = k();
        return {
          run: () =>
            post(
              `/expenses/${id}/reverse`,
              { amount: '10.00', reason: 'landlord credit note' },
              key,
            ),
        };
      },
    },
    {
      name: 'treasury transfer',
      setup: async () => {
        const to = await newBank('Target');
        const key = k();
        return {
          run: () =>
            post(
              '/treasury/transfers',
              {
                fromAccountId: bankX,
                toAccountId: to,
                amount: '15.00',
                occurredOn: TODAY,
              },
              key,
            ),
        };
      },
    },
    {
      name: 'treasury opening balance',
      setup: async () => {
        const accountId = await newBank('Opening');
        const key = k();
        return {
          run: () =>
            post(
              '/treasury/opening-balances',
              { accountId, amount: '250.00' },
              key,
            ),
        };
      },
    },
    {
      name: 'manual adjustment approve',
      setup: async () => {
        const accountId = await newBank('Adj');
        const prop = await post(
          '/treasury/adjustments',
          { accountId, amount: '12.00', reason: 'count correction' },
          k(),
        );
        expect(prop.status).toBe(200);
        const key = k();
        return {
          run: () =>
            post(`/treasury/adjustments/${prop.body.id}/approve`, {}, key),
        };
      },
    },
    {
      name: 'cash-close submit (with a difference)',
      setup: async () => {
        const box = await closeFixture();
        const key = k();
        return {
          run: () =>
            post(
              '/treasury/cash-closings',
              {
                accountId: box.id,
                businessDate: box.date,
                countedAmount: '95.00',
                reason: 'drawer short',
              },
              key,
            ),
        };
      },
    },
    {
      name: 'cash-close approve (posts the difference)',
      setup: async () => {
        const box = await closeFixture();
        const sub = await post(
          '/treasury/cash-closings',
          {
            accountId: box.id,
            businessDate: box.date,
            countedAmount: '95.00',
            reason: 'drawer short',
          },
          k(),
        );
        expect(sub.status).toBe(200);
        const key = k();
        return {
          run: () =>
            post(`/treasury/cash-closings/${sub.body.id}/approve`, {}, key),
        };
      },
    },
    {
      name: 'compensation adjustment',
      setup: async () => {
        const staffId = await makeStaff();
        const key = k();
        return {
          run: () =>
            post(
              '/compensation/adjustments',
              { staffId, amount: '40.00', reason: 'monthly bonus' },
              key,
            ),
        };
      },
    },
    {
      name: 'compensation opening balance',
      setup: async () => {
        const staffId = await makeStaff();
        const key = k();
        return {
          run: () =>
            post(
              '/compensation/opening-balances',
              { staffId, amount: '300.00' },
              key,
            ),
        };
      },
    },
    {
      name: 'agreement version',
      setup: async () => {
        const staffId = await makeStaff();
        const key = k();
        const body = {
          staffId,
          effectiveFrom: FUTURE,
          terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '25' }],
          reason: 'new terms',
        };
        return { run: () => post('/compensation/agreements', body, key) };
      },
    },
    {
      name: 'payout request',
      setup: async () => {
        const staffId = await makeStaff();
        expect(
          (
            await post(
              '/compensation/opening-balances',
              { staffId, amount: '500.00' },
              k(),
            )
          ).status,
        ).toBe(200);
        const key = k();
        return {
          run: () =>
            post(
              '/compensation/payouts',
              { staffId, amount: '10.00', treasuryAccountId: bankX },
              key,
            ),
        };
      },
    },
    {
      name: 'payout execute',
      setup: async () => {
        const staffId = await makeStaff();
        expect(
          (
            await post(
              '/compensation/opening-balances',
              { staffId, amount: '500.00' },
              k(),
            )
          ).status,
        ).toBe(200);
        const req = await post(
          '/compensation/payouts',
          { staffId, amount: '10.00', treasuryAccountId: bankX },
          k(),
        );
        expect(req.status).toBe(200);
        const key = k();
        return {
          run: () =>
            post(`/compensation/payouts/${req.body.id}/execute`, {}, key),
        };
      },
    },
    {
      name: 'invoice void',
      setup: async () => {
        const w = factory.world();
        w.pin('tenants', owner.tenantId);
        w.pin('branches', branchId);
        const id = await w.make('invoices', {
          source: 'MANUAL',
          payment_status: 'UNPAID',
          status: 'OPEN',
        });
        const key = k();
        return {
          run: () =>
            post(`/invoices/${id}/void`, { reason: 'issued by mistake' }, key),
        };
      },
    },
  ];

  // Operations that are not HTTP writes of their own: the visit-completion hook chain and the provider payout mirror.
  OPS.push(
    {
      name: 'visit completion (sale lines + compensation earnings)',
      setup: async () => {
        const ds = e2e.dataSource;
        const staffId = await makeStaff();
        expect(
          (
            await post(
              '/compensation/agreements',
              {
                staffId,
                effectiveFrom: FUTURE,
                terms: [{ scope: 'DEFAULT', kind: 'PERCENT', value: '30' }],
                reason: 'fault injection',
              },
              k(),
            )
          ).status,
        ).toBe(200);
        const [svc] = await q(
          `INSERT INTO services ("tenantId", name, public_slug, duration_minutes, base_price, is_active)
           VALUES ($1,'FI consult '||$2,$2,30,300,true) RETURNING id`,
          [owner.tenantId, `fi-${randomUUID().slice(0, 8)}`],
        );
        const suffix = randomUUID().slice(0, 8);
        const [cust] = await q(
          `INSERT INTO customers ("tenantId", full_name, phone, email) VALUES ($1,$2,$3,$4) RETURNING id`,
          [
            owner.tenantId,
            `Patient ${suffix}`,
            `+9665${suffix}`,
            `p-${suffix}@example.test`,
          ],
        );
        const start = new Date(
          Date.UTC(2031, 0, 1 + Math.floor(Math.random() * 300), 10, 0, 0),
        );
        const [appt] = await q(
          `INSERT INTO appointments ("tenantId","branchId","customerId","staffId", start_at, end_at, status, source, total_amount, currency)
           VALUES ($1,$2,$3,$4,$5,$6,'CONFIRMED','MANUAL',500,'SAR') RETURNING id`,
          [
            owner.tenantId,
            branchId,
            cust.id,
            staffId,
            start,
            new Date(start.getTime() + 1_800_000),
          ],
        );
        await q(
          `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, duration_minutes) VALUES ($1,$2,$3,500,30)`,
          [owner.tenantId, appt.id, svc.id],
        );
        void ds;
        const key = k();
        return {
          run: () =>
            post(
              `/appointments/${appt.id}/status`,
              { status: 'COMPLETED' },
              key,
            ),
        };
      },
    },
    {
      name: 'provider payout mirror (treasury + fee expense)',
      setup: async () => {
        const settlementId = randomUUID();
        const paymentIds = [randomUUID(), randomUUID()];
        await q(
          `INSERT INTO payments (id, "tenantId", "branchId", amount, currency, status, gateway, purpose, paid_at, platform_fee, gateway_fee, net_amount)
           VALUES ($1,$2,$3,300,'SAR','PAID','tap','MANUAL', now(), 4, 5, 291),
                  ($4,$2,NULL,200,'SAR','PAID','tap','MANUAL', now(), 2, 1, 197)`,
          [paymentIds[0], owner.tenantId, branchId, paymentIds[1]],
        );
        return {
          run: async () => {
            try {
              await e2e.dataSource.transaction(async (m) => {
                await recordPayoutMovements(m, {
                  tenantId: owner.tenantId,
                  settlementId,
                  currency: 'SAR',
                  grossCents: 50_000,
                  netCents: 48_500,
                  paidAt: new Date(),
                });
                await recordPayoutFeeExpense(m, {
                  tenantId: owner.tenantId,
                  settlementId,
                  paymentIds,
                });
              });
              return { status: 200 };
            } catch {
              return { status: 500 };
            }
          },
        };
      },
    },
  );

  /** A fresh branch with a cash box holding the S5.1 day (expected closing 100.00), tracked from 2020. */
  const closeFixture = async () => {
    const branch = await makeBranch(`Close ${randomUUID().slice(0, 6)}`);
    await q(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2020-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [owner.tenantId],
    );
    const date = day(-2);
    const box = await e2e.dataSource.transaction((m) =>
      ensureCashBox(m, owner.tenantId, branch, 'SAR'),
    );
    await e2e.dataSource.transaction((m) =>
      recordTreasuryMovement(m, {
        account: box,
        direction: 'IN',
        amountCents: 10_000,
        currency: 'SAR',
        category: 'PATIENT_COLLECTION',
        sourceType: 'payment',
        sourceId: null,
        sourceKey: `fi:${box.id}:${randomUUID()}`,
        paymentMethod: 'cash',
        businessDate: date,
      }),
    );
    return { id: box.id, date };
  };

  describe.each(OPS)('$name', (op) => {
    it('a failure after any write leaves nothing behind, and the same request then succeeds', async () => {
      // 1. How many writes does a clean run make?
      const probe = await op.setup();
      arm(Number.MAX_SAFE_INTEGER);
      const clean = await probe.run();
      const writes = FAULT.writes;
      disarm();
      expect(clean.status).toBe(200);
      expect(writes).toBeGreaterThanOrEqual(1);
      process.stdout
        .write(`[fault-injection] ${op.name}: ${writes} counted writes
`);

      // 2. Fail after write 1, 2, … N.
      const failures: string[] = [];
      let covered = 0;
      for (let at = 1; at <= writes; at += 1) {
        const run = await op.setup();
        const before = await snapshot();
        arm(at);
        const res = await run.run();
        const fired = FAULT.writes >= at;
        disarm();
        const after = await snapshot();
        // One-time provisioning writes (a lazily created account or category) only happen on the first run
        // for a clinic, so a later run can have fewer writes than the probe: nothing was injected, nothing to check.
        if (!fired) continue;
        covered += 1;
        if (res.status === 200)
          failures.push(
            `fault after write ${at}/${writes} (${FAULT.lastSql}): request still returned 200`,
          );
        const changed = Object.keys(before).filter(
          (t) => before[t] !== after[t],
        );
        if (changed.length)
          failures.push(
            `fault after write ${at}/${writes}: left changes in ${changed.join(', ')}`,
          );
        // The key is not burned and no lock is left: the identical request now succeeds.
        const retry = await run.run();
        if (retry.status !== 200)
          failures.push(
            `fault after write ${at}/${writes}: retry returned ${retry.status} ${JSON.stringify(retry.body).slice(0, 120)}`,
          );
      }
      expect(failures).toEqual([]);
      process.stdout
        .write(`[fault-injection] ${op.name}: faults injected after ${covered} of ${writes} writes
`);
      expect(covered).toBeGreaterThanOrEqual(Math.min(writes, 1));
    }, 240_000);
  });
});
