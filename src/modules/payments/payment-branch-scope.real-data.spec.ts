/**
 * Spec 018, R15 / FR-073a — the branch-scope predicate for payments, refunds,
 * transactions (and an invoice by id) checked against REAL Postgres.
 *
 * Fixture (one throwaway tenant, two branches):
 *   P1  payment.branch = B1                         → B1
 *   P2  payment.branch = B2                         → B2
 *   P3  no branch, appointment in B1                → B1
 *   P4  no branch, appointment in B2                → B2
 *   P5  payment.branch = B2, appointment in B1      → B2  (COALESCE: the payment's own branch wins)
 *   P6  no branch, no appointment                   → unattributed (clinic-wide only, FR-071)
 * Each payment has one refund and one transaction. Needs a migrated Postgres via
 * `SeedDataSource` (`DATABASE_URL`) — never the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { Payment } from '../../entities/Payments/Payment';
import { Refund } from '../../entities/Payments/Refund';
import { Transaction } from '../../entities/Payments/Transaction';
import { Invoice } from '../../entities/Payments/Invoice';
import { infraUnavailable } from '../../../test/utils/require-infra';
import {
  countQueries,
  expectQueryBudget,
} from '../../../test/helpers/query-budget';
import { scopePaymentWhere, scopeViaPayment } from './payment-branch-scope';
import { SettlementService } from './settlement.service';
import { InvoiceService } from './invoice.service';

describe('payment-side branch scope — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  let otherTenantId = '';
  let b1 = '';
  let b2 = '';
  const pay: Record<'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'OTHER', string> =
    {} as never;
  const refund: Record<string, string> = {};
  const tx: Record<string, string> = {};
  const inv: Record<'B1' | 'B2' | 'NONE', string> = {} as never;

  const scopeB1 = { branchIds: [] as string[] };
  const WIDE = { branchIds: null };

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
        `INSERT INTO branches ("tenantId", name, timezone, is_active) VALUES ($1,$2,'Asia/Riyadh',true) RETURNING id`,
        [tid, name],
      )
    )[0].id as string;
  const mkAppt = async (tid: string, branchId: string) => {
    const [c] = await ds.query(
      `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1,'Scope patient','+966500000001') RETURNING id`,
      [tid],
    );
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,'Dr Scope',true,$2) RETURNING id`,
      [`dr-${randomUUID()}@example.test`, tid],
    );
    const [s] = await ds.query(
      `INSERT INTO staff_profiles ("tenantId", user_id, public_slug) VALUES ($1,$2,$3) RETURNING id`,
      [tid, u.id, `dr-${randomUUID().slice(0, 10)}`],
    );
    const [a] = await ds.query(
      `INSERT INTO appointments ("tenantId","branchId","customerId","staffId", start_at, end_at, status, payment_status, total_amount, currency)
       VALUES ($1,$2,$3,$4, now() + interval '30 day', now() + interval '30 day 30 minutes', 'CONFIRMED','UNPAID', 100, 'SAR') RETURNING id`,
      [tid, branchId, c.id, s.id],
    );
    return a.id as string;
  };
  const mkPayment = async (
    tid: string,
    o: { branchId?: string; appointmentId?: string },
  ) => {
    const [p] = await ds.query(
      `INSERT INTO payments ("tenantId", "branchId", "appointmentId", amount, refunded_amount, platform_fee, status, purpose, currency, paid_at, created_at)
       VALUES ($1,$2,$3,100,10,0,'PARTIALLY_REFUNDED','BOOKING','SAR', now(), now()) RETURNING id`,
      [tid, o.branchId ?? null, o.appointmentId ?? null],
    );
    const [r] = await ds.query(
      `INSERT INTO refunds ("tenantId","paymentId", amount, status) VALUES ($1,$2,10,'SUCCEEDED') RETURNING id`,
      [tid, p.id],
    );
    const [t] = await ds.query(
      `INSERT INTO transactions ("tenantId","paymentId", type, amount, status) VALUES ($1,$2,'charge',100,'succeeded') RETURNING id`,
      [tid, p.id],
    );
    return {
      payment: p.id as string,
      refund: r.id as string,
      tx: t.id as string,
    };
  };
  const mkInvoice = async (tid: string, branchId: string | null) =>
    (
      await ds.query(
        `INSERT INTO invoices ("tenantId","branchId", invoice_number, currency) VALUES ($1,$2,$3,'SAR') RETURNING id`,
        [tid, branchId, `SCOPE-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    available = true;
    tenantId = await mkTenant('bscope');
    otherTenantId = await mkTenant('bscope-other');
    b1 = await mkBranch(tenantId, 'B1');
    b2 = await mkBranch(tenantId, 'B2');
    const a1 = await mkAppt(tenantId, b1);
    const a2 = await mkAppt(tenantId, b2);
    const rows = {
      P1: await mkPayment(tenantId, { branchId: b1 }),
      P2: await mkPayment(tenantId, { branchId: b2 }),
      P3: await mkPayment(tenantId, { appointmentId: a1 }),
      P4: await mkPayment(tenantId, { appointmentId: a2 }),
      P5: await mkPayment(tenantId, { branchId: b2, appointmentId: a1 }),
      P6: await mkPayment(tenantId, {}),
    };
    for (const [k, v] of Object.entries(rows)) {
      pay[k as keyof typeof pay] = v.payment;
      refund[k] = v.refund;
      tx[k] = v.tx;
    }
    const ob = await mkBranch(otherTenantId, 'OB');
    pay.OTHER = (await mkPayment(otherTenantId, { branchId: ob })).payment;
    inv.B1 = await mkInvoice(tenantId, b1);
    inv.B2 = await mkInvoice(tenantId, b2);
    inv.NONE = await mkInvoice(tenantId, null);
    scopeB1.branchIds = [b1];
  }, 60_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    // `transactions` is append-only (trigger): clean up under replica role, which
    // needs a superuser — true for a scratch database. Refused → rows are left.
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
          `DELETE FROM invoices WHERE "tenantId"=$1`,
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

  const listPayments = async (scope?: { branchIds: string[] | null }) =>
    (
      await ds.getRepository(Payment).find({
        where: scopePaymentWhere({ tenant: { id: tenantId } }, scope),
      })
    )
      .map((p) => p.id)
      .sort();
  const ids = (...keys: Array<keyof typeof pay>) =>
    keys.map((k) => pay[k]).sort();

  guard(
    'a clinic-wide caller (no narrowing) sees every payment of the clinic, never another clinic',
    async () => {
      expect(await listPayments(WIDE)).toEqual(
        ids('P1', 'P2', 'P3', 'P4', 'P5', 'P6'),
      );
      expect(await listPayments(undefined)).toEqual(
        ids('P1', 'P2', 'P3', 'P4', 'P5', 'P6'),
      );
    },
  );

  guard(
    "a B1 manager sees B1 payments: its own branch AND visit-derived — and the payment's own branch wins (COALESCE)",
    async () => {
      // P5 carries B2 on the payment itself although its visit is in B1 → B2's money.
      expect(await listPayments(scopeB1)).toEqual(ids('P1', 'P3'));
    },
  );

  guard(
    'unattributed payments (no branch, no visit) are visible to clinic-wide callers only',
    async () => {
      expect(await listPayments(scopeB1)).not.toContain(pay.P6);
      expect(await listPayments({ branchIds: [b1, b2] })).not.toContain(pay.P6);
    },
  );

  guard(
    'an empty scope (restricted, assigned to no branch) matches nothing — fail closed',
    async () => {
      expect(await listPayments({ branchIds: [] })).toEqual([]);
    },
  );

  guard('a multi-branch scope is the union', async () => {
    expect(await listPayments({ branchIds: [b1, b2] })).toEqual(
      ids('P1', 'P2', 'P3', 'P4', 'P5'),
    );
  });

  guard(
    'the OR-ed search form (gateway id or id prefix) stays inside the scope',
    async () => {
      const base = [{ tenant: { id: tenantId } }, { tenant: { id: tenantId } }];
      const rows = await ds
        .getRepository(Payment)
        .find({ where: scopePaymentWhere(base, scopeB1) });
      expect(rows.map((p) => p.id).sort()).toEqual(ids('P1', 'P3'));
    },
  );

  guard(
    'a detail lookup by id: in-scope found, out-of-scope and foreign-tenant are not found',
    async () => {
      const find = (id: string, scope?: { branchIds: string[] | null }) =>
        ds.getRepository(Payment).findOne({
          where: scopePaymentWhere({ id, tenant: { id: tenantId } }, scope),
        });
      expect(await find(pay.P1, scopeB1)).not.toBeNull();
      expect(await find(pay.P3, scopeB1)).not.toBeNull();
      expect(await find(pay.P2, scopeB1)).toBeNull();
      expect(await find(pay.P5, scopeB1)).toBeNull();
      expect(await find(pay.P6, scopeB1)).toBeNull();
      expect(await find(pay.P6, WIDE)).not.toBeNull();
      expect(await find(pay.OTHER, WIDE)).toBeNull(); // tenant scoping still applies
    },
  );

  guard(
    "refunds follow their payment's branch (list and by id), merged with a paymentId filter",
    async () => {
      const list = async (
        scope: { branchIds: string[] | null },
        paymentId?: string,
      ) =>
        (
          await ds.getRepository(Refund).find({
            where: scopeViaPayment<Refund>(
              {
                tenant: { id: tenantId },
                ...(paymentId ? { payment: { id: paymentId } } : {}),
              },
              scope,
            ),
          })
        )
          .map((r) => r.id)
          .sort();
      expect(await list(WIDE)).toEqual(
        [
          refund.P1,
          refund.P2,
          refund.P3,
          refund.P4,
          refund.P5,
          refund.P6,
        ].sort(),
      );
      expect(await list(scopeB1)).toEqual([refund.P1, refund.P3].sort());
      expect(await list(scopeB1, pay.P1)).toEqual([refund.P1]);
      expect(await list(scopeB1, pay.P2)).toEqual([]); // an explicit foreign payment id yields nothing
      expect(await list({ branchIds: [] })).toEqual([]);
      const one = (id: string, scope: { branchIds: string[] | null }) =>
        ds.getRepository(Refund).findOne({
          where: scopeViaPayment<Refund>(
            { id, tenant: { id: tenantId } },
            scope,
          ),
        });
      expect(await one(refund.P1, scopeB1)).not.toBeNull();
      expect(await one(refund.P2, scopeB1)).toBeNull();
    },
  );

  guard(
    "transactions follow their payment's branch (list and by id)",
    async () => {
      const list = async (scope: { branchIds: string[] | null }) =>
        (
          await ds.getRepository(Transaction).find({
            where: scopeViaPayment<Transaction>(
              { tenant: { id: tenantId } },
              scope,
            ),
          })
        )
          .map((t) => t.id)
          .sort();
      expect(await list(scopeB1)).toEqual([tx.P1, tx.P3].sort());
      expect(await list(WIDE)).toHaveLength(6);
      const one = (id: string, scope: { branchIds: string[] | null }) =>
        ds.getRepository(Transaction).findOne({
          where: scopeViaPayment<Transaction>(
            { id, tenant: { id: tenantId } },
            scope,
          ),
        });
      expect(await one(tx.P3, scopeB1)).not.toBeNull();
      expect(await one(tx.P4, scopeB1)).toBeNull();
    },
  );

  guard(
    'scoping adds no extra database round trip: one statement for the list plus its count',
    async () => {
      const repo = ds.getRepository(Payment);
      const wide = await countQueries(ds, () =>
        repo.findAndCount({
          where: scopePaymentWhere({ tenant: { id: tenantId } }, WIDE),
          take: 20,
        }),
      );
      const scoped = await countQueries(ds, () =>
        repo.findAndCount({
          where: scopePaymentWhere({ tenant: { id: tenantId } }, scopeB1),
          take: 20,
        }),
      );
      expect(scoped.statements.length).toBe(wide.statements.length);
      expect(scoped.statements.length).toBeLessThanOrEqual(2);
    },
  );

  describe('invoices by id (GET /invoices/:id, /:id/document)', () => {
    const service = () =>
      new InvoiceService(
        ds.getRepository(Invoice),
        undefined as never,
        ds,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
        undefined as never,
      ) as unknown as {
        findOne: (
          t: string,
          id: string,
          scope?: { branchIds: string[] | null },
        ) => Promise<Invoice>;
      };

    guard(
      "a branch-restricted caller reaches only their branch's invoice; hand-made invoices are clinic-wide only",
      async () => {
        const svc = service();
        await expect(
          svc.findOne(tenantId, inv.B1, scopeB1),
        ).resolves.toMatchObject({ id: inv.B1 });
        await expect(
          svc.findOne(tenantId, inv.B2, scopeB1),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(
          svc.findOne(tenantId, inv.NONE, scopeB1),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(
          svc.findOne(tenantId, inv.NONE, WIDE),
        ).resolves.toMatchObject({ id: inv.NONE });
        await expect(svc.findOne(tenantId, inv.B2)).resolves.toMatchObject({
          id: inv.B2,
        }); // internal callers unchanged
        await expect(
          svc.findOne(tenantId, inv.B1, { branchIds: [] }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      },
    );
  });

  describe('settlements are clinic-level', () => {
    guard(
      'a branch-restricted caller gets an empty page and a 404 on detail, with NO database access',
      async () => {
        const find = jest.fn();
        const svc = new SettlementService(
          { findAndCount: find, findOne: find } as never,
          undefined as never,
          undefined as never,
          undefined as never,
          undefined as never,
        );
        const page = await svc.list(
          tenantId,
          { page: 1, limit: 20 } as never,
          scopeB1,
        );
        expect(page).toEqual({ data: [], total: 0, page: 1, limit: 20 });
        await expect(
          svc.getOne(tenantId, randomUUID(), scopeB1),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(find).not.toHaveBeenCalled();
      },
    );
  });

  void expectQueryBudget;
});
