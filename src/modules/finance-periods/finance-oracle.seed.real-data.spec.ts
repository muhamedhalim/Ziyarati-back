/**
 * Spec 018, T002 — the finance oracle seed loads cleanly, is idempotent, and its
 * independent SQL oracle agrees with the hand-derived expectations
 * (quickstart S1/S2). Needs a migrated, RBAC-seeded Postgres via `SeedDataSource`
 * (`DATABASE_URL`) — never the dev or production database.
 */
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  ORACLE,
  fixedId,
  removeFinanceOracle,
  seedFinanceOracle,
} from '../../../test/fixtures/finance-oracle.seed';
import {
  EXPECTED,
  invoiceKey,
  oracleCollections,
  oracleOtherCurrency,
  oracleReceivables,
  oracleSales,
} from '../../../test/fixtures/finance-oracle.expected';

describe('finance oracle seed — real Postgres', () => {
  let ds: DataSource;
  let available = false;

  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of [
      'tenants',
      'branches',
      'users',
      'staff_profiles',
      'services',
      'customers',
      'appointments',
      'appointment_services',
      'consultation_sales',
      'invoices',
      'payments',
      'refunds',
      'branch_users',
    ]) {
      const col = table === 'tenants' ? 'id' : '"tenantId"';
      const [row] = await ds.query(
        `SELECT count(*)::int AS c FROM ${table} WHERE ${col} = ANY($1::uuid[])`,
        [[ORACLE.tenantA, ORACLE.tenantB]],
      );
      out[table] = row.c;
    }
    return out;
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
    if (!roles.c) {
      infraUnavailable('Postgres with the RBAC seed applied');
      return;
    }
    available = true;
    await removeFinanceOracle(ds); // start from a clean slate
  }, 60_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) await removeFinanceOracle(ds);
      await ds.destroy();
    }
  });

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  guard('fixed ids are distinct valid uuids', async () => {
    expect(fixedId(1)).toBe('0f1a0000-0000-4000-8000-000000000001');
    const all = JSON.stringify(ORACLE).match(/0f1a0000-[0-9a-f-]+/g)!;
    expect(new Set(all).size).toBe(all.length);
  });

  guard('loading twice yields identical row counts (idempotent)', async () => {
    await seedFinanceOracle(ds);
    const first = await counts();
    await seedFinanceOracle(ds);
    expect(await counts()).toEqual(first);
    expect(first).toMatchObject({
      tenants: 2,
      branches: 4,
      users: 8,
      staff_profiles: 3,
      services: 3,
      customers: 3,
      appointments: 7,
      appointment_services: 7,
      consultation_sales: 7,
      invoices: 4,
      payments: 4,
      refunds: 3,
      branch_users: 1,
    });
  });

  guard(
    'every role has a user and the Branch manager is assigned to Riyadh only',
    async () => {
      const roles = await ds.query(
        `SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur."roleId"
        WHERE ur."userId" IN (SELECT id FROM users WHERE "tenantId" = $1) ORDER BY r.slug`,
        [ORACLE.tenantA],
      );
      expect(roles.map((r: { slug: string }) => r.slug)).toEqual([
        'branch_manager',
        'doctor',
        'doctor',
        'manager',
        'nurse',
        'owner',
        'receptionist',
      ]);
      const bm = await ds.query(
        `SELECT "branchId" FROM branch_users WHERE "userId" = $1`,
        [ORACLE.user.branchManager],
      );
      expect(bm).toEqual([{ branchId: ORACLE.branch.riyadh }]);
    },
  );

  guard('clinic A has three branches, one in another timezone', async () => {
    const rows = await ds.query(
      `SELECT timezone FROM branches WHERE "tenantId" = $1 ORDER BY name`,
      [ORACLE.tenantA],
    );
    expect(rows.map((r: { timezone: string }) => r.timezone)).toEqual([
      'Africa/Cairo',
      'Asia/Riyadh',
      'Asia/Riyadh',
    ]);
  });

  describe.each(['october', 'november', 'december'] as const)(
    'the SQL oracle agrees with the hand-derived %s figures',
    (key) => {
      guard('sales and collections', async () => {
        const w = EXPECTED[key];
        expect(await oracleSales(ds, ORACLE.tenantA, w.from, w.to)).toEqual({
          grossSales: w.grossSales,
          discounts: w.discounts,
          netSales: w.netSales,
        });
        expect(
          await oracleCollections(ds, ORACLE.tenantA, w.from, w.to),
        ).toEqual({
          grossCollections: w.grossCollections,
          refunds: w.refunds,
          collectedRevenue: w.collectedRevenue,
        });
      });
    },
  );

  guard(
    'the USD payment is excluded from reporting-currency sums and disclosed',
    async () => {
      expect(
        await oracleOtherCurrency(
          ds,
          ORACLE.tenantA,
          '2026-11-01',
          '2026-12-01',
        ),
      ).toEqual(EXPECTED.otherCurrencyNovember);
    },
  );

  guard(
    'a refund in a later month never changes an earlier month (S1.4)',
    async () => {
      const nov = await oracleCollections(
        ds,
        ORACLE.tenantA,
        '2026-11-01',
        '2026-12-01',
      );
      expect(nov.refunds).toBe(50); // the 20 refunded on 2 Dec is NOT in November
      const dec = await oracleCollections(
        ds,
        ORACLE.tenantA,
        '2026-12-01',
        '2027-01-01',
      );
      expect(dec.refunds).toBe(50); // 30 (V4) + 20 (V1's payment)
    },
  );

  guard(
    'branch figures sum to the clinic total, and a branch filter narrows correctly',
    async () => {
      const dec = EXPECTED.december;
      const all = await oracleSales(ds, ORACLE.tenantA, dec.from, dec.to);
      const jeddah = await oracleSales(ds, ORACLE.tenantA, dec.from, dec.to, [
        ORACLE.branch.jeddah,
      ]);
      const cairo = await oracleSales(ds, ORACLE.tenantA, dec.from, dec.to, [
        ORACLE.branch.cairo,
      ]);
      expect(jeddah.grossSales).toBe(300);
      expect(cairo.grossSales).toBe(100);
      expect(jeddah.grossSales + cairo.grossSales).toBe(all.grossSales);
    },
  );

  guard(
    'the Cairo visit lands on 1 December in the clinic timezone although it is 30 November in UTC',
    async () => {
      const [row] = await ds.query(
        `SELECT recognized_at FROM consultation_sales WHERE "appointmentId" = $1`,
        [ORACLE.appt.cairo],
      );
      expect(new Date(row.recognized_at).toISOString()).toBe(
        '2026-11-30T22:30:00.000Z',
      );
      const nov = await oracleSales(
        ds,
        ORACLE.tenantA,
        '2026-11-01',
        '2026-12-01',
      );
      expect(nov.grossSales).toBe(900); // not 1,000: the Cairo sale is December's
    },
  );

  guard(
    'receivables as of a date follow Q2/OD-2 (balance after a partial refund; a credit leaves nothing owed)',
    async () => {
      const nov20 = await oracleReceivables(ds, ORACLE.tenantA, '2026-11-20');
      expect(nov20.total).toBe(EXPECTED.receivablesAsOfNov20.total);
      expect(nov20.byInvoice[invoiceKey.v1]).toBe(
        EXPECTED.receivablesAsOfNov20.byInvoice.v1,
      ); // 300 − (200 − 50) = 150
      expect(nov20.byInvoice[invoiceKey.v2]).toBe(
        EXPECTED.receivablesAsOfNov20.byInvoice.v2,
      );
      expect(nov20.byInvoice[invoiceKey.v4]).toBeUndefined(); // not issued yet

      const dec31 = await oracleReceivables(ds, ORACLE.tenantA, '2026-12-31');
      expect(dec31.byInvoice[invoiceKey.v4]).toBe(0); // fully paid, 30 refunded as a credit → 0 owed
      expect(dec31.byInvoice[invoiceKey.v1]).toBe(
        EXPECTED.receivablesAsOfDec31.byInvoice.v1 + 20,
      ); // the 20 refund on 2 Dec returns more
    },
  );

  guard(
    'clinic B is isolated: its rows never appear in clinic A figures',
    async () => {
      const b = await oracleSales(
        ds,
        ORACLE.tenantB,
        '2026-11-01',
        '2026-12-01',
      );
      expect(b.grossSales).toBe(EXPECTED.clinicB.grossSalesNovember);
      const bc = await oracleCollections(
        ds,
        ORACLE.tenantB,
        '2026-11-01',
        '2026-12-01',
      );
      expect(bc.grossCollections).toBe(
        EXPECTED.clinicB.grossCollectionsNovember,
      );
      const a = await oracleSales(
        ds,
        ORACLE.tenantA,
        '2026-11-01',
        '2026-12-01',
      );
      expect(a.grossSales).toBe(900);
    },
  );
});
