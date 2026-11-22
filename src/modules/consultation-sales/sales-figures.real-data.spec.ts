/**
 * Spec 018, T029 — Gross Sales, Discounts and Net Sales (and the non-visit
 * sales) checked against REAL Postgres on the finance oracle (quickstart S1).
 *
 *   November: gross 900, discounts 50, net 850 (V1 300 + V2 300 + V3 250 sold off 300)
 *   December: V4 300 + the Cairo visit 100 (already 1 Dec in the clinic's timezone)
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
  REPORTING_CURRENCY,
  REPORTING_TZ,
  oracleSales,
} from '../../../test/fixtures/finance-oracle.expected';
import { countQueries } from '../../../test/helpers/query-budget';
import { monthRangeInZone } from '../analytics/analytics.constants';
import { ConsultationSalesService } from './consultation-sales.service';
import type { SalesDimension, SalesScope } from './sales-figures.sql';

describe('gross / discounts / net sales — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let svc: ConsultationSalesService;

  const nov = () => monthRangeInZone('2026-11', REPORTING_TZ);
  const dec = () => monthRangeInZone('2026-12', REPORTING_TZ);
  const scope = (
    window: { start: Date; end: Date },
    branchIds: string[] | null = null,
    tenantId: string = ORACLE.tenantA,
  ): SalesScope => ({
    tenantId,
    currency: REPORTING_CURRENCY,
    window,
    branchIds,
  });

  const manualInvoice = async (o: {
    number: string;
    issuedAt: string | null;
    subtotal: number | null;
    discount: number;
    total: number;
    status?: string;
    voidedAt?: string | null;
    branchId?: string | null;
    currency?: string;
    deleted?: boolean;
  }) => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO invoices (id, "tenantId", "branchId", invoice_number, currency, status, total_amount,
                             subtotal_amount, discount_amount, source, issued_at, voided_at, deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'MANUAL',$10,$11,$12)`,
      [
        id,
        ORACLE.tenantA,
        o.branchId === undefined ? ORACLE.branch.riyadh : o.branchId,
        o.number,
        o.currency ?? 'SAR',
        o.status ?? 'OPEN',
        o.total,
        o.subtotal,
        o.discount,
        o.issuedAt,
        o.voidedAt ?? null,
        o.deleted ? new Date().toISOString() : null,
      ],
    );
    return id;
  };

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
        WHERE table_name = 'invoices' AND column_name = 'voided_at'`,
    );
    if (!roles.c || !col.c) {
      infraUnavailable('Postgres migrated to RefundCompletedAtInvoiceBalance');
      return;
    }
    available = true;
    await removeFinanceOracle(ds);
    await seedFinanceOracle(ds);
    svc = new ConsultationSalesService(ds);
  }, 120_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  afterEach(async () => {
    if (available) {
      // The oracle's own rows stay; only the invoices a test added are removed.
      await ds.query(
        `DELETE FROM invoices WHERE "tenantId" = $1 AND invoice_number LIKE 'T029-%'`,
        [ORACLE.tenantA],
      );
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

  it_('November: gross 900, discounts 50, net 850, no non-visit sales (quickstart S1)', async () => {
    const t = await svc.salesTotals(scope(nov()));
    expect(t).toMatchObject({
      grossSales: EXPECTED.november.grossSales,
      discounts: EXPECTED.november.discounts,
      netSales: EXPECTED.november.netSales,
      nonVisitSales: 0,
      visits: 3,
      invoices: 0,
    });
  });

  it_('December and October: the Cairo visit is December in the clinic timezone; the insurance visit is a sale', async () => {
    const d = await svc.salesTotals(scope(dec()));
    expect(d).toMatchObject({ grossSales: 400, discounts: 0, netSales: 400 });
    const o = await svc.salesTotals(
      scope(monthRangeInZone('2026-10', REPORTING_TZ)),
    );
    expect(o).toMatchObject({
      grossSales: EXPECTED.october.grossSales,
      netSales: EXPECTED.october.netSales,
    });
  });

  it_('agrees with the independent SQL oracle for every window', async () => {
    for (const [w, from, to] of [
      [nov(), '2026-11-01', '2026-12-01'],
      [dec(), '2026-12-01', '2027-01-01'],
      [monthRangeInZone('2026-10', REPORTING_TZ), '2026-10-01', '2026-11-01'],
    ] as const) {
      const t = await svc.salesTotals(scope(w));
      const o = await oracleSales(ds, ORACLE.tenantA, from, to);
      expect(t.grossSales).toBe(o.grossSales);
      expect(t.discounts).toBe(o.discounts);
      expect(t.netSales).toBe(o.netSales);
    }
  });

  it_('every breakdown dimension sums to the total exactly (rows incl. the unattributed bucket)', async () => {
    const total = await svc.salesTotals(scope(nov()));
    for (const dimension of [
      'branch',
      'doctor',
      'service',
      'channel',
      'period',
    ] as SalesDimension[]) {
      for (const granularity of ['day', 'week', 'month'] as const) {
        if (dimension !== 'period' && granularity !== 'day') continue;
        const rows = await svc.salesBreakdown(scope(nov()), dimension, {
          granularity,
          timezone: REPORTING_TZ,
        });
        const sum = (k: 'grossSales' | 'discounts' | 'netSales') =>
          Math.round(rows.reduce((a, r) => a + r[k], 0) * 100) / 100;
        expect(sum('grossSales')).toBe(total.grossSales);
        expect(sum('discounts')).toBe(total.discounts);
        expect(sum('netSales')).toBe(total.netSales);
      }
    }
  });

  it_('service breakdown comes from the stored lines: the promo service shows 300 gross, 250 net', async () => {
    const rows = await svc.salesBreakdown(scope(nov()), 'service');
    const promo = rows.find((r) => r.key === ORACLE.service.promo);
    expect(promo).toMatchObject({
      grossSales: 300,
      discounts: 50,
      netSales: 250,
      count: 1,
    });
    const plain = rows.find((r) => r.key === ORACLE.service.plain);
    expect(plain).toMatchObject({ grossSales: 600, netSales: 600, count: 2 });
  });

  it_('a visit whose lines were never stored counts once as "unattributed", so the dimension still adds up', async () => {
    await ds.query(
      `DELETE FROM consultation_sale_lines WHERE "tenantId" = $1`,
      [ORACLE.tenantA],
    ).catch(async () => {
      // append-only: remove under the replica role, as a backfill rollback would
      const qr = ds.createQueryRunner();
      await qr.connect();
      try {
        await qr.query(`SET session_replication_role = replica`);
        await qr.query(`DELETE FROM consultation_sale_lines WHERE "tenantId" = $1`, [
          ORACLE.tenantA,
        ]);
        await qr.query(`SET session_replication_role = DEFAULT`);
      } finally {
        await qr.release();
      }
    });
    try {
      const rows = await svc.salesBreakdown(scope(nov()), 'service');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ key: null, grossSales: 900, netSales: 850 });
    } finally {
      // restore the lines the oracle seed stores
      await seedFinanceOracle(ds);
      const [{ c }] = await ds.query(
        `SELECT count(*)::int AS c FROM consultation_sale_lines WHERE "tenantId" = $1`,
        [ORACLE.tenantA],
      );
      expect(c).toBeGreaterThan(0);
    }
  });

  it_('branch scope: branches add up to the clinic, an empty scope is zero, unattributed is clinic-wide only', async () => {
    const wide = await svc.salesTotals(scope(nov()));
    const riyadh = await svc.salesTotals(scope(nov(), [ORACLE.branch.riyadh]));
    const jeddah = await svc.salesTotals(scope(nov(), [ORACLE.branch.jeddah]));
    expect(riyadh.netSales).toBe(850);
    expect(jeddah.netSales).toBe(0);
    expect(riyadh.netSales + jeddah.netSales).toBe(wide.netSales);
    const none = await svc.salesTotals(scope(nov(), []));
    expect(none).toMatchObject({ grossSales: 0, netSales: 0, visits: 0 });

    // a branchless manual invoice is "unattributed": invisible to a branch-restricted caller
    await manualInvoice({
      number: 'T029-NB',
      issuedAt: '2026-11-14T08:00:00Z',
      subtotal: 100,
      discount: 0,
      total: 100,
      branchId: null,
    });
    const wideNow = await svc.salesTotals(scope(nov()));
    const riyadhNow = await svc.salesTotals(scope(nov(), [ORACLE.branch.riyadh]));
    expect(wideNow.netSales).toBe(950);
    expect(riyadhNow.netSales).toBe(850);
    const rows = await svc.salesBreakdown(scope(nov()), 'branch');
    expect(rows.find((r) => r.key === null)).toMatchObject({ netSales: 100 });
  });

  it_('non-visit sales: an issued manual invoice counts on its issue date with its own discount (gross 200, discount 20, net 180)', async () => {
    await manualInvoice({
      number: 'T029-1',
      issuedAt: '2026-11-14T08:00:00Z',
      subtotal: 200,
      discount: 20,
      total: 180,
    });
    const t = await svc.salesTotals(scope(nov()));
    expect(t).toMatchObject({
      grossSales: 1100,
      discounts: 70, // 50 promotion + 20 invoice discount
      netSales: 1030,
      nonVisitSales: 180,
      visits: 3,
      invoices: 1,
    });
  });

  it_('a hand-made invoice with no subtotal: gross = total + discount, so net = gross − discount', async () => {
    await manualInvoice({
      number: 'T029-2',
      issuedAt: '2026-11-15T08:00:00Z',
      subtotal: null,
      discount: 10,
      total: 90,
    });
    const t = await svc.salesTotals(scope(nov()));
    expect(t.grossSales).toBe(1000); // 900 + 100
    expect(t.discounts).toBe(60); // 50 + 10
    expect(t.netSales).toBe(940); // 850 + 90
  });

  it_('a visit invoice’s discount is never added again (it is the promotion discount already in the sale)', async () => {
    await ds.query(
      `INSERT INTO invoices (id, "tenantId","appointmentId","branchId", invoice_number, currency, status, total_amount,
                             subtotal_amount, discount_amount, source, issued_at)
       VALUES ($1,$2,$3,$4,'T029-V3','SAR','OPEN',250,300,50,'VISIT','2026-11-05T09:00:00Z')`,
      [randomUUID(), ORACLE.tenantA, ORACLE.appt.v3, ORACLE.branch.riyadh],
    );
    const t = await svc.salesTotals(scope(nov()));
    expect(t.discounts).toBe(50);
    expect(t.grossSales).toBe(900);
    expect(t.invoices).toBe(0);
  });

  it_('voiding an issued manual invoice posts the negative on the VOID date; the issue month never changes (OD-3)', async () => {
    await manualInvoice({
      number: 'T029-3',
      issuedAt: '2026-11-14T08:00:00Z',
      subtotal: 200,
      discount: 20,
      total: 180,
      status: 'VOID',
      voidedAt: '2026-12-10T08:00:00Z',
    });
    const n = await svc.salesTotals(scope(nov()));
    expect(n).toMatchObject({ grossSales: 1100, discounts: 70, netSales: 1030 }); // November keeps it
    const d = await svc.salesTotals(scope(dec()));
    expect(d).toMatchObject({
      grossSales: 400 - 200,
      discounts: -20, // the void takes back the invoice's 20 discount: 0 − 20
      netSales: 400 - 180,
      nonVisitSales: -180,
      invoices: 0, // the void is not a new invoice
    });
    // all time: issue and void cancel out
    const all = await svc.salesTotals(
      scope({ start: nov().start, end: dec().end }),
    );
    expect(all.netSales).toBe(850 + 400);
  });

  it_('drafts, soft-deleted invoices and other-currency invoices are not sales', async () => {
    await manualInvoice({
      number: 'T029-D',
      issuedAt: null,
      subtotal: 50,
      discount: 0,
      total: 50,
      status: 'DRAFT',
    });
    await manualInvoice({
      number: 'T029-X',
      issuedAt: '2026-11-16T08:00:00Z',
      subtotal: 50,
      discount: 0,
      total: 50,
      deleted: true,
    });
    await manualInvoice({
      number: 'T029-U',
      issuedAt: '2026-11-17T08:00:00Z',
      subtotal: 50,
      discount: 0,
      total: 50,
      currency: 'USD',
    });
    const t = await svc.salesTotals(scope(nov()));
    expect(t.netSales).toBe(850);
    expect(t.invoices).toBe(0);
  });

  it_('tenant isolation: clinic B sees only its own 100; clinic A never includes it', async () => {
    const b = await svc.salesTotals(scope(nov(), null, ORACLE.tenantB));
    expect(b.netSales).toBe(EXPECTED.clinicB.grossSalesNovember);
    const a = await svc.salesTotals(scope(nov()));
    expect(a.netSales).toBe(850);
  });

  it_('regression: the Sales Trend (visits only) is unchanged by the new figures', async () => {
    await manualInvoice({
      number: 'T029-R',
      issuedAt: '2026-11-14T08:00:00Z',
      subtotal: 200,
      discount: 20,
      total: 180,
    });
    const trend = await svc.totals(
      ORACLE.tenantA,
      undefined,
      REPORTING_CURRENCY,
      nov(),
    );
    expect(trend).toEqual({ sales: 850, consultations: 3 }); // no manual invoice in the trend
  });

  it_('one statement per call, whatever the dimension', async () => {
    for (const run of [
      () => svc.salesTotals(scope(nov())),
      () => svc.salesBreakdown(scope(nov()), 'branch'),
      () => svc.salesBreakdown(scope(nov()), 'service'),
      () =>
        svc.salesBreakdown(scope(nov()), 'period', {
          granularity: 'week',
          timezone: REPORTING_TZ,
        }),
    ] as Array<() => Promise<unknown>>) {
      const { statements } = await countQueries(ds, run);
      expect(statements.length).toBe(1);
    }
  });
});
