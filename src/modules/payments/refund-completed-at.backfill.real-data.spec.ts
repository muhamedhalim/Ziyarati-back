/**
 * Spec 018, T023 — `scripts/backfill-refund-completed-at.ts` against REAL Postgres:
 * ledger evidence first (matched one-to-one), `created_at` fallback second, dry
 * run by default, idempotent, tenant-scoped, batched.
 *
 * Needs a migrated Postgres via `SeedDataSource` (`DATABASE_URL`).
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { countQueries } from '../../../test/helpers/query-budget';
import {
  backfillRefundCompletedAt,
  matchRefundsToLedger,
} from '../../../scripts/backfill-refund-completed-at';

describe('matchRefundsToLedger (pure)', () => {
  const at = (iso: string) => new Date(iso);
  const refund = (id: string, amount: number, created: string) => ({
    id,
    paymentId: 'p',
    amount: String(amount),
    created_at: at(created),
  });
  const tx = (id: string, amount: number, created: string) => ({
    id,
    paymentId: 'p',
    amount: String(amount),
    created_at: at(created),
  });

  it('takes the earliest ledger row of the same amount after the refund was created', () => {
    const m = matchRefundsToLedger(
      [refund('r1', 50, '2026-11-05T10:00:00Z')],
      [tx('t0', 50, '2026-11-05T09:00:00Z'), tx('t1', 50, '2026-11-05T10:05:00Z')],
    );
    expect(m.get('r1')).toEqual(at('2026-11-05T10:05:00Z')); // t0 predates the refund
  });

  it('two equal refunds on one payment never claim the same ledger row (one-to-one, creation order)', () => {
    const m = matchRefundsToLedger(
      [refund('r2', 20, '2026-11-05T10:01:00Z'), refund('r1', 20, '2026-11-05T10:00:00Z')],
      [tx('t1', 20, '2026-11-05T10:02:00Z'), tx('t2', 20, '2026-11-06T09:00:00Z')],
    );
    expect(m.get('r1')).toEqual(at('2026-11-05T10:02:00Z'));
    expect(m.get('r2')).toEqual(at('2026-11-06T09:00:00Z'));
  });

  it('no matching ledger row → null (the caller falls back to created_at)', () => {
    const m = matchRefundsToLedger(
      [refund('r1', 50, '2026-11-05T10:00:00Z')],
      [tx('t1', 99, '2026-11-05T10:05:00Z')],
    );
    expect(m.get('r1')).toBeNull();
  });
});

describe('backfill-refund-completed-at — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  const tenants: string[] = [];

  const mkTenant = async () => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO tenants (id, name, slug, contact_email) VALUES ($1,$2,$3,$4)`,
      [id, `rb ${id.slice(0, 6)}`, `rb-${id.slice(0, 8)}`, `rb-${id.slice(0, 8)}@example.test`],
    );
    tenants.push(id);
    return id;
  };
  const mkPayment = async (tenantId: string, amount = 100) => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO payments (id, "tenantId", amount, status, purpose, currency, gateway, paid_at)
       VALUES ($1,$2,$3,'PARTIALLY_REFUNDED','MANUAL','SAR','counter', now())`,
      [id, tenantId, amount],
    );
    return id;
  };
  const mkRefund = async (
    tenantId: string,
    paymentId: string,
    amount: number,
    created: string,
    status = 'SUCCEEDED',
  ) => {
    const id = randomUUID();
    await ds.query(
      `INSERT INTO refunds (id, "tenantId", "paymentId", amount, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6::timestamptz)`,
      [id, tenantId, paymentId, amount, status, created],
    );
    return id;
  };
  const mkLedger = async (
    tenantId: string,
    paymentId: string,
    amount: number,
    created: string,
    status = 'succeeded',
  ) =>
    ds.query(
      `INSERT INTO transactions ("tenantId","paymentId", type, amount, status, created_at)
       VALUES ($1,$2,'refund',$3,$4,$5::timestamptz)`,
      [tenantId, paymentId, amount, status, created],
    );
  const completedAt = async (id: string) =>
    (await ds.query(`SELECT completed_at FROM refunds WHERE id = $1`, [id]))[0]
      .completed_at as Date | null;

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    const [col] = await ds.query(
      `SELECT count(*)::int AS c FROM information_schema.columns
        WHERE table_name = 'refunds' AND column_name = 'completed_at'`,
    );
    if (!col.c) {
      infraUnavailable('Postgres migrated to RefundCompletedAtInvoiceBalance');
      return;
    }
    available = true;
  }, 60_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (available) {
        const qr = ds.createQueryRunner();
        await qr.connect();
        try {
          await qr.query(`SET session_replication_role = replica`);
          for (const t of ['transactions', 'refunds', 'payments']) {
            await qr.query(`DELETE FROM ${t} WHERE "tenantId" = ANY($1::uuid[])`, [tenants]);
          }
          await qr.query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [tenants]);
          await qr.query(`SET session_replication_role = DEFAULT`);
        } finally {
          await qr.release();
        }
      }
      await ds.destroy();
    }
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

  it_('dated from the ledger when present, from created_at otherwise; FAILED refunds are not touched', async () => {
    const t = await mkTenant();
    const p = await mkPayment(t);
    const withLedger = await mkRefund(t, p, 50, '2026-11-05T10:00:00Z');
    await mkLedger(t, p, 50, '2026-11-05T10:05:00Z');
    const noLedger = await mkRefund(t, p, 10, '2026-11-06T08:00:00Z');
    const failed = await mkRefund(t, p, 5, '2026-11-07T08:00:00Z', 'FAILED');

    const r = await backfillRefundCompletedAt(ds, { apply: true, tenant: t });
    expect(r).toMatchObject({ candidates: 2, fromLedger: 1, fallback: 1, updated: 2 });
    expect(await completedAt(withLedger)).toEqual(new Date('2026-11-05T10:05:00Z'));
    expect(await completedAt(noLedger)).toEqual(new Date('2026-11-06T08:00:00Z'));
    expect(await completedAt(failed)).toBeNull();
  });

  it_('two equal-amount refunds on one payment match two different ledger rows', async () => {
    const t = await mkTenant();
    const p = await mkPayment(t);
    const a = await mkRefund(t, p, 20, '2026-11-05T10:00:00Z');
    const b = await mkRefund(t, p, 20, '2026-11-05T10:01:00Z');
    await mkLedger(t, p, 20, '2026-11-05T10:02:00Z');
    await mkLedger(t, p, 20, '2026-11-06T09:00:00Z');
    await backfillRefundCompletedAt(ds, { apply: true, tenant: t });
    expect(await completedAt(a)).toEqual(new Date('2026-11-05T10:02:00Z'));
    expect(await completedAt(b)).toEqual(new Date('2026-11-06T09:00:00Z'));
  });

  it_('a failed ledger row is not evidence', async () => {
    const t = await mkTenant();
    const p = await mkPayment(t);
    const a = await mkRefund(t, p, 20, '2026-11-05T10:00:00Z');
    await mkLedger(t, p, 20, '2026-11-05T10:02:00Z', 'failed');
    const r = await backfillRefundCompletedAt(ds, { apply: true, tenant: t });
    expect(r.fallback).toBe(1);
    expect(await completedAt(a)).toEqual(new Date('2026-11-05T10:00:00Z'));
  });

  it_('dry run (the default) reports and writes nothing', async () => {
    const t = await mkTenant();
    const p = await mkPayment(t);
    const a = await mkRefund(t, p, 20, '2026-11-05T10:00:00Z');
    const r = await backfillRefundCompletedAt(ds, { apply: false, tenant: t });
    expect(r).toMatchObject({ candidates: 1, updated: 0 });
    expect(await completedAt(a)).toBeNull();
  });

  it_('a second --apply changes 0 rows and never overwrites an existing completion time', async () => {
    const t = await mkTenant();
    const p = await mkPayment(t);
    const a = await mkRefund(t, p, 20, '2026-11-05T10:00:00Z');
    const stamped = await mkRefund(t, p, 30, '2026-11-05T11:00:00Z');
    await ds.query(`UPDATE refunds SET completed_at = '2030-01-01T00:00:00Z' WHERE id = $1`, [stamped]);
    expect((await backfillRefundCompletedAt(ds, { apply: true, tenant: t })).updated).toBe(1);
    const second = await backfillRefundCompletedAt(ds, { apply: true, tenant: t });
    expect(second).toMatchObject({ candidates: 0, updated: 0 });
    expect(await completedAt(stamped)).toEqual(new Date('2030-01-01T00:00:00Z'));
    expect(await completedAt(a)).toEqual(new Date('2026-11-05T10:00:00Z'));
  });

  it_('--tenant touches that clinic only', async () => {
    const t1 = await mkTenant();
    const t2 = await mkTenant();
    const r1 = await mkRefund(t1, await mkPayment(t1), 20, '2026-11-05T10:00:00Z');
    const r2 = await mkRefund(t2, await mkPayment(t2), 20, '2026-11-05T10:00:00Z');
    await backfillRefundCompletedAt(ds, { apply: true, tenant: t1 });
    expect(await completedAt(r1)).not.toBeNull();
    expect(await completedAt(r2)).toBeNull();
  });

  it_('is batched: 1,200 refunds are updated in a handful of statements, each ≤ 1,000 rows', async () => {
    const t = await mkTenant();
    await ds.query(
      `INSERT INTO payments (id, "tenantId", amount, status, purpose, currency, gateway, paid_at)
       SELECT uuid_generate_v4(), $1, 100, 'PARTIALLY_REFUNDED', 'MANUAL', 'SAR', 'counter', now()
         FROM generate_series(1, 1200)`,
      [t],
    );
    await ds.query(
      `INSERT INTO refunds ("tenantId", "paymentId", amount, status, created_at)
       SELECT $1, p.id, 10, 'SUCCEEDED', '2026-11-05T10:00:00Z' FROM payments p WHERE p."tenantId" = $1`,
      [t],
    );
    const { result, statements } = await countQueries(ds, () =>
      backfillRefundCompletedAt(ds, { apply: true, tenant: t }),
    );
    expect(result).toMatchObject({ candidates: 1200, updated: 1200 });
    const updates = statements.filter((s) => /^\s*UPDATE refunds/i.test(s));
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(updates.length).toBeLessThanOrEqual(4);
    // not one statement per refund
    expect(statements.length).toBeLessThan(40);
  });
});
