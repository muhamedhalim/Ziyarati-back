/**
 * Spec 018, FR-016 (task T078) against REAL Postgres: the payout-fee system expense hook and
 * its catch-up script. Needs a migrated Postgres via `SeedDataSource` (`DATABASE_URL`) —
 * never the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { recordPayoutMovements } from '../treasury/treasury-hooks';
import { recordPayoutFeeExpense } from './expense-system';
import { backfillPayoutFeeExpenses } from '../../../scripts/backfill-payout-fee-expenses';

describe('payout-fee system expenses — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  const settlement = randomUUID();

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
      available = true;
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const suffix = randomUUID().slice(0, 8);
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1,$2,$3,$4,true, now() at time zone 'utc') RETURNING id`,
      [`pfe ${suffix}`, `pfe-${suffix}`, `pfe-${suffix}@example.test`, TenantApprovalStatus.APPROVED],
    );
    tenantId = t.id;
  }, 60_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      await qr.query(`SET LOCAL session_replication_role = replica`);
      for (const sql of [
        `DELETE FROM expense_payments WHERE "tenantId"=$1`,
        `DELETE FROM expense_allocations WHERE "tenantId"=$1`,
        `DELETE FROM expenses WHERE "tenantId"=$1`,
        `DELETE FROM expense_categories WHERE "tenantId"=$1`,
        `DELETE FROM finance_state_transitions WHERE "tenantId"=$1`,
        `DELETE FROM treasury_movements WHERE "tenantId"=$1`,
        `DELETE FROM tenant_finance_settings WHERE "tenantId"=$1`,
        `DELETE FROM treasury_accounts WHERE "tenantId"=$1`,
        `DELETE FROM tenants WHERE id=$1`,
      ]) {
        await qr.query(sql, [tenantId]);
      }
      await qr.commitTransaction();
    } catch {
      if (qr.isTransactionActive) await qr.rollbackTransaction();
    } finally {
      await qr.release();
      await ds.destroy();
    }
  }, 60_000);

  guard('no fee movement (treasury did not record the payout): no expense', async () => {
    const r = await ds.transaction((m) =>
      recordPayoutFeeExpense(m, { tenantId, settlementId: randomUUID(), paymentIds: [] }),
    );
    expect(r).toBeNull();
  });

  guard('the catch-up script finds a fee movement with no expense, creates it once on --apply, and is idempotent', async () => {
    await ds.query(
      `INSERT INTO settlements ("tenantId", gross_amount, fee_amount, net_amount, currency, status, paid_at, source, provider, provider_payout_id)
       VALUES ($1, 500, 15, 485, 'SAR', 'PAID', now(), 'PROVIDER', 'tap', $2)`,
      [tenantId, `payout-${settlement}`],
    );
    const [{ id }] = await ds.query(`SELECT id FROM settlements WHERE "tenantId" = $1`, [tenantId]);
    // The mirror wrote the movements before the expenses slice existed: movements only.
    await ds.transaction((m) =>
      recordPayoutMovements(m, {
        tenantId,
        settlementId: id,
        currency: 'SAR',
        grossCents: 50_000,
        netCents: 48_500,
        paidAt: new Date(),
      }),
    );
    const dry = await backfillPayoutFeeExpenses(ds, { apply: false, tenant: tenantId });
    expect(dry).toEqual({ missing: 1, created: 0 });
    const [{ n: none }] = await ds.query(`SELECT count(*)::int AS n FROM expenses WHERE "tenantId" = $1`, [tenantId]);
    expect(none).toBe(0);

    const applied = await backfillPayoutFeeExpenses(ds, { apply: true, tenant: tenantId });
    expect(applied).toEqual({ missing: 1, created: 1 });
    const again = await backfillPayoutFeeExpenses(ds, { apply: true, tenant: tenantId });
    expect(again).toEqual({ missing: 0, created: 0 });

    const [e] = await ds.query(
      `SELECT e.amount, e.payment_status, e.source, c.key FROM expenses e JOIN expense_categories c ON c.id = e."categoryId" WHERE e."tenantId" = $1`,
      [tenantId],
    );
    expect(Number(e.amount)).toBe(15);
    expect(e.payment_status).toBe('PAID');
    expect(e.source).toBe('SYSTEM');
    expect(e.key).toBe('payment_processing_fees');
    // no second treasury row for the fee
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM treasury_movements WHERE "tenantId" = $1 AND "source_key" = $2`,
      [tenantId, `settlement:${id}:fee`],
    );
    expect(n).toBe(1);
  });
});
