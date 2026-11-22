/**
 * Spec 018, T131 — the COMPLETE oracle for the Financial tab (SC-001, NFR-005), against real Postgres.
 *
 * The finance oracle seed already fixes sales, collections, refunds and receivables. This spec adds
 * hand-built November 2026 expenses, compensation entries and treasury movements on top of it, then
 * proves every figure of the Financial tab TWO ways that never touch the services under test:
 *   1. constants written out by hand from the scenario below (the comment table), and
 *   2. independent SQL over the raw tables.
 *
 *   EXPENSES (November)
 *     E1  Riyadh  200  rent            incurred 11-10
 *     E2  shared  300  utilities       11-12   → allocated 150 Riyadh / 150 Jeddah
 *     E3  Riyadh   40  VOIDED          11-14   → never counted
 *     E4  Riyadh  −20  reversal of E1  11-20
 *     ⇒ operating expenses 200 + 300 − 20 = 480 (Riyadh share 200 + 150 − 20 = 330)
 *   COMPENSATION (November, doctor 1)
 *     +100 EARNED (Riyadh)  −10 REFUND_DEDUCTION (Riyadh)  +25 ADJUSTMENT (no branch)
 *     ⇒ doctor compensation 115 clinic-wide; a Riyadh branch manager sees only the branch-attributed 90
 *   TREASURY (one bank account A, one bank account B)
 *     A: IN 500 collection 11-05 · OUT 200 expense payment 11-10 · IN 100 payout received 11-15 · OUT 50 transfer 11-20
 *     B: IN 50 transfer 11-20
 *     ⇒ net cash flow = 500 − 200 = 300 (a transfer and a payout bank-in are never cash flow); balance A 350, B 50
 *   PROFIT (November) = net sales 850 − sales refunds 0 − expenses 480 − compensation 115 = 255
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`). Run with --runInBand:
 * the oracle clinic ids are fixed.
 */
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  ORACLE,
  removeFinanceOracle,
  seedFinanceOracle,
} from '../../../test/fixtures/finance-oracle.seed';
import {
  EXPECTED,
  oracleCollections,
  oracleReceivables,
  oracleSales,
} from '../../../test/fixtures/finance-oracle.expected';
import { ROLE, ROLE_PERMISSIONS } from '../../rbac/rbac.constants';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { Payment } from '../../entities/Payments/Payment';
import { Customer } from '../../entities/CRM/Customer';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { Conversation } from '../../entities/Conversations/Conversation';
import { CustomerReview } from '../../entities/CRM/CustomerReview';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { BranchUser } from '../../entities/Multi Branch/BranchUser';
import { ConsultationSalesService } from '../consultation-sales/consultation-sales.service';
import { AdvancedAnalyticsService } from './advanced-analytics.service';
import { AnalyticsAggregationService } from './analytics-aggregation.service';
import {
  FinancialAnalyticsService,
  FINANCE_METRIC_KEYS,
} from './financial-analytics.service';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';

const asUser = (
  id: string,
  role: (typeof ROLE)[keyof typeof ROLE],
): AuthenticatedUser =>
  ({ id, permissions: [...(ROLE_PERMISSIONS[role] as string[])] }) as never;

const NOV = { from: '2026-11-01', to: '2026-11-30' };
const num = (v: unknown) => Number(v ?? 0);

