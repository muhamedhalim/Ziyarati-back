/**
 * Spec 018, T024 — the collected-revenue authority and the refund classifier,
 * checked against REAL Postgres on the finance oracle (quickstart S1).
 *
 *   November: collections 200, refunds 50 (a collection reversal: V1's invoice
 *             was only partly paid), collected revenue 150
 *   December: collections 300, refunds 50 = 30 sales refund (V4 was fully paid, a
 *             credit) + 20 collection reversal (V1's payment, refunded on 12-02 —
 *             November stays 150, US1 AC3), collected revenue 250
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`) —
 * never the dev or production database.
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
  oracleCollections,
} from '../../../test/fixtures/finance-oracle.expected';
import { countQueries } from '../../../test/helpers/query-budget';
import { monthRangeInZone } from '../analytics/analytics.constants';
import {
  EVENT_BRANCH_FILTER_SQL,
  REFUND_CLASS,
  classifyRefund,
  clinicMoneyEventsSql,
  queryCollectedRevenueBuckets,
  queryCollectedRevenueByStaff,
  queryCollectedRevenueNet,
  queryCollectedRevenueTotals,
  queryOtherCurrencyCollected,
} from './collected-revenue.sql';

describe('collected revenue authority — real Postgres', () => {
  let ds: DataSource;
  let available = false;

  const nov = () => monthRangeInZone('2026-11', REPORTING_TZ);
  const dec = () => monthRangeInZone('2026-12', REPORTING_TZ);
  const args = (
    window: { start: Date; end: Date } | null,
    branchIds?: string[] | null,
    tenantId: string = ORACLE.tenantA,
  ) => ({ tenantId, currency: REPORTING_CURRENCY, window, branchIds });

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
  }, 120_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  const it_ = (name: string, fn: () => Promise<void>, timeout = 30_000) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    }, timeout);

  it_('November: collections 200, refunds 50 (all a collection reversal), collected revenue 150', async () => {
    const t = await queryCollectedRevenueTotals(ds, args(nov()));
    expect(t.grossCollections).toBe(EXPECTED.november.grossCollections);
    expect(t.refunds).toEqual({
      total: 50,
      sales: 0,
      collectionReversal: 50,
      prepayment: 0,
    });
    expect(t.collectedRevenue).toBe(EXPECTED.november.collectedRevenue);
  });

  it_('December: collections 300, refunds 50 = 30 sales refund + 20 collection reversal, collected revenue 250', async () => {
    const t = await queryCollectedRevenueTotals(ds, args(dec()));
    expect(t.grossCollections).toBe(300);
    expect(t.refunds).toEqual({
      total: 50,
      sales: 30,
      collectionReversal: 20,
      prepayment: 0,
    });
    expect(t.collectedRevenue).toBe(EXPECTED.december.collectedRevenue);
  });

  it_('US1 AC3: a refund completed in December never changes November', async () => {
    const before = await queryCollectedRevenueNet(ds, args(nov()));
    expect(before).toBe(150);
    // V1's payment (Nov) was refunded 20 on 12-02: December carries it, November does not.
    const decBuckets = await queryCollectedRevenueBuckets(
      ds,
      args(dec()),
      `to_char(e.event_at AT TIME ZONE '${REPORTING_TZ}', 'YYYY-MM-DD')`,
    );
    expect(decBuckets).toEqual(
      expect.arrayContaining([{ bucket: '2026-12-02', sum: -20 }]),
    );
  });

  it_('agrees with the independent SQL oracle for every window', async () => {
    for (const [w, from, to] of [
      [nov(), '2026-11-01', '2026-12-01'],
      [dec(), '2026-12-01', '2027-01-01'],
      [monthRangeInZone('2026-10', REPORTING_TZ), '2026-10-01', '2026-11-01'],
    ] as const) {
      const t = await queryCollectedRevenueTotals(ds, args(w));
      const o = await oracleCollections(ds, ORACLE.tenantA, from, to);
      expect(t.grossCollections).toBe(o.grossCollections);
      expect(t.refunds.total).toBe(o.refunds);
      expect(t.collectedRevenue).toBe(o.collectedRevenue);
    }
  });

  it_('the pieces always add up: gross − refunds = collected, split sums to total', async () => {
    const t = await queryCollectedRevenueTotals(ds, args(null));
    expect(t.grossCollections - t.refunds.total).toBeCloseTo(
      t.collectedRevenue,
      2,
    );
    expect(
      t.refunds.sales + t.refunds.collectionReversal + t.refunds.prepayment,
    ).toBeCloseTo(t.refunds.total, 2);
    // all time = 200 + 300 collections (the 80 USD is another currency), 100 refunded
    expect(t.grossCollections).toBe(500);
    expect(t.refunds.total).toBe(100);
  });

  it_('another currency is excluded from the sums and disclosed, never converted', async () => {
    const other = await queryOtherCurrencyCollected(ds, args(nov()));
    expect(other).toEqual(EXPECTED.otherCurrencyNovember);
    const t = await queryCollectedRevenueTotals(ds, args(nov()));
    expect(t.grossCollections).toBe(200); // the USD 80 is not in it
  });

  it_('tenant isolation: clinic B sees only its own 100, clinic A never includes it', async () => {
    const b = await queryCollectedRevenueTotals(
      ds,
      args(nov(), undefined, ORACLE.tenantB),
    );
    expect(b.grossCollections).toBe(EXPECTED.clinicB.grossCollectionsNovember);
    expect(b.refunds.total).toBe(0);
    const a = await queryCollectedRevenueTotals(ds, args(nov()));
    expect(a.grossCollections).toBe(200);
  });

  it_('branch scope: a branch sees its own events; an empty scope sees nothing (fails closed)', async () => {
    const riyadhNov = await queryCollectedRevenueTotals(ds, {
      ...args(nov()),
      branchIds: [ORACLE.branch.riyadh],
    });
    expect(riyadhNov.grossCollections).toBe(200);
    expect(riyadhNov.refunds.total).toBe(50);

    const jeddahDec = await queryCollectedRevenueTotals(ds, {
      ...args(dec()),
      branchIds: [ORACLE.branch.jeddah],
    });
    expect(jeddahDec.grossCollections).toBe(300);
    expect(jeddahDec.refunds).toMatchObject({ total: 30, sales: 30 });

    const none = await queryCollectedRevenueTotals(ds, {
      ...args(nov()),
      branchIds: [],
    });
    expect(none.grossCollections).toBe(0);
    expect(none.refunds.total).toBe(0);

    // branches add up to the clinic total
    const sum = await Promise.all(
      [ORACLE.branch.riyadh, ORACLE.branch.jeddah, ORACLE.branch.cairo].map(
        (b) =>
          queryCollectedRevenueNet(ds, { ...args(dec()), branchIds: [b] }),
      ),
    );
    expect(sum.reduce((a, b) => a + b, 0)).toBe(
      await queryCollectedRevenueNet(ds, args(dec())),
    );
  });

  it_('a payment with no branch and no visit is unattributed: clinic-wide callers only', async () => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO payments (id, "tenantId", amount, status, purpose, currency, gateway, paid_at)
       VALUES ($1,$2,40,'PAID','MANUAL','SAR','counter','2026-11-10T10:00:00Z')`,
      [id, ORACLE.tenantA],
    );
    const wide = await queryCollectedRevenueNet(ds, args(nov()));
    const allBranches = await queryCollectedRevenueNet(ds, {
      ...args(nov()),
      branchIds: [
        ORACLE.branch.riyadh,
        ORACLE.branch.jeddah,
        ORACLE.branch.cairo,
      ],
    });
    expect(wide).toBe(190); // 150 + 40
    expect(allBranches).toBe(150); // the unattributed 40 is in no branch
    await ds.query(`DELETE FROM payments WHERE id = $1`, [id]);
  });

  it_('per practitioner: events of paid visits only, refunds subtract', async () => {
    const rows = await queryCollectedRevenueByStaff(ds, args(dec()));
    const total = rows.reduce((a, r) => a + r.revenue, 0);
    // V4 (300 − 30, Jeddah) and V1's −20 refund; all have a visit practitioner
    expect(total).toBe(250);
  });

  it_('refund classes: sales refund, collection reversal and prepayment, fixed per refund', async () => {
    const rows: Array<{ id: string; refund_class: string }> = await ds.query(
      `SELECT e.payment_id AS id, e.refund_class
         FROM ${clinicMoneyEventsSql()}
        WHERE e.kind = 'REFUND' AND ${EVENT_BRANCH_FILTER_SQL}`,
      [ORACLE.tenantA, REPORTING_CURRENCY, null, null, null],
    );
    const byPayment = new Map<string, string[]>();
    for (const r of rows) {
      byPayment.set(r.id, [...(byPayment.get(r.id) ?? []), r.refund_class]);
    }
    expect(byPayment.get(ORACLE.payment.v1)?.sort()).toEqual([
      REFUND_CLASS.COLLECTION_REVERSAL,
      REFUND_CLASS.COLLECTION_REVERSAL,
    ]);
    expect(byPayment.get(ORACLE.payment.v4)).toEqual([REFUND_CLASS.SALES]);
  });

  it_('legacy NULL invoice_effect is treated as CREDIT: a refund with a recognised sale is then a sales refund', async () => {
    await ds.query(
      `UPDATE refunds SET invoice_effect = NULL WHERE id = $1`,
      [ORACLE.refund.v1a],
    );
    try {
      const t = await queryCollectedRevenueTotals(ds, args(nov()));
      expect(t.refunds).toMatchObject({
        total: 50,
        sales: 50, // V1 has a recognised sale and NULL counts as CREDIT
        collectionReversal: 0,
      });
    } finally {
      await ds.query(
        `UPDATE refunds SET invoice_effect = 'RETURN' WHERE id = $1`,
        [ORACLE.refund.v1a],
      );
    }
  });

  it_('prepayment and non-visit refunds: no recognised sale → PREPAYMENT; a MANUAL issued invoice → SALES (C18)', async () => {
    const preP = randomUUID();
    const preR = randomUUID();
    const manP = randomUUID();
    const manR = randomUUID();
    const manInv = randomUUID();
    await ds.query(
      `INSERT INTO payments (id, "tenantId", "branchId", amount, status, purpose, currency, gateway, paid_at)
       VALUES ($1,$2,$3,60,'PARTIALLY_REFUNDED','BOOKING','SAR','counter','2026-11-12T10:00:00Z')`,
      [preP, ORACLE.tenantA, ORACLE.branch.riyadh],
    );
    await ds.query(
      `INSERT INTO refunds (id, "tenantId", "paymentId", amount, status, created_at, completed_at, invoice_effect)
       VALUES ($1,$2,$3,25,'SUCCEEDED','2026-11-13T10:00:00Z','2026-11-13T10:00:00Z',NULL)`,
      [preR, ORACLE.tenantA, preP],
    );
    await ds.query(
      `INSERT INTO invoices (id, "tenantId", "branchId", invoice_number, currency, status, total_amount, source, issued_at)
       VALUES ($1,$2,$3,'ORC-MANUAL-1','SAR','OPEN',100,'MANUAL','2026-11-14T08:00:00Z')`,
      [manInv, ORACLE.tenantA, ORACLE.branch.riyadh],
    );
    await ds.query(
      `INSERT INTO payments (id, "tenantId", "branchId", "invoiceId", amount, status, purpose, currency, gateway, paid_at)
       VALUES ($1,$2,$3,$4,100,'PARTIALLY_REFUNDED','MANUAL','SAR','counter','2026-11-14T09:00:00Z')`,
      [manP, ORACLE.tenantA, ORACLE.branch.riyadh, manInv],
    );
    await ds.query(
      `INSERT INTO refunds (id, "tenantId", "paymentId", amount, status, created_at, completed_at, invoice_effect)
       VALUES ($1,$2,$3,10,'SUCCEEDED','2026-11-15T10:00:00Z','2026-11-15T10:00:00Z','CREDIT')`,
      [manR, ORACLE.tenantA, manP],
    );
    try {
      const t = await queryCollectedRevenueTotals(ds, args(nov()));
      expect(t.refunds).toEqual({
        total: 85, // 50 + 25 + 10
        sales: 10,
        collectionReversal: 50,
        prepayment: 25,
      });
      expect(t.grossCollections).toBe(360); // 200 + 60 + 100
    } finally {
      await ds.query(`DELETE FROM refunds WHERE id = ANY($1::uuid[])`, [
        [preR, manR],
      ]);
      await ds.query(`DELETE FROM payments WHERE id = ANY($1::uuid[])`, [
        [preP, manP],
      ]);
      await ds.query(`DELETE FROM invoices WHERE id = $1`, [manInv]);
    }
  });

  it_('the TypeScript predicate and the SQL classification agree on every refund', async () => {
    const rows: Array<{
      id: string;
      effect: 'CREDIT' | 'RETURN' | null;
      sale: boolean;
      manual: boolean;
      cls: string;
    }> = await ds.query(
      `SELECT r.id, r."invoice_effect" AS effect,
              EXISTS (SELECT 1 FROM consultation_sales cs
                       WHERE cs."tenantId" = r."tenantId" AND cs."appointmentId" = p."appointmentId") AS sale,
              (inv.id IS NOT NULL AND inv."appointmentId" IS NULL AND inv.source = 'MANUAL' AND inv.status <> 'DRAFT') AS manual,
              e.refund_class AS cls
         FROM refunds r
         JOIN payments p ON p.id = r."paymentId"
         LEFT JOIN invoices inv ON inv.id = p."invoiceId"
         JOIN ${clinicMoneyEventsSql()} ON e.payment_id = p.id AND e.kind = 'REFUND'
        WHERE r."tenantId" = $1 AND r.status = 'SUCCEEDED'
          AND e.event_at = COALESCE(r.completed_at, r.created_at) AND ${EVENT_BRANCH_FILTER_SQL}`,
      [ORACLE.tenantA, REPORTING_CURRENCY, null, null, null],
    );
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) {
      expect(
        classifyRefund({
          invoiceEffect: r.effect,
          hasRecognisedVisitSale: r.sale,
          hasIssuedNonVisitInvoice: r.manual,
        }),
      ).toBe(r.cls);
    }
  });

  it_('one statement per call (query budget 1), whatever the window and scope', async () => {
    const runs: Array<() => Promise<unknown>> = [
      () => queryCollectedRevenueTotals(ds, args(nov())),
      () => queryCollectedRevenueNet(ds, args(dec())),
      () =>
        queryCollectedRevenueTotals(ds, {
          ...args(nov()),
          branchIds: [ORACLE.branch.riyadh],
        }),
      () => queryOtherCurrencyCollected(ds, args(nov())),
    ];
    for (const run of runs) {
      const { statements } = await countQueries(ds, run);
      expect(statements.length).toBe(1);
    }
  });

  it_('EXPLAIN: the window predicate can use the partial indexes (no seq scan on a selective window)', async () => {
    // Structural check on the SQL (the plan on a tiny scratch table is cost-dependent): both legs
    // filter on the stamped column first, with the created_at fallback only for NULL stamps.
    const sql = clinicMoneyEventsSql();
    expect(sql).toContain(`p."paid_at" >= COALESCE($3::timestamptz`);
    expect(sql).toContain(`r."completed_at" >= COALESCE($3::timestamptz`);
    expect(sql).toContain(`p."paid_at" IS NULL`);
    expect(sql).toContain(`r."completed_at" IS NULL`);
  });
});
