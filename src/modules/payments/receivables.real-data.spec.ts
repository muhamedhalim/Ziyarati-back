/**
 * Spec 018, US5 / R4 / Q2 / OD-2 — what patients still owe, against REAL Postgres
 * (tasks T038, T039, T040, T041; quickstart S2).
 *
 * One throwaway tenant, two branches (Asia/Riyadh), invoices built to cover every
 * rule: a RETURN refund that reopens a balance (S2.1), a CREDIT refund that
 * does not (S2.2), unpaid invoices in each aging bucket, an insured visit, a void
 * invoice, another currency, and a completed visit with no invoice. Money rows are
 * written like production writes them: payments + refunds, then the ONE writer
 * (`syncInvoiceBalance`) stores the balance. Needs a migrated Postgres via
 * `SeedDataSource` (`DATABASE_URL`) — never the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { syncInvoiceBalance } from './invoice-collection';
import {
  listInvoiceRows,
  listUninvoicedVisits,
  loadCustomerFinancials,
  receivableBuckets,
  receivablesAsOf,
} from './invoice-queries';
import { rederiveInvoiceBalances } from '../../../scripts/rederive-invoice-balances';
import type { QueryInvoicesDto } from './dto/query-invoices.dto';

const TZ = 'Asia/Riyadh';
const DAY = 86_400_000;
const ago = (days: number): Date => new Date(Date.now() - days * DAY);

describe('receivables — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  let otherTenantId = '';
  let b1 = '';
  let b2 = '';
  let customerId = '';
  const inv: Record<string, string> = {};
  let apptUninvoiced = '';

  const mkTenant = async (label: string) => {
    const suffix = randomUUID().slice(0, 8);
    const [t] = await ds.query(
      `INSERT INTO tenants (name, slug, contact_email, approval_status, is_active, created_at)
       VALUES ($1,$2,$3,$4,true, now() at time zone 'utc') RETURNING id`,
      [
        `${label} ${suffix}`,
        `${label}-${suffix}`,
        `${label}-${suffix}@example.test`,
        TenantApprovalStatus.APPROVED,
      ],
    );
    return t.id as string;
  };
  const mkBranch = async (tid: string, name: string) =>
    (
      await ds.query(
        `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,$2,$3,true) RETURNING id`,
        [tid, name, TZ],
      )
    )[0].id as string;
  const mkStaff = async (tid: string) => {
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,'Dr Recv',true,$2) RETURNING id`,
      [`dr-${randomUUID()}@example.test`, tid],
    );
    const [s] = await ds.query(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug) VALUES ($1,$2,$3) RETURNING id`,
      [tid, u.id, `dr-${randomUUID().slice(0, 10)}`],
    );
    return s.id as string;
  };
  let staffId = '';
  let apptSeq = 0; // the no-overlap constraint is per practitioner: every visit gets its own hour
  const mkAppt = async (o: {
    branchId: string;
    status: string;
    paymentStatus: string;
    total: number;
  }) =>
    (
      await ds.query(
        `INSERT INTO appointments ("tenantId","branchId","customerId","staffId", start_at, end_at,
                                   status, payment_status, total_amount, currency, completed_at)
         VALUES ($1,$2,$3,$4, now() - interval '3 day' + ($8::int * interval '1 hour'),
                 now() - interval '3 day' + ($8::int * interval '1 hour') + interval '30 minutes',
                 $5,$6,$7,'SAR', now() - interval '3 day') RETURNING id`,
        [
          tenantId,
          o.branchId,
          customerId,
          staffId,
          o.status,
          o.paymentStatus,
          o.total,
          apptSeq++,
        ],
      )
    )[0].id as string;

  const mkInvoice = async (o: {
    key: string;
    branchId: string | null;
    total: number;
    issuedDaysAgo: number;
    currency?: string;
    status?: string;
    appointmentId?: string;
    source?: string;
  }) => {
    const [row] = await ds.query(
      `INSERT INTO invoices ("tenantId","branchId","customerId","appointmentId", invoice_number, currency,
                             total_amount, subtotal_amount, status, source, issued_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$7::numeric,$8,$9,$10::timestamptz,$10::timestamptz) RETURNING id`,
      [
        tenantId,
        o.branchId,
        customerId,
        o.appointmentId ?? null,
        `RCV-${o.key}-${randomUUID().slice(0, 6)}`,
        o.currency ?? 'SAR',
        o.total,
        o.status ?? 'OPEN',
        o.source ?? 'MANUAL',
        ago(o.issuedDaysAgo),
      ],
    );
    inv[o.key] = row.id as string;
    return row.id as string;
  };
  const mkPayment = async (
    invoiceId: string,
    o: {
      branchId: string | null;
      amount: number;
      paidDaysAgo: number;
      refunded?: number;
      currency?: string;
    },
  ) =>
    (
      await ds.query(
        `INSERT INTO payments ("tenantId","branchId","invoiceId", amount, refunded_amount, platform_fee, status,
                               purpose, currency, paid_at, created_at)
         VALUES ($1,$2,$3,$4,$5,0,$6,'BOOKING',$7,$8,$8) RETURNING id`,
        [
          tenantId,
          o.branchId,
          invoiceId,
          o.amount,
          o.refunded ?? 0,
          (o.refunded ?? 0) >= o.amount
            ? 'REFUNDED'
            : (o.refunded ?? 0) > 0
              ? 'PARTIALLY_REFUNDED'
              : 'PAID',
          o.currency ?? 'SAR',
          ago(o.paidDaysAgo),
        ],
      )
    )[0].id as string;
  const mkRefund = async (
    paymentId: string,
    o: {
      amount: number;
      effect: 'CREDIT' | 'RETURN' | null;
      completedDaysAgo: number;
    },
  ) =>
    ds.query(
      `INSERT INTO refunds ("tenantId","paymentId", amount, status, completed_at, invoice_effect, created_at)
       VALUES ($1,$2,$3,'SUCCEEDED',$4,$5,$4)`,
      [tenantId, paymentId, o.amount, ago(o.completedDaysAgo), o.effect],
    );
  const sync = (id: string) =>
    ds.transaction((m) => syncInvoiceBalance(m, tenantId, id));
  const stored = async (id: string) =>
    (
      await ds.query(
        `SELECT payment_status, status, paid_amount::float AS paid, balance_due::float AS due FROM invoices WHERE id=$1`,
        [id],
      )
    )[0] as {
      payment_status: string;
      status: string;
      paid: number;
      due: number;
    };

  const scopeAll = { branchIds: null as string[] | null };
  const args = (over: Partial<Parameters<typeof receivablesAsOf>[1]> = {}) => ({
    tenantId,
    currency: 'SAR',
    timezone: TZ,
    branchIds: null as string[] | null,
    ...over,
  });

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    available = true;
    tenantId = await mkTenant('recv');
    otherTenantId = await mkTenant('recv-other');
    b1 = await mkBranch(tenantId, 'B1');
    b2 = await mkBranch(tenantId, 'B2');
    staffId = await mkStaff(tenantId);
    customerId = (
      await ds.query(
        `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1,'Recv patient','+966500000002') RETURNING id`,
        [tenantId],
      )
    )[0].id as string;

    // A — S2.1: 300, paid 200 ten days ago, 50 RETURNED two days ago → 150 owed (100 before the refund).
    await mkInvoice({ key: 'A', branchId: b1, total: 300, issuedDaysAgo: 10 });
    const pa = await mkPayment(inv.A, {
      branchId: b1,
      amount: 200,
      paidDaysAgo: 10,
      refunded: 50,
    });
    await mkRefund(pa, { amount: 50, effect: 'RETURN', completedDaysAgo: 2 });
    // B — S2.2: fully paid 300, a 50 CREDIT → nothing reopens.
    await mkInvoice({ key: 'B', branchId: b1, total: 300, issuedDaysAgo: 8 });
    const pb = await mkPayment(inv.B, {
      branchId: b1,
      amount: 300,
      paidDaysAgo: 8,
      refunded: 50,
    });
    await mkRefund(pb, { amount: 50, effect: 'CREDIT', completedDaysAgo: 1 });
    // C — unpaid, 45 days old, branch B2 → "31-60".
    await mkInvoice({ key: 'C', branchId: b2, total: 100, issuedDaysAgo: 45 });
    // D — unpaid, 120 days old, branch B1 → "90+".
    await mkInvoice({ key: 'D', branchId: b1, total: 80, issuedDaysAgo: 120 });
    // E — an insured visit: covered, never a receivable.
    const apptE = await mkAppt({
      branchId: b1,
      status: 'COMPLETED',
      paymentStatus: 'INSURANCE',
      total: 500,
    });
    await mkInvoice({
      key: 'E',
      branchId: b1,
      total: 500,
      issuedDaysAgo: 5,
      appointmentId: apptE,
      source: 'VISIT',
    });
    // F — void.
    await mkInvoice({
      key: 'F',
      branchId: b1,
      total: 70,
      issuedDaysAgo: 20,
      status: 'VOID',
    });
    await ds.query(`UPDATE invoices SET voided_at = $2 WHERE id = $1`, [
      inv.F,
      ago(15),
    ]);
    // G — another currency.
    await mkInvoice({
      key: 'G',
      branchId: b1,
      total: 40,
      issuedDaysAgo: 3,
      currency: 'USD',
    });
    // H — a completed visit nobody invoiced (B1).
    apptUninvoiced = await mkAppt({
      branchId: b1,
      status: 'COMPLETED',
      paymentStatus: 'UNPAID',
      total: 90,
    });

    for (const key of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) await sync(inv[key]);
  }, 90_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const qr = ds.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      await qr.query(`SET LOCAL session_replication_role = replica`);
      for (const tid of [tenantId, otherTenantId]) {
        if (!tid) continue;
        for (const sql of [
          `DELETE FROM transactions WHERE "tenantId"=$1`,
          `DELETE FROM refunds WHERE "tenantId"=$1`,
          `DELETE FROM payments WHERE "tenantId"=$1`,
          `DELETE FROM invoice_items WHERE "tenantId"=$1`,
          `DELETE FROM invoices WHERE "tenantId"=$1`,
          `DELETE FROM appointment_history WHERE "tenantId"=$1`,
          `DELETE FROM appointments WHERE "tenantId"=$1`,
          `DELETE FROM staff_profiles WHERE "tenantId"=$1`,
          `DELETE FROM users WHERE "tenantId"=$1`,
          `DELETE FROM customers WHERE "tenantId"=$1`,
          `DELETE FROM branches WHERE "tenantId"=$1`,
          `DELETE FROM tenants WHERE id=$1`,
        ]) {
          await qr.query(sql, [tid]);
        }
      }
      await qr.commitTransaction();
    } catch {
      if (qr.isTransactionActive) await qr.rollbackTransaction();
    } finally {
      await qr.release();
    }
    await ds.destroy();
  });

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  // ── T038: the stored balance (Q2 / OD-2) ──────────────────────────────────
  describe('the stored balance', () => {
    guard(
      'S2.1 — 300, paid 200, 50 returned: 150 owed, partly paid, 150 held',
      async () => {
        expect(await stored(inv.A)).toEqual({
          payment_status: 'PARTIALLY_PAID',
          status: 'OPEN',
          paid: 150,
          due: 150,
        });
      },
    );

    guard(
      'S2.2 / OD-2 — a credit on a fully paid invoice reopens nothing',
      async () => {
        expect(await stored(inv.B)).toMatchObject({
          payment_status: 'PARTIALLY_REFUNDED',
          due: 0,
          paid: 250,
        });
      },
    );

    guard(
      'an unpaid invoice owes its total; an insured, a void and a settled one owe nothing',
      async () => {
        expect((await stored(inv.C)).due).toBe(100);
        expect((await stored(inv.D)).due).toBe(80);
        expect((await stored(inv.E)).due).toBe(0);
        expect((await stored(inv.F)).due).toBe(0);
      },
    );

    guard('syncing again changes nothing (idempotent)', async () => {
      const before = await stored(inv.A);
      await sync(inv.A);
      expect(await stored(inv.A)).toEqual(before);
    });
  });

  // ── T041: receivables, aging, as-of ───────────────────────────────────────
  describe('receivablesAsOf', () => {
    guard(
      'now: total = Σ stored balances, aged by issue date; insured / void / other currency are apart',
      async () => {
        const r = await receivablesAsOf(ds, args());
        expect(r.total).toBe(330); // A 150 + C 100 + D 80
        expect(r.count).toBe(3);
        expect(r.buckets).toEqual([
          { bucket: '0-30', amount: 150, count: 1 },
          { bucket: '31-60', amount: 100, count: 1 },
          { bucket: '61-90', amount: 0, count: 0 },
          { bucket: '90+', amount: 80, count: 1 },
        ]);
        expect(r.buckets.reduce((a, b) => a + b.amount, 0)).toBe(r.total);
        expect(r.insuranceCovered).toEqual({ amount: 500, count: 1 });
        expect(r.uninvoicedCompleted).toEqual({ amount: 90, count: 1 });
        expect(r.otherCurrency).toEqual({ count: 1, amount: 40 });
      },
    );

    guard(
      'parity: the as-of recomputation from dated events equals the stored balances today',
      async () => {
        const now = await receivablesAsOf(ds, args());
        const asOf = await receivablesAsOf(
          ds,
          args({ asOf: new Date(Date.now() + 60_000) }),
        );
        expect(asOf.total).toBe(now.total);
        expect(asOf.buckets).toEqual(now.buckets);
        expect(asOf.insuranceCovered).toEqual(now.insuranceCovered);
        expect(asOf.otherCurrency).toEqual(now.otherCurrency);
      },
    );

    guard(
      'as of 5 days ago: the 50 return (2 days ago) had not happened, so A owed 100',
      async () => {
        const r = await receivablesAsOf(ds, args({ asOf: ago(5) }));
        // A 100 (before the refund) + C 100 + D 80; B is settled, F was still live (voided 15 days ago? no — before).
        expect(r.total).toBe(280);
        expect(r.buckets[0]).toEqual({ bucket: '0-30', amount: 100, count: 1 });
      },
    );

    guard(
      'as of 50 days ago: only D existed and C had not been issued yet (aged 70 days)',
      async () => {
        const r = await receivablesAsOf(ds, args({ asOf: ago(50) }));
        expect(r.total).toBe(80);
        expect(r.buckets).toEqual([
          { bucket: '0-30', amount: 0, count: 0 },
          { bucket: '31-60', amount: 0, count: 0 },
          { bucket: '61-90', amount: 80, count: 1 },
          { bucket: '90+', amount: 0, count: 0 },
        ]);
      },
    );

    guard(
      'a void after the date still counted before it: F (70, voided 15 days ago) was owed 18 days ago',
      async () => {
        const r = await receivablesAsOf(ds, args({ asOf: ago(18) }));
        // F 70 + C 100 + D 80 + A 100 (A issued 10 days ago → not yet) = C + D + F
        expect(r.total).toBe(250);
      },
    );

    guard(
      'branch scope: B2 sees only its own invoice; an empty scope sees nothing',
      async () => {
        expect(
          (await receivablesAsOf(ds, args({ branchIds: [b2] }))).total,
        ).toBe(100);
        expect(
          (await receivablesAsOf(ds, args({ branchIds: [b1] }))).total,
        ).toBe(230);
        expect((await receivablesAsOf(ds, args({ branchIds: [] }))).total).toBe(
          0,
        );
      },
    );

    guard('a foreign tenant sees none of it', async () => {
      const r = await receivablesAsOf(ds, args({ tenantId: otherTenantId }));
      expect(r.total).toBe(0);
      expect(r.uninvoicedCompleted.count).toBe(0);
    });

    guard(
      'receivableBuckets (the summary tile) returns the same total with ONE statement',
      async () => {
        const query = jest.spyOn(ds, 'query');
        const r = await receivableBuckets(ds, args());
        expect(r.total).toBe(330);
        expect(query).toHaveBeenCalledTimes(1);
        query.mockRestore();
      },
    );
  });

  // ── T041: the Invoices tab ────────────────────────────────────────────────
  describe('the Invoices tab', () => {
    const list = (
      q: Partial<QueryInvoicesDto>,
      branchIds: string[] | null = null,
    ) =>
      listInvoiceRows(
        ds,
        tenantId,
        { page: 1, limit: 50, ...q } as QueryInvoicesDto,
        { branchIds },
        TZ,
      );

    guard('rows carry the stored balanceDue', async () => {
      const page = await list({});
      const byId = new Map(page.data.map((r) => [r.id, r]));
      expect(byId.get(inv.A)?.balance_due).toBe(150);
      expect(byId.get(inv.B)?.balance_due).toBe(0);
      expect(byId.get(inv.C)?.balance_due).toBe(100);
    });

    guard(
      'agingBucket filters to invoices that owe money in that bucket (same rule as the receivables)',
      async () => {
        expect(
          (await list({ agingBucket: '31-60' })).data.map((r) => r.id),
        ).toEqual([inv.C]);
        expect(
          (await list({ agingBucket: '90+' })).data.map((r) => r.id),
        ).toEqual([inv.D]);
        expect((await list({ agingBucket: '61-90' })).data).toHaveLength(0);
      },
    );

    guard('hasBalance true / false split the list', async () => {
      const owing = (await list({ hasBalance: true })).data
        .map((r) => r.id)
        .sort();
      expect(owing).toEqual([inv.A, inv.C, inv.D, inv.G].sort());
      const settled = (await list({ hasBalance: false })).data.map((r) => r.id);
      expect(settled).toEqual(expect.arrayContaining([inv.B, inv.E, inv.F]));
      expect(settled).not.toContain(inv.A);
    });

    guard(
      'parity: Σ balanceDue of the filtered list = the receivables total (reporting currency)',
      async () => {
        const rows = (await list({ hasBalance: true })).data.filter(
          (r) => r.currency === 'SAR',
        );
        const sum = rows.reduce((a, r) => a + r.balance_due, 0);
        expect(sum).toBe((await receivablesAsOf(ds, args())).total);
      },
    );

    guard(
      'a branch-restricted caller only sees their branch, in the list and in the aging filter',
      async () => {
        expect(
          (await list({ hasBalance: true }, [b2])).data.map((r) => r.id),
        ).toEqual([inv.C]);
        expect((await list({ agingBucket: '90+' }, [b2])).data).toHaveLength(0);
      },
    );

    guard(
      'customer financials report the stored outstanding per currency',
      async () => {
        const f = await loadCustomerFinancials(
          ds,
          tenantId,
          customerId,
          scopeAll,
        );
        const sar = f.totals.find((t) => t.currency === 'SAR');
        expect(sar?.outstanding).toBe(330);
        expect(f.totals.find((t) => t.currency === 'USD')?.outstanding).toBe(
          40,
        );
      },
    );
  });

  // ── T041: completed, not invoiced ─────────────────────────────────────────
  describe('uninvoiced visits', () => {
    guard(
      'lists the completed priced visit with no invoice — not the insured one that has an invoice',
      async () => {
        const page = await listUninvoicedVisits(ds, tenantId, scopeAll, {
          page: 1,
          limit: 10,
        });
        expect(page.total).toBe(1);
        expect(page.data[0]).toMatchObject({
          appointmentId: apptUninvoiced,
          totalAmount: 90,
          currency: 'SAR',
          branch: { id: b1 },
        });
      },
    );

    guard('is branch-scoped, and tenant-scoped', async () => {
      expect(
        (
          await listUninvoicedVisits(
            ds,
            tenantId,
            { branchIds: [b2] },
            { page: 1, limit: 10 },
          )
        ).total,
      ).toBe(0);
      expect(
        (
          await listUninvoicedVisits(ds, otherTenantId, scopeAll, {
            page: 1,
            limit: 10,
          })
        ).total,
      ).toBe(0);
    });

    guard(
      'an invoice makes the visit leave the list; voiding it brings it back',
      async () => {
        await mkInvoice({
          key: 'H',
          branchId: b1,
          total: 90,
          issuedDaysAgo: 0,
          appointmentId: apptUninvoiced,
          source: 'VISIT',
        });
        expect(
          (
            await listUninvoicedVisits(ds, tenantId, scopeAll, {
              page: 1,
              limit: 10,
            })
          ).total,
        ).toBe(0);
        await ds.query(
          `UPDATE invoices SET status='VOID', voided_at=now() WHERE id=$1`,
          [inv.H],
        );
        expect(
          (
            await listUninvoicedVisits(ds, tenantId, scopeAll, {
              page: 1,
              limit: 10,
            })
          ).total,
        ).toBe(1);
      },
    );
  });

  // ── T040: the re-derivation script ────────────────────────────────────────
  describe('rederive-invoice-balances', () => {
    const toLegacy = async () => {
      // What history looks like before the script: no stored balance, A on the old rule.
      await ds.query(
        `UPDATE invoices SET balance_due = 0 WHERE "tenantId" = $1`,
        [tenantId],
      );
      await ds.query(
        `UPDATE invoices SET payment_status = 'PARTIALLY_REFUNDED', paid_amount = 150 WHERE id = $1`,
        [inv.A],
      );
    };

    guard('a dry run lists what would change and writes nothing', async () => {
      await toLegacy();
      const lines: string[] = [];
      const r = await rederiveInvoiceBalances(
        ds,
        { apply: false, tenant: tenantId },
        (l) => lines.push(l),
      );
      expect(r.applied).toBe(0);
      expect(r.changed).toBeGreaterThanOrEqual(4); // A, C, D, G owe money
      const a = r.changes.find((c) => c.invoiceId === inv.A);
      expect(a?.before).toMatchObject({
        paymentStatus: 'PARTIALLY_REFUNDED',
        balanceDue: 0,
      });
      expect(a?.after).toMatchObject({
        paymentStatus: 'PARTIALLY_PAID',
        balanceDue: 150,
      });
      expect(lines.some((l) => l.includes(inv.A))).toBe(true);
      expect((await stored(inv.A)).due).toBe(0); // nothing written
    });

    guard(
      '--apply writes through the one writer; a second apply finds nothing left',
      async () => {
        const r = await rederiveInvoiceBalances(ds, {
          apply: true,
          tenant: tenantId,
        });
        expect(r.applied).toBe(r.changed);
        expect(await stored(inv.A)).toMatchObject({
          payment_status: 'PARTIALLY_PAID',
          due: 150,
          paid: 150,
        });
        expect((await stored(inv.C)).due).toBe(100);
        const again = await rederiveInvoiceBalances(ds, {
          apply: true,
          tenant: tenantId,
        });
        expect(again.changed).toBe(0);
        expect(again.applied).toBe(0);
      },
    );

    guard(
      '--reverse restores the pre-Q2 outcome (A back to "part refunded, owes nothing"), and forward re-applies',
      async () => {
        const back = await rederiveInvoiceBalances(ds, {
          apply: true,
          reverse: true,
          tenant: tenantId,
        });
        expect(back.applied).toBeGreaterThan(0);
        expect(await stored(inv.A)).toMatchObject({
          payment_status: 'PARTIALLY_REFUNDED',
          due: 0,
        });
        const fwd = await rederiveInvoiceBalances(ds, {
          apply: true,
          tenant: tenantId,
        });
        expect(fwd.applied).toBeGreaterThan(0);
        expect(await stored(inv.A)).toMatchObject({
          payment_status: 'PARTIALLY_PAID',
          due: 150,
        });
      },
    );

    guard('--tenant scopes the run: another clinic is untouched', async () => {
      const r = await rederiveInvoiceBalances(ds, {
        apply: false,
        tenant: otherTenantId,
      });
      expect(r.scanned).toBe(0);
    });

    guard('rejects a malformed --tenant', async () => {
      await expect(
        rederiveInvoiceBalances(ds, {
          apply: false,
          tenant: 'x; drop table invoices',
        }),
      ).rejects.toThrow('--tenant must be a UUID');
    });
  });
});
