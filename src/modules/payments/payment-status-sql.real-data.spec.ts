/**
 * CQ-02 (clean-code audit 2026-11-07): the shared "collected / captured /
 * net collected" definitions, checked against REAL Postgres rather than
 * against themselves.
 *
 * It proves the three claims the refactor leans on:
 *  1. the SQL status lists select exactly the rows the typed lists select;
 *  2. the two spellings of "net" in the codebase
 *     (`GREATEST(amount - refunded_amount, 0)` and
 *      `amount - COALESCE(refunded_amount, 0)`) agree on every payment status,
 *     because the DB refuses `refunded_amount > amount`;
 *  3. analytics-style and dashboard-style revenue sums over the same fixture
 *     return the same figure.
 *
 * Creates one throwaway tenant and deletes everything it made in `afterAll`.
 * Like the other `*.real-data.spec.ts` files it needs a migrated Postgres
 * reachable through `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { PaymentStatus, TenantApprovalStatus } from '../../entities/enums';
import {
  CAPTURED_PAYMENT_STATUSES,
  CAPTURED_PAYMENT_STATUSES_SQL,
  COLLECTED_PAYMENT_STATUSES,
  COLLECTED_PAYMENT_STATUSES_SQL,
  NET_COLLECTED_SQL,
} from './payment-status-sql';

interface Fixture {
  status: PaymentStatus;
  amount: number;
  refunded: number;
}

// One of every status, plus a second PAID with a different amount.
const FIXTURES: Fixture[] = [
  { status: PaymentStatus.PENDING, amount: 80, refunded: 0 },
  { status: PaymentStatus.FAILED, amount: 80, refunded: 0 },
  { status: PaymentStatus.PAID, amount: 100, refunded: 0 },
  { status: PaymentStatus.PAID, amount: 50, refunded: 0 },
  { status: PaymentStatus.PARTIALLY_REFUNDED, amount: 100, refunded: 30 },
  { status: PaymentStatus.REFUNDED, amount: 100, refunded: 100 },
];

describe('payment-status-sql — real Postgres', () => {
  let ds: DataSource;
  let tenantId = '';
  const ids: string[] = [];

  const sum = async (sql: string): Promise<number> => {
    const [row] = await ds.query(sql, [tenantId]);
    return Number(row.v);
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const suffix = randomUUID().slice(0, 8);
    const slug = `pay-status-sql-${suffix}`;
    // Raw SQL: these are all `tenants` requires, and it survives column drift.
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1, $2, $3, $4, true, now() at time zone 'utc') RETURNING id`,
      [`Pay status ${suffix}`, slug, `${slug}@example.test`, TenantApprovalStatus.APPROVED],
    );
    tenantId = t.id;
    for (const f of FIXTURES) {
      const [p] = await ds.query(
        `INSERT INTO payments ("tenantId", amount, refunded_amount, platform_fee, status, purpose, currency, paid_at, created_at)
         VALUES ($1, $2, $3, 0, $4, 'BOOKING', 'SAR', now() at time zone 'utc', now() at time zone 'utc') RETURNING id`,
        [tenantId, f.amount, f.refunded, f.status],
      );
      ids.push(p.id);
    }
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    if (tenantId) {
      await ds.query(`DELETE FROM refunds WHERE "tenantId" = $1`, [tenantId]);
      await ds.query(`DELETE FROM payments WHERE "tenantId" = $1`, [tenantId]);
      await ds.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
    }
    await ds.destroy();
  });

  it('the SQL lists render exactly the enum values, in order', () => {
    expect(COLLECTED_PAYMENT_STATUSES_SQL).toBe("'PAID', 'PARTIALLY_REFUNDED'");
    expect(CAPTURED_PAYMENT_STATUSES_SQL).toBe(
      "'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'",
    );
  });

  it.each([
    ['COLLECTED', COLLECTED_PAYMENT_STATUSES, COLLECTED_PAYMENT_STATUSES_SQL],
    ['CAPTURED', CAPTURED_PAYMENT_STATUSES, CAPTURED_PAYMENT_STATUSES_SQL],
  ])(
    '%s: `status IN (<sql list>)` selects exactly the rows the typed list selects',
    async (_name, typed, sqlList) => {
      const rows: { status: string }[] = await ds.query(
        `SELECT status FROM payments WHERE "tenantId" = $1 AND status IN (${sqlList}) ORDER BY id`,
        [tenantId],
      );
      const expected = FIXTURES.filter((f) => typed.includes(f.status));
      expect(rows.map((r) => r.status).sort()).toEqual(
        expected.map((f) => f.status).sort(),
      );
      expect(rows.length).toBeGreaterThan(0);
    },
  );

  it('collected excludes the fully REFUNDED payment; captured includes it', async () => {
    const collected = await sum(
      `SELECT count(*) AS v FROM payments WHERE "tenantId" = $1 AND status IN (${COLLECTED_PAYMENT_STATUSES_SQL})`,
    );
    const captured = await sum(
      `SELECT count(*) AS v FROM payments WHERE "tenantId" = $1 AND status IN (${CAPTURED_PAYMENT_STATUSES_SQL})`,
    );
    expect(collected).toBe(3);
    expect(captured).toBe(4);
  });

  it('the two spellings of "net" agree on every payment row', async () => {
    const rows: { a: string; b: string; status: string }[] = await ds.query(
      `SELECT p.status,
              ${NET_COLLECTED_SQL} AS a,
              p.amount - COALESCE(p.refunded_amount, 0) AS b
         FROM payments p WHERE p."tenantId" = $1`,
      [tenantId],
    );
    expect(rows).toHaveLength(FIXTURES.length);
    for (const r of rows) expect({ status: r.status, v: Number(r.a) }).toEqual({
      status: r.status,
      v: Number(r.b),
    });
  });

  it('the database refuses refunded_amount > amount (why the clamp is redundant)', async () => {
    await expect(
      ds.query(`UPDATE payments SET refunded_amount = amount + 1 WHERE id = $1`, [ids[2]]),
    ).rejects.toThrow(/CHK_payments_refunded_within_amount/);
  });

  it('analytics-style and dashboard-style net revenue return the same figure', async () => {
    // analytics: SUM(NET_COLLECTED_SQL) over the collected statuses
    const analytics = await sum(
      `SELECT COALESCE(SUM(${NET_COLLECTED_SQL}), 0) AS v FROM payments p
        WHERE p."tenantId" = $1 AND p.status IN (${COLLECTED_PAYMENT_STATUSES_SQL})`,
    );
    // dashboard: SUM(amount - COALESCE(refunded_amount, 0)) over the CAPTURED statuses
    const dashboard = await sum(
      `SELECT COALESCE(SUM(amount - COALESCE(refunded_amount, 0)), 0) AS v FROM payments
        WHERE "tenantId" = $1 AND status IN (${CAPTURED_PAYMENT_STATUSES_SQL})`,
    );
    // 100 + 50 (PAID) + 70 (partial) = 220; the fully refunded one adds 0 either way.
    expect(analytics).toBe(220);
    expect(dashboard).toBe(220);
  });
});
