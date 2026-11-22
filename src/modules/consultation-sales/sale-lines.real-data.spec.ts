/**
 * Spec 018, T027 — a completed visit's sale stores its allocation over the
 * service lines, in the SAME statement batch, exactly once.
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
import { countQueries } from '../../../test/helpers/query-budget';
import { recordSaleForCompletedVisit } from './consultation-sales.service';

describe('sale lines are written with the sale — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let visitNo = 0;

  const completedVisit = async (
    total: number,
    lines: Array<{ price: number; original?: number | null }>,
  ) => {
    const id = randomUUID();
    // Each visit on its own day: the staff member can't overlap with themselves.
    const day = String(1 + visitNo++).padStart(2, '0');
    await ds.query(
      `INSERT INTO appointments (id, "tenantId","branchId","customerId","staffId", start_at, end_at, completed_at,
                                 status, payment_status, total_amount, currency, booked_timezone)
       VALUES ($1,$2,$3,$4,$5,('2026-10-' || $7 || 'T09:00:00Z')::timestamptz,('2026-10-' || $7 || 'T09:30:00Z')::timestamptz,('2026-10-' || $7 || 'T09:30:00Z')::timestamptz,
               'COMPLETED','UNPAID',$6,'SAR','Asia/Riyadh')`,
      [
        id,
        ORACLE.tenantA,
        ORACLE.branch.riyadh,
        ORACLE.customer.p1,
        ORACLE.staff.doctor1,
        total,
        day,
      ],
    );
    const apptServiceIds: string[] = [];
    for (const l of lines) {
      const [row] = await ds.query(
        `INSERT INTO appointment_services ("tenantId","appointmentId","serviceId", price, original_price, duration_minutes)
         VALUES ($1,$2,$3,$4,$5,30) RETURNING id`,
        [
          ORACLE.tenantA,
          id,
          ORACLE.service.plain,
          l.price,
          l.original === undefined ? null : l.original,
        ],
      );
      apptServiceIds.push(row.id);
    }
    return { id, apptServiceIds };
  };

  /** The visit's lines in the order of its SERVICE lines (they share one created_at, so never rely on it). */
  const linesOf = async (appointmentId: string, order: string[] = []) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows: Array<Record<string, any>> =
      await ds.query(
        `SELECT l.* FROM consultation_sale_lines l
           JOIN consultation_sales s ON s.id = l."saleId"
          WHERE s."appointmentId" = $1 ORDER BY l.created_at, l.id`,
        [appointmentId],
      );
    const rank = (r: Record<string, any>) =>
      r.appointmentServiceId ? order.indexOf(r.appointmentServiceId) : -1;
    return [...rows].sort((a, b) => rank(a) - rank(b));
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

  const it_ = (name: string, fn: () => Promise<void>, timeout = 30_000) =>
    it(
      name,
      async () => {
        if (!available) return;
        await fn();
      },
      timeout,
    );

  it_('two lines (300 + 200 listed, sold for 400): 240 / 160, original amounts kept, Σ = the sale', async () => {
    const v = await completedVisit(400, [
      { price: 300, original: 360 },
      { price: 200, original: null },
    ]);
    expect(
      await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null),
    ).toBe(true);
    const lines = await linesOf(v.id, v.apptServiceIds);
    expect(lines).toHaveLength(2);
    expect(lines.map((l: { amount: string }) => Number(l.amount))).toEqual([
      240, 160,
    ]);
    expect(
      lines.map((l: { original_amount: string }) => Number(l.original_amount)),
    ).toEqual([360, 200]); // COALESCE(original_price, price)
    const [sale] = await ds.query(
      `SELECT amount, original_amount, currency FROM consultation_sales WHERE "appointmentId" = $1`,
      [v.id],
    );
    expect(lines.reduce((a: number, l: { amount: string }) => a + Number(l.amount), 0)).toBe(
      Number(sale.amount),
    );
    expect(
      lines.reduce(
        (a: number, l: { original_amount: string }) => a + Number(l.original_amount),
        0,
      ),
    ).toBe(Number(sale.original_amount));
    expect(lines.every((l: { currency: string }) => l.currency === sale.currency)).toBe(true);
    expect(lines.map((l: { appointmentServiceId: string }) => l.appointmentServiceId)).toEqual(
      v.apptServiceIds,
    );
  });

  it_('equal lines: the remainder cent goes to the first line', async () => {
    const v = await completedVisit(1.0, [
      { price: 1 },
      { price: 1 },
      { price: 1 },
    ]);
    await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null);
    const lines = await linesOf(v.id);
    // Lines of one visit share a created_at, so read them back in the SERVICE-LINE order.
    const byService = new Map(
      lines.map((l: { appointmentServiceId: string; amount: string }) => [
        l.appointmentServiceId,
        l.amount,
      ]),
    );
    expect(v.apptServiceIds.map((id) => byService.get(id))).toEqual([
      '0.34',
      '0.33',
      '0.33',
    ]);
  });

  it_('replaying the completion creates no duplicate sale and no duplicate line (x3)', async () => {
    const v = await completedVisit(150, [{ price: 100 }, { price: 50 }]);
    expect(await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null)).toBe(true);
    for (let i = 0; i < 3; i++) {
      expect(await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null)).toBe(false);
    }
    expect(await linesOf(v.id)).toHaveLength(2);
    const [{ c }] = await ds.query(
      `SELECT count(*)::int AS c FROM consultation_sales WHERE "appointmentId" = $1`,
      [v.id],
    );
    expect(c).toBe(1);
  });

  it_('a visit with no service line gets ONE unattributed line holding the whole amount', async () => {
    const v = await completedVisit(75, []);
    await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null);
    const lines = await linesOf(v.id);
    expect(lines).toHaveLength(1);
    expect(lines[0].serviceId).toBeNull();
    expect(lines[0].appointmentServiceId).toBeNull();
    expect(Number(lines[0].amount)).toBe(75);
  });

  it_('a visit with no value is not a sale and has no lines', async () => {
    const v = await completedVisit(0, [{ price: 0 }]);
    expect(await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null)).toBe(false);
    expect(await linesOf(v.id)).toHaveLength(0);
  });

  it_('query budget: completing a visit costs exactly ONE statement more than before (sale + lines = 2)', async () => {
    const v = await completedVisit(500, [
      { price: 100 },
      { price: 100 },
      { price: 100 },
      { price: 100 },
      { price: 100 },
    ]);
    const { result, statements } = await countQueries(ds, () =>
      recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null),
    );
    expect(result).toBe(true);
    // 1 INSERT … RETURNING (sale + the service lines it needs) + 1 multi-row INSERT of the lines
    // — never one statement per line.
    expect(statements.length).toBe(2);
    expect(await linesOf(v.id)).toHaveLength(5);
    // …and a replay is a single statement (nothing to write).
    const replay = await countQueries(ds, () =>
      recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null),
    );
    expect(replay.statements.length).toBe(1);
  });

  it_('the lines are immutable once written (UPDATE and a direct DELETE are refused)', async () => {
    const v = await completedVisit(60, [{ price: 60 }]);
    await recordSaleForCompletedVisit(ds, ORACLE.tenantA, v.id, null);
    const [line] = await linesOf(v.id);
    // The pooled connections of earlier suites can be left in `replica` (triggers off); use a
    // fresh runner pinned to the default role.
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.query(`SET session_replication_role = DEFAULT`);
      await expect(
        qr.query(`UPDATE consultation_sale_lines SET amount = 1 WHERE id = $1`, [line.id]),
      ).rejects.toThrow(/immutable/);
      await expect(
        qr.query(`DELETE FROM consultation_sale_lines WHERE id = $1`, [line.id]),
      ).rejects.toThrow(/immutable/);
    } finally {
      await qr.release();
    }
  });
});
