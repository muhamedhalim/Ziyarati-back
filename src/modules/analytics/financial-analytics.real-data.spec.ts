/**
 * Spec 018, T030 / T035 — `FinancialAnalyticsService` against REAL Postgres on
 * the finance oracle (quickstart S1; US1 AC1–3, AC5, AC7).
 *
 *   November: gross 900 · discounts 50 · net 850 · collections 200 · refunds 50
 *             (a collection reversal) · collected revenue 150
 *   December: gross 400 · net 400 · collections 300 · refunds 50 = 30 sales refund
 *             + 20 collection reversal · collected revenue 250
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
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
  oracleSales,
} from '../../../test/fixtures/finance-oracle.expected';
import { countQueries } from '../../../test/helpers/query-budget';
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
import { FinancialAnalyticsService } from './financial-analytics.service';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';

const asUser = (
  id: string,
  role: (typeof ROLE)[keyof typeof ROLE],
): AuthenticatedUser =>
  ({ id, permissions: [...(ROLE_PERMISSIONS[role] as string[])] }) as never;

describe('FinancialAnalyticsService — real Postgres (oracle)', () => {
  let ds: DataSource;
  let available = false;
  let svc: FinancialAnalyticsService;
  let advancedSvc: AdvancedAnalyticsService;

  const owner = () => asUser(ORACLE.user.owner, ROLE.OWNER);
  const manager = () => asUser(ORACLE.user.manager, ROLE.MANAGER);
  const branchManager = () =>
    asUser(ORACLE.user.branchManager, ROLE.BRANCH_MANAGER);
  const bOwner = () => asUser(ORACLE.user.bOwner, ROLE.OWNER);

  const NOV = { from: '2026-11-01', to: '2026-11-30' };
  const DEC = { from: '2026-12-01', to: '2026-12-31' };

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [roles] = await ds.query(
      `SELECT count(*)::int AS c FROM roles WHERE "tenantId" IS NULL AND slug = 'owner'`,
    );
    const [col] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.columns
        WHERE table_name = 'refunds' AND column_name = 'invoice_effect'`,
    );
    if (!roles.c || !col.c) {
      infraUnavailable('Postgres migrated to RefundCompletedAtInvoiceBalance');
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
    // The oracle clinic reports in Asia/Riyadh.
    await ds.query(`UPDATE tenants SET default_timezone = 'Asia/Riyadh' WHERE id = ANY($1::uuid[])`, [
      [ORACLE.tenantA, ORACLE.tenantB],
    ]);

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
    const passthroughCache = {
      wrap: async (
        _t: string,
        _n: string,
        _k: string,
        producer: () => Promise<unknown>,
      ) => producer(),
    };
    const branchScope = new BranchScopeService(
      r(BranchUser),
      { application: { get: async () => null, set: async () => 'OK' } } as never,
      {} as never,
    );
    const advanced = new AdvancedAnalyticsService(
      aggregation,
      branchScope,
      r(TenantSetting),
      passthroughCache as never,
      sales,
    );
    advancedSvc = advanced;
    svc = new FinancialAnalyticsService(
      advanced,
      sales,
      aggregation,
      branchScope,
      passthroughCache as never,
      ds,
    );
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  const it_ = (name: string, fn: () => Promise<void>, timeout = 30_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  it_('November tiles equal the oracle: sales, discounts, collections, refunds (three-way), collected revenue', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
    expect(s.currency).toBe('SAR');
    expect(s.currencySupported).toBe(true);
    expect(s.metrics).toMatchObject({
      grossSales: EXPECTED.november.grossSales,
      discounts: EXPECTED.november.discounts,
      netSales: EXPECTED.november.netSales,
      nonVisitSales: 0,
      grossCollections: EXPECTED.november.grossCollections,
      collectedRevenue: EXPECTED.november.collectedRevenue,
    });
    expect(s.metrics.refunds).toEqual({
      total: 50,
      sales: 0,
      collectionReversal: 50,
      prepayment: 0,
    });
    // independent oracle, not the services under test
    const sal = await oracleSales(ds, ORACLE.tenantA, '2026-11-01', '2026-12-01');
    const col = await oracleCollections(ds, ORACLE.tenantA, '2026-11-01', '2026-12-01');
    expect(s.metrics.grossSales).toBe(sal.grossSales);
    expect(s.metrics.netSales).toBe(sal.netSales);
    expect(s.metrics.collectedRevenue).toBe(col.collectedRevenue);
  });

  it_('December: a sales refund (V4 credit) and a collection reversal (V1’s later refund); collected revenue 250', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), DEC);
    expect(s.metrics).toMatchObject({
      grossSales: 400,
      netSales: 400,
      grossCollections: 300,
      collectedRevenue: EXPECTED.december.collectedRevenue,
    });
    expect(s.metrics.refunds).toEqual({
      total: 50,
      sales: 30,
      collectionReversal: 20,
      prepayment: 0,
    });
  });

  it_('US1 AC3: the December refund of a November payment leaves November at 150', async () => {
    const nov = await svc.summary(ORACLE.tenantA, owner(), NOV);
    expect(nov.metrics.collectedRevenue).toBe(150);
    // …and the previous period of December is November: December's delta is computed against 150
    const dec = await svc.summary(ORACLE.tenantA, owner(), DEC);
    expect(dec.previous.collectedRevenue).toBe(150);
    expect(dec.deltaPct.collectedRevenue).toBe(66.7); // (250 − 150) / 150
  });

  it_('previous period and % change: October (one month before November) is the comparison', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
    // 30-day window → previous = the 30 days before 1 Nov (2–31 Oct): the insurance visit (300)
    expect(s.previous.grossSales).toBe(300);
    expect(s.deltaPct.grossSales).toBe(200); // 900 vs 300
    expect(s.deltaPct.grossCollections).toBeNull(); // previous 0 → no percentage
  });

  it_('other-currency money is excluded and disclosed, not converted', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
    expect(s.otherCurrency).toEqual(EXPECTED.otherCurrencyNovember);
    expect(s.metrics.grossCollections).toBe(200); // the USD 80 is not in it
  });

  it_('treasury, expenses and compensation are all figures (every capability released); nothing is pending', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
    expect(s.notTracked).toEqual({ treasury: false, compensation: false });
    expect(s.closedMonths).toEqual([]);
    expect(s.pending).toEqual([]);
    // Slice 6 shipped compensation: the oracle books none, so it is a figure (0) and the profit follows it.
    expect(s.metrics.doctorCompensation).toBe(0);
    expect(s.metrics.operatingProfit).toBe(
      Math.round((s.metrics.netSales - s.metrics.refunds.sales - (s.metrics.operatingExpenses ?? 0)) * 100) / 100,
    );
    expect(s.restricted).toEqual([]); // the owner holds compensation.read
    for (const k of s.pending) expect(s.metrics[k]).toBeNull();
    // Slice 4 shipped expenses: operating expenses is a figure (the oracle books none: 0).
    expect(s.pending).not.toContain('operatingExpenses');
    expect(s.metrics.operatingExpenses).toBe(0);
    // Slice 3 shipped treasury: net cash flow is a figure now (no movements in this window: 0).
    expect(s.pending).not.toContain('netCashFlow');
    expect(s.metrics.netCashFlow).toBe(0);
    // Slice 2 shipped receivables: it is a figure now, not a pending one.
    expect(s.pending).not.toContain('outstandingReceivables');
  });

  it_('outstanding receivables = the stored balances (V1 owes 300 − 200 + 70 returned = 170, V2 owes 300), from the same function as the Invoices tab (T043)', async () => {
    const s = await svc.summary(ORACLE.tenantA, owner(), DEC);
    expect(s.metrics.outstandingReceivables).toBe(470);
    expect(Number.isFinite(s.previous.outstandingReceivables)).toBe(true);

    const r = await svc.receivables(ORACLE.tenantA, owner(), {});
    expect(r.total).toBe(s.metrics.outstandingReceivables);
    expect(r.buckets.reduce((a, b) => a + b.amount, 0)).toBe(r.total);
    expect(r.currency).toBe(s.currency);
  });

  it_('receivables are branch-scoped: a branch manager only gets their branch’s balances; another clinic sees none of it', async () => {
    const all = await svc.receivables(ORACLE.tenantA, owner(), {});
    const mine = await svc.receivables(ORACLE.tenantA, branchManager(), {});
    expect(mine.total).toBeLessThanOrEqual(all.total);
    const other = await svc.receivables(ORACLE.tenantB, bOwner(), {});
    expect(other.total).toBe(0);
  });

  it_('every breakdown dimension adds up to the summary exactly (rows + unattributed = total)', async () => {
    const summary = await svc.summary(ORACLE.tenantA, owner(), NOV);
    for (const dimension of ['branch', 'doctor', 'service', 'channel', 'period'] as const) {
      const b = await svc.breakdown(ORACLE.tenantA, owner(), {
        ...NOV,
        dimension,
        granularity: 'week',
      });
      expect(b.total.grossSales).toBe(summary.metrics.grossSales);
      expect(b.total.discounts).toBe(summary.metrics.discounts);
      expect(b.total.netSales).toBe(summary.metrics.netSales);
      const cents = (n: number) => Math.round(n * 100);
      expect(
        [...b.rows, b.unattributed].reduce((a, r) => a + cents(r.netSales), 0),
      ).toBe(cents(b.total.netSales));
      if (dimension === 'service' || dimension === 'channel') {
        // a payment has no service or channel
        expect(b.total.collectedRevenue).toBeNull();
        expect(b.rows.every((r) => r.collectedRevenue === null)).toBe(true);
      } else {
        expect(b.total.collectedRevenue).toBe(summary.metrics.collectedRevenue);
        expect(b.total.grossCollections).toBe(summary.metrics.grossCollections);
        expect(b.total.refunds).toBe(summary.metrics.refunds.total);
      }
    }
  });

  it_('by branch: Riyadh carries November; each row has its name and its own collected revenue', async () => {
    const b = await svc.breakdown(ORACLE.tenantA, owner(), { ...NOV, dimension: 'branch' });
    const riyadh = b.rows.find((r) => r.key === ORACLE.branch.riyadh);
    expect(riyadh).toMatchObject({ netSales: 850, collectedRevenue: 150 });
    expect(riyadh?.label).toBeTruthy();
    expect(b.unattributed.netSales).toBe(0);
  });

  it_('by doctor: the doctor of each visit; a visit’s money follows its practitioner', async () => {
    const b = await svc.breakdown(ORACLE.tenantA, owner(), { ...NOV, dimension: 'doctor' });
    const d1 = b.rows.find((r) => r.key === ORACLE.staff.doctor1);
    expect(d1?.netSales).toBeGreaterThan(0);
    expect(b.rows.reduce((a, r) => a + r.netSales, 0) + b.unattributed.netSales).toBe(850);
  });

  it_('tenant isolation: clinic B sees only its own 100, and a clinic-A branch id is refused (404) for it', async () => {
    const s = await svc.summary(ORACLE.tenantB, bOwner(), NOV);
    expect(s.metrics.grossSales).toBe(EXPECTED.clinicB.grossSalesNovember);
    expect(s.metrics.grossCollections).toBe(EXPECTED.clinicB.grossCollectionsNovember);
    await expect(
      svc.summary(ORACLE.tenantB, bOwner(), { ...NOV, branchId: ORACLE.branch.riyadh }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
  });

  it_('branch manager (Riyadh): forced to their branch, sees Riyadh only — never Jeddah’s December sale', async () => {
    const nov = await svc.summary(ORACLE.tenantA, branchManager(), NOV);
    expect(nov.scope.branchId).toBe('MINE');
    expect(nov.metrics.netSales).toBe(850);
    const dec = await svc.summary(ORACLE.tenantA, branchManager(), DEC);
    // Jeddah's V4 (300 collected, 30 credit) and the Cairo visit are NOT theirs; only V1's −20 is
    expect(dec.metrics.netSales).toBe(0);
    expect(dec.metrics.grossCollections).toBe(0);
    expect(dec.metrics.refunds.total).toBe(20);
    expect(dec.metrics.collectedRevenue).toBe(-20);
  });

  it_('branch manager: an explicit foreign branch is a 403 (BRANCH_OUT_OF_SCOPE); their own is fine', async () => {
    await expect(
      svc.summary(ORACLE.tenantA, branchManager(), { ...NOV, branchId: ORACLE.branch.jeddah }),
    ).rejects.toMatchObject({
      statusCode: 403,
      publicContext: { reason: 'BRANCH_OUT_OF_SCOPE' },
    });
    const own = await svc.summary(ORACLE.tenantA, branchManager(), {
      ...NOV,
      branchId: ORACLE.branch.riyadh,
    });
    expect(own.scope.branchId).toBe(ORACLE.branch.riyadh);
    expect(own.metrics.netSales).toBe(850);
  });

  it_('a clinic-wide caller can filter by one branch; Riyadh + Jeddah + Cairo + unattributed = the clinic', async () => {
    const wide = await svc.summary(ORACLE.tenantA, manager(), DEC);
    const parts = await Promise.all(
      [ORACLE.branch.riyadh, ORACLE.branch.jeddah, ORACLE.branch.cairo].map((branchId) =>
        svc.summary(ORACLE.tenantA, manager(), { ...DEC, branchId }),
      ),
    );
    const cents = (n: number) => Math.round(n * 100);
    expect(parts.reduce((a, p) => a + cents(p.metrics.collectedRevenue), 0)).toBe(
      cents(wide.metrics.collectedRevenue),
    );
    expect(parts.reduce((a, p) => a + cents(p.metrics.netSales), 0)).toBe(
      cents(wide.metrics.netSales),
    );
  });

  it_('unattributed money (no branch, no visit) shows for a clinic-wide caller only', async () => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO payments (id, "tenantId", amount, status, purpose, currency, gateway, paid_at)
       VALUES ($1,$2,40,'PAID','MANUAL','SAR','counter','2026-11-10T10:00:00Z')`,
      [id, ORACLE.tenantA],
    );
    try {
      const wide = await svc.breakdown(ORACLE.tenantA, owner(), { ...NOV, dimension: 'branch' });
      expect(wide.unattributed.grossCollections).toBe(40);
      expect(wide.total.collectedRevenue).toBe(190);
      const mine = await svc.breakdown(ORACLE.tenantA, branchManager(), { ...NOV, dimension: 'branch' });
      expect(mine.unattributed.grossCollections).toBe(0);
      expect(mine.total.collectedRevenue).toBe(150);
    } finally {
      await ds.query(`DELETE FROM payments WHERE id = $1`, [id]);
    }
  });

  it_('legacy refunds (NULL invoice_effect) are treated as credits: the 50 becomes a sales refund', async () => {
    await ds.query(`UPDATE refunds SET invoice_effect = NULL WHERE id = $1`, [ORACLE.refund.v1a]);
    try {
      const s = await svc.summary(ORACLE.tenantA, owner(), NOV);
      expect(s.metrics.refunds).toMatchObject({ total: 50, sales: 50, collectionReversal: 0 });
      expect(s.metrics.collectedRevenue).toBe(150); // collected revenue is class-independent
    } finally {
      await ds.query(`UPDATE refunds SET invoice_effect = 'RETURN' WHERE id = $1`, [ORACLE.refund.v1a]);
    }
  });

  it_('statement budget: a cold summary costs at most 20 statements (the 19 of the live tab + the one closed-month lookup of a whole-month window)', async () => {
    const { statements } = await countQueries(ds, () =>
      svc.summary(ORACLE.tenantA, owner(), NOV),
    );
    expect(statements.length).toBeLessThanOrEqual(20);
    const breakdown = await countQueries(ds, () =>
      svc.breakdown(ORACLE.tenantA, owner(), { ...NOV, dimension: 'branch' }),
    );
    expect(breakdown.statements.length).toBeLessThanOrEqual(8);
  });

  it_('profit steps equal the summary tile: same Net sales, sales refunds (30 in December, not the 20 reversal), expenses and profit', async () => {
    for (const range of [NOV, DEC]) {
      const summary = await svc.summary(ORACLE.tenantA, owner(), range);
      const profit = await svc.profit(ORACLE.tenantA, owner(), range);
      const step = (key: string) => profit.steps.find((s) => s.key === key);
      expect(profit.steps.map((s) => s.key)).toEqual([
        'netSales',
        'salesRefunds',
        'operatingExpenses',
        'doctorCompensation',
        'operatingProfit',
      ]);
      expect(step('netSales')?.amount).toBe(summary.metrics.netSales);
      expect(step('salesRefunds')?.amount).toBe(summary.metrics.refunds.sales);
      expect(step('operatingExpenses')?.amount).toBe(summary.metrics.operatingExpenses);
      expect(step('doctorCompensation')?.amount).toBe(summary.metrics.doctorCompensation);
      expect(step('operatingProfit')?.amount).toBe(summary.metrics.operatingProfit);
    }
    const dec = await svc.profit(ORACLE.tenantA, owner(), DEC);
    expect(dec.steps.find((s) => s.key === 'salesRefunds')?.amount).toBe(30);
  });

  it_('profit by category adds up to the operating expenses step; a branch-restricted caller carries only their branch', async () => {
    const [cat] = await ds.query(
      `INSERT INTO "expense_categories" ("tenantId","key","name") VALUES ($1,'oracle_profit_cat','Oracle profit category')
       ON CONFLICT ("tenantId","key") DO UPDATE SET "name" = EXCLUDED."name" RETURNING "id"`,
      [ORACLE.tenantA],
    );
    const created: string[] = [];
    const add = async (branch: string, amount: number) => {
      const [e] = await ds.query(
        `INSERT INTO "expenses" ("tenantId","categoryId","amount","currency","kind","incurred_on","payee","allocation","branchId","status","paid_amount","payment_status","source")
         VALUES ($1,$2,$3,'SAR','EXPENSE','2026-11-10','Oracle','BRANCH',$4,'POSTED',0,'UNPAID','MANUAL') RETURNING id`,
        [ORACLE.tenantA, cat.id, amount, branch],
      );
      await ds.query(
        `INSERT INTO "expense_allocations" ("tenantId","expenseId","branchId","amount") VALUES ($1,$2,$3,$4)`,
        [ORACLE.tenantA, e.id, branch, amount],
      );
      created.push(e.id);
    };
    // Lives outside the `finally` so a failed cleanup can rethrow (no-unsafe-finally).
    // expense_allocations is append-only; the oracle's own teardown lifts it the same way.
    const cleanup = async () => {
      const qr = ds.createQueryRunner();
      await qr.connect();
      try {
        await qr.startTransaction();
        await qr.query(`SET LOCAL session_replication_role = replica`);
        for (const id of created) {
          await qr.query(`DELETE FROM "expense_allocations" WHERE "expenseId" = $1`, [id]);
          await qr.query(`DELETE FROM "expenses" WHERE "id" = $1`, [id]);
        }
        await qr.query(`DELETE FROM "expense_categories" WHERE "id" = $1`, [cat.id]);
        await qr.commitTransaction();
      } catch (e) {
        await qr.rollbackTransaction();
        throw e;
      } finally {
        await qr.release();
      }
    };
    try {
      await add(ORACLE.branch.riyadh, 70);
      await add(ORACLE.branch.jeddah, 30);
      const all = await svc.profit(ORACLE.tenantA, owner(), NOV);
      const exp = all.steps.find((s) => s.key === 'operatingExpenses')!;
      expect(exp.amount).toBe(100);
      expect(exp.byCategory!.reduce((a, c) => a + c.amount, 0)).toBe(100);
      const mine = await svc.profit(ORACLE.tenantA, branchManager(), NOV);
      expect(mine.steps.find((s) => s.key === 'operatingExpenses')?.amount).toBe(70);
    } finally {
      await cleanup();
    }
  });

  it_('cash flow: net equals the summary tile; transfers are listed but never in the net; an account row closes at opening + in − out', async () => {
    const flow = await svc.cashFlow(ORACLE.tenantA, owner(), NOV);
    const summary = await svc.summary(ORACLE.tenantA, owner(), NOV);
    expect(flow.tracked).toBe(true);
    expect(flow.netCashFlow).toBe(summary.metrics.netCashFlow);
    for (const row of flow.byAccount) {
      expect(Math.round((row.opening + row.in - row.out) * 100) / 100).toBe(row.closing);
    }
    for (const row of flow.byCategory) {
      expect(row.excludedFromNet).toBe(row.category === 'TRANSFER' || row.category === 'PAYOUT_RECEIVED');
    }
  });

  it_('statement budget: profit costs at most 5 statements and cash flow at most 3 (cold)', async () => {
    // The currency/timezone lookups are cached for 60 s in production (this spec's cache is a
    // passthrough), so the budget is the endpoint's OWN statements: measure and subtract them.
    await svc.profit(ORACLE.tenantA, owner(), DEC); // creates the lazily-made finance-settings row
    const lookups = (
      await countQueries(ds, () => advancedSvc.reportingCurrency(ORACLE.tenantA))
    ).statements.length;
    const profit = await countQueries(ds, () => svc.profit(ORACLE.tenantA, owner(), NOV));
    expect(profit.statements.length - lookups).toBeLessThanOrEqual(5);
    const flow = await countQueries(ds, () => svc.cashFlow(ORACLE.tenantA, owner(), NOV));
    expect(flow.statements.length - lookups).toBeLessThanOrEqual(3);
  });

  it_('a bad range is refused before any money query', async () => {
    await expect(
      svc.summary(ORACLE.tenantA, owner(), { from: '2026-12-01', to: '2026-11-01' }),
    ).rejects.toBeDefined();
  });
});
