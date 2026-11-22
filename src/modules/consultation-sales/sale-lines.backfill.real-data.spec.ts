/**
 * Spec 018, T028 — `scripts/backfill-sale-lines.ts` against REAL Postgres on the
 * finance oracle: dry run by default, lines allocated exactly as the live writer
 * does, one unattributed line when a visit lost its service rows, price
 * mismatches reported, idempotent, batched.
 *
 * Needs a migrated, RBAC-seeded Postgres via `SeedDataSource` (`DATABASE_URL`).
 */
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  ORACLE,
  removeFinanceOracle,
  seedFinanceOracle,
} from '../../../test/fixtures/finance-oracle.seed';
import { countQueries } from '../../../test/helpers/query-budget';
import { backfillSaleLines } from '../../../scripts/backfill-sale-lines';

describe('backfill-sale-lines — real Postgres', () => {
  let ds: DataSource;
  let available = false;

  /** Lines are append-only: removing them (as a rollback would) needs the replica role. */
  const clearLines = async () => {
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.query(`SET session_replication_role = replica`);
      await qr.query(`DELETE FROM consultation_sale_lines WHERE "tenantId" = ANY($1::uuid[])`, [
        [ORACLE.tenantA, ORACLE.tenantB],
      ]);
      await qr.query(`SET session_replication_role = DEFAULT`);
    } finally {
      await qr.release();
    }
  };
  const sales = async () =>
    ds.query(
      `SELECT s.id, s."appointmentId", s.amount, s.original_amount FROM consultation_sales s
        WHERE s."tenantId" = ANY($1::uuid[]) ORDER BY s.id`,
      [[ORACLE.tenantA, ORACLE.tenantB]],
    );
  const lineCount = async () =>
    (
      await ds.query(
        `SELECT count(*)::int AS c FROM consultation_sale_lines WHERE "tenantId" = ANY($1::uuid[])`,
        [[ORACLE.tenantA, ORACLE.tenantB]],
      )
    )[0].c as number;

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
    const [tbl] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.tables WHERE table_name = 'consultation_sale_lines'`,
    );
    if (!roles.c || !tbl.c) {
      infraUnavailable('Postgres migrated to ConsultationSaleLines');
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

  beforeEach(async () => {
    if (available) await clearLines();
  });

  const it_ = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  it_('dry run (the default) reports every sale without lines and writes nothing', async () => {
    const all = await sales();
    const r = await backfillSaleLines(ds, { apply: false });
    expect(r.sales).toBe(all.length);
    expect(r.inserted).toBe(0);
    expect(await lineCount()).toBe(0);
  });

  it_('apply stores one line per service row; Σ lines = the sale amount exactly, original amounts kept', async () => {
    const r = await backfillSaleLines(ds, { apply: true });
    const all = await sales();
    expect(r).toMatchObject({ sales: all.length, withLines: all.length, unattributed: 0 });
    expect(r.priceMismatch).toEqual([]);
    expect(r.inserted).toBe(all.length); // the oracle has one service line per visit
    for (const s of all) {
      const [agg] = await ds.query(
        `SELECT SUM(amount)::text AS a, SUM(original_amount)::text AS o, COUNT(*)::int AS n
           FROM consultation_sale_lines WHERE "saleId" = $1`,
        [s.id],
      );
      expect(Number(agg.a)).toBe(Number(s.amount));
      expect(Number(agg.o)).toBe(Number(s.original_amount));
      expect(agg.n).toBe(1);
    }
  });

  it_('a visit that lost its service rows gets ONE unattributed line holding the whole amount', async () => {
    await ds.query(`DELETE FROM appointment_services WHERE "appointmentId" = $1`, [ORACLE.appt.v1]);
    try {
      const r = await backfillSaleLines(ds, { apply: true });
      expect(r.unattributed).toBe(1);
      const [line] = await ds.query(
        `SELECT l."serviceId", l."appointmentServiceId", l.amount::text AS amount
           FROM consultation_sale_lines l JOIN consultation_sales s ON s.id = l."saleId"
          WHERE s."appointmentId" = $1`,
        [ORACLE.appt.v1],
      );
      expect(line.serviceId).toBeNull();
      expect(line.appointmentServiceId).toBeNull();
      expect(Number(line.amount)).toBe(300);
    } finally {
      await ds.query(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, original_price, duration_minutes)
         VALUES ($1,$2,$3,300,300,30)`,
        [ORACLE.tenantA, ORACLE.appt.v1, ORACLE.service.plain],
      );
    }
  });

  it_('a sale whose line prices no longer add up is listed — and still allocates to the sale amount', async () => {
    await ds.query(`UPDATE appointment_services SET price = 100 WHERE "appointmentId" = $1`, [ORACLE.appt.v2]);
    try {
      const r = await backfillSaleLines(ds, { apply: true });
      expect(r.priceMismatch).toEqual([
        expect.objectContaining({ saleAmount: 300, linesTotal: 100 }),
      ]);
      const [agg] = await ds.query(
        `SELECT SUM(l.amount)::text AS a FROM consultation_sale_lines l
           JOIN consultation_sales s ON s.id = l."saleId" WHERE s."appointmentId" = $1`,
        [ORACLE.appt.v2],
      );
      expect(Number(agg.a)).toBe(300);
    } finally {
      await ds.query(`UPDATE appointment_services SET price = 300 WHERE "appointmentId" = $1`, [ORACLE.appt.v2]);
    }
  });

  it_('a second --apply inserts 0 rows; sales that already have lines are never touched', async () => {
    await backfillSaleLines(ds, { apply: true });
    const before = await lineCount();
    const second = await backfillSaleLines(ds, { apply: true });
    expect(second).toMatchObject({ sales: 0, inserted: 0 });
    expect(await lineCount()).toBe(before);
  });

  it_('--tenant touches that clinic only', async () => {
    const r = await backfillSaleLines(ds, { apply: true, tenant: ORACLE.tenantB });
    expect(r.sales).toBe(1);
    const [{ c }] = await ds.query(
      `SELECT count(*)::int AS c FROM consultation_sale_lines WHERE "tenantId" = $1`,
      [ORACLE.tenantA],
    );
    expect(c).toBe(0);
  });

  it_('inserts are batched: one multi-row INSERT for the sales of a batch, never one per line', async () => {
    const { statements } = await countQueries(ds, () => backfillSaleLines(ds, { apply: true }));
    const inserts = statements.filter((s) => /INSERT INTO consultation_sale_lines/i.test(s));
    expect(inserts.length).toBe(1);
  });
});