describe('Financial tab — complete oracle (spec 018 T131)', () => {
  let ds: DataSource;
  let available = false;
  let svc: FinancialAnalyticsService;
  const owner = () => asUser(ORACLE.user.owner, ROLE.OWNER);
  const branchManager = () =>
    asUser(ORACLE.user.branchManager, ROLE.BRANCH_MANAGER);
  const ids = {
    catRent: '',
    catUtil: '',
    e1: '',
    e2: '',
    e3: '',
    e4: '',
    acctA: '',
    acctB: '',
  };

  const sql = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await ds.query(text, params)) as T[];

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [col] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.tables WHERE table_name = 'compensation_entries'`,
    );
    if (!col.c) {
      infraUnavailable('Postgres migrated to the finance migrations');
      return;
    }
    available = true;
    await removeFinanceOracle(ds);
    await seedFinanceOracle(ds);
    for (const t of [ORACLE.tenantA, ORACLE.tenantB]) {
      await ds.query(
        `INSERT INTO tenant_settings (tenant_id, currency) VALUES ($1, 'SAR')
         ON CONFLICT (tenant_id) DO UPDATE SET currency = 'SAR'`,
        [t],
      );
    }
    await ds.query(
      `UPDATE tenants SET default_timezone = 'Asia/Riyadh' WHERE id = ANY($1::uuid[])`,
      [[ORACLE.tenantA, ORACLE.tenantB]],
    );
    await seedFinanceRows();

    const r = (e: new () => object) => ds.getRepository(e as never) as never;
    const aggregation = new AnalyticsAggregationService(
      r(Branch),
      r(Appointment),
      r(Payment),
      r(Customer),
      r(AiMessage),
      r(Conversation),
      r(CustomerReview),
      r(AppointmentServiceEntity),
      r(StaffProfile),
      r(AppointmentCancellation),
      r(TenantSetting),
    );
    const sales = new ConsultationSalesService(ds);
    const passthrough = {
      wrap: async (
        _t: string,
        _n: string,
        _k: string,
        p: () => Promise<unknown>,
      ) => p(),
    };
    const branchScope = new BranchScopeService(
      r(BranchUser),
      {
        application: { get: async () => null, set: async () => 'OK' },
      } as never,
      {} as never,
    );
    const advanced = new AdvancedAnalyticsService(
      aggregation,
      branchScope,
      r(TenantSetting),
      passthrough as never,
      sales,
    );
    svc = new FinancialAnalyticsService(
      advanced,
      sales,
      aggregation,
      branchScope,
      passthrough as never,
      ds,
    );
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) {
        await removeFinanceRows();
        await removeFinanceOracle(ds);
      }
      await ds.destroy();
    }
  });

  const it_ = (name: string, fn: () => Promise<void>, timeout = 30_000) =>
    it(name, async () => (available ? fn() : undefined), timeout);

  // ── the hand-built rows ──────────────────────────────────────────────────
  async function seedFinanceRows() {
    const T = ORACLE.tenantA;
    await ds.query(
      `UPDATE tenant_finance_settings SET treasury_tracking_started_at = '2026-01-01T00:00:00Z',
              compensation_tracking_started_at = '2026-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [T],
    );
    const cat = async (key: string) =>
      (
        await sql<{ id: string }>(
          `INSERT INTO expense_categories ("tenantId", key, name) VALUES ($1,$2,$2)
           ON CONFLICT ("tenantId", key) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [T, key],
        )
      )[0].id;
    ids.catRent = await cat('oracle_full_rent');
    ids.catUtil = await cat('oracle_full_util');
    const expense = async (
      category: string,
      amount: number,
      on: string,
      allocation: 'BRANCH' | 'SHARED',
      branch: string | null,
      extra: { kind?: string; status?: string; reverses?: string } = {},
    ) =>
      (
        await sql<{ id: string }>(
          `INSERT INTO expenses ("tenantId","categoryId",amount,currency,kind,incurred_on,payee,allocation,"branchId",status,paid_amount,payment_status,source,reverses_expense_id)
           VALUES ($1,$2,$3,'SAR',$4,$5::date,'Oracle full',$6,$7,$8,0,'UNPAID','MANUAL',$9) RETURNING id`,
          [
            T,
            category,
            amount,
            extra.kind ?? 'EXPENSE',
            on,
            allocation,
            branch,
            extra.status ?? 'POSTED',
            extra.reverses ?? null,
          ],
        )
      )[0].id;
    const alloc = (expenseId: string, branch: string, amount: number) =>
      sql(
        `INSERT INTO expense_allocations ("tenantId","expenseId","branchId",amount) VALUES ($1,$2,$3,$4)`,
        [T, expenseId, branch, amount],
      );
    ids.e1 = await expense(
      ids.catRent,
      200,
      '2026-11-10',
      'BRANCH',
      ORACLE.branch.riyadh,
    );
    await alloc(ids.e1, ORACLE.branch.riyadh, 200);
    ids.e2 = await expense(ids.catUtil, 300, '2026-11-12', 'SHARED', null);
    await alloc(ids.e2, ORACLE.branch.riyadh, 150);
    await alloc(ids.e2, ORACLE.branch.jeddah, 150);
    ids.e3 = await expense(
      ids.catRent,
      40,
      '2026-11-14',
      'BRANCH',
      ORACLE.branch.riyadh,
      { status: 'VOID' },
    );
    await alloc(ids.e3, ORACLE.branch.riyadh, 40);
    ids.e4 = await expense(
      ids.catRent,
      -20,
      '2026-11-20',
      'BRANCH',
      ORACLE.branch.riyadh,
      { kind: 'REVERSAL', reverses: ids.e1 },
    );
    await alloc(ids.e4, ORACLE.branch.riyadh, -20);

    const comp = (
      kind: string,
      amount: number,
      branch: string | null,
      key: string,
      reason: string | null = null,
    ) =>
      sql(
        `INSERT INTO compensation_entries ("tenantId","staffId","branchId",kind,amount,currency,earned_on,snapshot,source_key,reason)
         VALUES ($1,$2,$3,$4,$5,'SAR','2026-11-15','{}'::jsonb,$6,$7)`,
        [
          T,
          ORACLE.staff.doctor1,
          branch,
          kind,
          amount,
          `oracle-full:${key}`,
          reason,
        ],
      );
    await comp('EARNED', 100, ORACLE.branch.riyadh, 'earned');
    await comp('REFUND_DEDUCTION', -10, ORACLE.branch.riyadh, 'refund');
    await comp('ADJUSTMENT', 25, null, 'adjust', 'monthly bonus');

    const account = async (name: string) =>
      (
        await sql<{ id: string }>(
          `INSERT INTO treasury_accounts ("tenantId", kind, currency, name) VALUES ($1,'BANK','SAR',$2) RETURNING id`,
          [T, name],
        )
      )[0].id;
    ids.acctA = await account('Oracle bank A');
    ids.acctB = await account('Oracle bank B');
    const move = (
      account: string,
      dir: 'IN' | 'OUT',
      amount: number,
      category: string,
      on: string,
      sourceType: string,
      key: string,
    ) =>
      sql(
        `INSERT INTO treasury_movements ("tenantId","accountId",direction,amount,currency,category,occurred_at,business_date,source_type,source_key)
         VALUES ($1,$2,$3,$4,'SAR',$5,($6::date + time '10:00'),$6::date,$7,$8)`,
        [
          T,
          account,
          dir,
          amount,
          category,
          on,
          sourceType,
          `oracle-full:${key}`,
        ],
      );
    await move(
      ids.acctA,
      'IN',
      500,
      'PATIENT_COLLECTION',
      '2026-11-05',
      'payment',
      'a-in',
    );
    await move(
      ids.acctA,
      'OUT',
      200,
      'EXPENSE_PAYMENT',
      '2026-11-10',
      'expense_payment',
      'a-exp',
    );
    await move(
      ids.acctA,
      'IN',
      100,
      'PAYOUT_RECEIVED',
      '2026-11-15',
      'settlement',
      'a-payout',
    );
    await move(
      ids.acctA,
      'OUT',
      50,
      'TRANSFER',
      '2026-11-20',
      'transfer',
      'a-xfer-out',
    );
    await move(
      ids.acctB,
      'IN',
      50,
      'TRANSFER',
      '2026-11-20',
      'transfer',
      'b-xfer-in',
    );
  }

  async function removeFinanceRows() {
    const T = ORACLE.tenantA;
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      // Append-only history: lifted for this clean-up only, the same way the oracle's own teardown does.
      await qr.query(`SET LOCAL session_replication_role = replica`);
      for (const table of [
        'treasury_movements',
        'compensation_entries',
        'expense_allocations',
        'expenses',
        'treasury_accounts',
        'expense_categories',
      ])
        await qr.query(
          `DELETE FROM "${table}" WHERE "tenantId" = $1 AND ${
            table === 'expense_categories'
              ? `key LIKE 'oracle_full_%'`
              : table === 'treasury_accounts'
                ? `name LIKE 'Oracle bank %'`
                : table === 'expenses' || table === 'expense_allocations'
                  ? `true`
                  : `source_key LIKE 'oracle-full:%'`
          }`,
          [T],
        );
      await qr.commitTransaction();
    } catch (e) {
      if (qr.isTransactionActive) await qr.rollbackTransaction();
      throw e;
    } finally {
      await qr.release();
    }
  }

  // ── independent SQL oracles ──────────────────────────────────────────────
  const oracleExpenses = async (from: string, to: string, branch?: string) =>
    num(
      (
        await sql(
          `SELECT COALESCE(SUM(a.amount), 0) AS v
             FROM expense_allocations a JOIN expenses e ON e.id = a."expenseId"
            WHERE e."tenantId" = $1 AND e.status <> 'VOID' AND e.incurred_on >= $2::date AND e.incurred_on < ($3::date + 1)
              AND ($4::uuid IS NULL OR a."branchId" = $4::uuid)`,
          [ORACLE.tenantA, from, to, branch ?? null],
        )
      )[0].v,
    );
  const oracleCompensation = async (
    from: string,
    to: string,
    branchOnly?: string,
  ) =>
    num(
      (
        await sql(
          `SELECT COALESCE(SUM(amount), 0) AS v FROM compensation_entries
            WHERE "tenantId" = $1 AND earned_on >= $2::date AND earned_on < ($3::date + 1)
              AND ($4::uuid IS NULL OR "branchId" = $4::uuid)`,
          [ORACLE.tenantA, from, to, branchOnly ?? null],
        )
      )[0].v,
    );
  const oracleNetCash = async (from: string, to: string) =>
    num(
      (
        await sql(
          `SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END), 0) AS v
             FROM treasury_movements
            WHERE "tenantId" = $1 AND business_date >= $2::date AND business_date < ($3::date + 1)
              AND category NOT IN ('TRANSFER','PAYOUT_RECEIVED')`,
          [ORACLE.tenantA, from, to],
        )
      )[0].v,
    );

  // ── the 12 summary metrics ───────────────────────────────────────────────
  it_(
    'all 12 metrics equal the hand-written constants AND the independent SQL',
    async () => {
      const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
      expect(Object.keys(s.metrics).sort()).toEqual(
        [...FINANCE_METRIC_KEYS].sort(),
      );

      // 1. by hand
      expect(s.metrics).toMatchObject({
        grossSales: 900,
        discounts: 50,
        netSales: 850,
        nonVisitSales: 0,
        grossCollections: 200,
        collectedRevenue: 150,
        operatingExpenses: 480,
        doctorCompensation: 115,
        operatingProfit: 255,
        netCashFlow: 300,
      });
      expect(s.metrics.refunds).toEqual({
        total: 50,
        sales: 0,
        collectionReversal: 50,
        prepayment: 0,
      });
      // A window that has not ended yet reads the stored balances (V1 300 − 200 + 70 returned = 170, V2 300);
      // once November is over the figure is the as-of balance on 11-30 (V1 150 + V2 300).
      const novemberOver =
        Date.now() >= Date.parse('2026-12-01T00:00:00+03:00');
      expect(s.metrics.outstandingReceivables).toBe(novemberOver ? 450 : 470);

      // 2. independent SQL
      const sal = await oracleSales(
        ds,
        ORACLE.tenantA,
        '2026-11-01',
        '2026-12-01',
      );
      const col = await oracleCollections(
        ds,
        ORACLE.tenantA,
        '2026-11-01',
        '2026-12-01',
      );
      const rec = await oracleReceivables(ds, ORACLE.tenantA, '2026-11-30');
      expect(s.metrics.grossSales).toBe(sal.grossSales);
      expect(s.metrics.discounts).toBe(sal.discounts);
      expect(s.metrics.netSales).toBe(sal.netSales);
      expect(s.metrics.grossCollections).toBe(col.grossCollections);
      expect(s.metrics.collectedRevenue).toBe(col.collectedRevenue);
      if (novemberOver)
        expect(s.metrics.outstandingReceivables).toBe(rec.total);
      else
        expect(s.metrics.outstandingReceivables).toBe(
          num(
            (
              await sql(
                `SELECT COALESCE(SUM(balance_due), 0) AS v FROM invoices WHERE "tenantId" = $1 AND status = 'OPEN'`,
                [ORACLE.tenantA],
              )
            )[0].v,
          ),
        );
      expect(s.metrics.operatingExpenses).toBe(
        await oracleExpenses(NOV.from, NOV.to),
      );
      expect(s.metrics.doctorCompensation).toBe(
        await oracleCompensation(NOV.from, NOV.to),
      );
      expect(s.metrics.netCashFlow).toBe(await oracleNetCash(NOV.from, NOV.to));
      expect(s.metrics.operatingProfit).toBe(
        sal.netSales -
          s.metrics.refunds.sales -
          (await oracleExpenses(NOV.from, NOV.to)) -
          (await oracleCompensation(NOV.from, NOV.to)),
      );
      expect(EXPECTED.november.netSales).toBe(850); // the shared fixture agrees with the hand figure
    },
  );

  it_(
    'the profit steps add up: 850 − 0 − 480 − 115 = 255, and expenses split by category',
    async () => {
      const p = await svc.profit(ORACLE.tenantA, owner(), NOV);
      const step = (k: string) => p.steps.find((x) => x.key === k)!;
      expect(step('netSales').amount).toBe(850);
      expect(step('salesRefunds').amount).toBe(0);
      expect(step('operatingExpenses').amount).toBe(480);
      expect(step('doctorCompensation').amount).toBe(115);
      expect(step('operatingProfit').amount).toBe(255);
      const byCat = step('operatingExpenses').byCategory!;
      expect(byCat.reduce((a, c) => a + c.amount, 0)).toBe(480);
      expect(byCat.find((c) => c.key === 'oracle_full_rent')?.amount).toBe(180); // 200 − 20, the voided 40 never counts
      expect(byCat.find((c) => c.key === 'oracle_full_util')?.amount).toBe(300);
    },
  );

  it_(
    'cash flow: transfers and payout bank-ins are listed but never counted; balances are 350 and 50',
    async () => {
      const cf = await svc.cashFlow(ORACLE.tenantA, owner(), NOV);
      expect(cf.tracked).toBe(true);
      expect(cf.netCashFlow).toBe(300);
      const cat = (c: string) => cf.byCategory.find((r) => r.category === c)!;
      expect(cat('PATIENT_COLLECTION')).toMatchObject({
        in: 500,
        out: 0,
        excludedFromNet: false,
      });
      expect(cat('EXPENSE_PAYMENT')).toMatchObject({
        in: 0,
        out: 200,
        excludedFromNet: false,
      });
      expect(cat('TRANSFER').excludedFromNet).toBe(true);
      expect(cat('PAYOUT_RECEIVED').excludedFromNet).toBe(true);
      // balances by hand, then by SQL
      const balance = async (account: string) =>
        num(
          (
            await sql(
              `SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN amount ELSE -amount END),0) AS v FROM treasury_movements WHERE "accountId" = $1`,
              [account],
            )
          )[0].v,
        );
      expect(await balance(ids.acctA)).toBe(350);
      expect(await balance(ids.acctB)).toBe(50);
    },
  );

  // ── breakdowns add up to their totals ────────────────────────────────────
  it_(
    'every breakdown dimension: Σ rows + unattributed = total, for sales, collections and refunds',
    async () => {
      for (const dimension of [
        'branch',
        'doctor',
        'service',
        'channel',
        'period',
      ] as const) {
        const b = await svc.breakdown(ORACLE.tenantA, owner(), {
          ...NOV,
          dimension,
        } as never);
        expect(b.dimension).toBe(dimension);
        const sum = (pick: (r: typeof b.total) => number | null) =>
          Math.round(
            ([...b.rows, b.unattributed] as Array<typeof b.total>).reduce(
              (a, r) => a + (pick(r) ?? 0),
              0,
            ) * 100,
          ) / 100;
        for (const field of ['grossSales', 'discounts', 'netSales'] as const)
          expect(sum((r) => r[field] as number)).toBe(b.total[field]);
        if (
          dimension === 'branch' ||
          dimension === 'doctor' ||
          dimension === 'period' ||
          dimension === 'channel'
        ) {
          for (const field of [
            'grossCollections',
            'refunds',
            'collectedRevenue',
          ] as const) {
            const tot = b.total[field];
            if (tot !== null && tot !== undefined)
              expect(sum((r) => r[field] as number | null)).toBe(tot);
          }
        }
        if (dimension === 'branch')
          expect(sum((r) => r.doctorCompensation)).toBe(115);
      }
    },
  );

  // ── scope: a branch manager sees only their branch ───────────────────────
  it_(
    'a Riyadh branch manager: expenses 330 (200 − 20 + 150), compensation 90 (the branch-attributed entries only)',
    async () => {
      const s = await svc.summary(ORACLE.tenantA, branchManager(), NOV);
      expect(s.metrics.operatingExpenses).toBe(330);
      expect(s.metrics.operatingExpenses).toBe(
        await oracleExpenses(NOV.from, NOV.to, ORACLE.branch.riyadh),
      );
      expect(s.metrics.doctorCompensation).toBe(90);
      expect(s.metrics.doctorCompensation).toBe(
        await oracleCompensation(NOV.from, NOV.to, ORACLE.branch.riyadh),
      );
      expect(s.restricted).toContain('perDoctorCompensation');
    },
  );

  it_('clinic B’s rows never enter clinic A’s figures', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
    expect(s.metrics.grossSales).toBe(900); // not 900 + B's 100
    expect(s.metrics.grossCollections).toBe(200);
  });
});
