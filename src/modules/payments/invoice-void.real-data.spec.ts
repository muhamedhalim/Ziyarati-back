/**
 * Spec 018, OD-3 / T042 — voiding an UNPAID clinic invoice, against REAL Postgres
 * (`InvoiceService.voidInvoice`): eligibility, idempotency (replay / KEY_REUSED),
 * the period lock, branch and tenant isolation, the audit transition and the
 * receivables effect. Needs a migrated Postgres via `SeedDataSource`
 * (`DATABASE_URL`) — never the dev or production database.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { TenantApprovalStatus } from '../../entities/enums';
import { ErrorCode } from '../../common/errors';
import { Invoice } from '../../entities/Payments/Invoice';
import { infraUnavailable } from '../../../test/utils/require-infra';
import { todayInZone } from '../analytics/analytics.constants';
import { InvoiceService } from './invoice.service';
import { receivablesAsOf } from './invoice-queries';

const TZ = 'Asia/Riyadh';

describe('invoice void — real Postgres', () => {
  let ds: DataSource;
  let available = false;
  let tenantId = '';
  let otherTenantId = '';
  let b1 = '';
  let b2 = '';
  let customerId = '';
  let staffId = '';
  let actorId = '';
  let seq = 0;
  let service: InvoiceService;
  const emit = jest.fn();
  const record = jest.fn().mockResolvedValue(undefined);
  const enqueue = jest.fn().mockResolvedValue(undefined);

  const WIDE = { branchIds: null as string[] | null };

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
  const mkInvoice = async (
    o: {
      branchId?: string | null;
      total?: number;
      status?: string;
      appointmentId?: string | null;
      tenant?: string;
    } = {},
  ) =>
    (
      await ds.query(
        `INSERT INTO invoices ("tenantId","branchId","customerId","appointmentId", invoice_number, currency,
                               total_amount, subtotal_amount, status, source, issued_at, balance_due)
         VALUES ($1,$2,$3,$4,$5,'SAR',$6::numeric,$6::numeric,$7,$8, now() - interval '2 day', $6::numeric)
         RETURNING id`,
        [
          o.tenant ?? tenantId,
          o.branchId === undefined ? b1 : o.branchId,
          customerId,
          o.appointmentId ?? null,
          `VOID-${randomUUID().slice(0, 10)}`,
          o.total ?? 120,
          o.status ?? 'OPEN',
          o.appointmentId ? 'VISIT' : 'MANUAL',
        ],
      )
    )[0].id as string;
  const mkAppt = async () =>
    (
      await ds.query(
        `INSERT INTO appointments ("tenantId","branchId","customerId","staffId", start_at, end_at,
                                   status, payment_status, total_amount, currency, completed_at)
         VALUES ($1,$2,$3,$4, now() - interval '3 day' + ($5::int * interval '1 hour'),
                 now() - interval '3 day' + ($5::int * interval '1 hour') + interval '30 minutes',
                 'COMPLETED','UNPAID',120,'SAR', now() - interval '3 day') RETURNING id`,
        [tenantId, b1, customerId, staffId, seq++],
      )
    )[0].id as string;
  const mkPayment = async (o: {
    invoiceId?: string | null;
    appointmentId?: string | null;
    status?: string;
  }) =>
    (
      await ds.query(
        `INSERT INTO payments ("tenantId","branchId","invoiceId","appointmentId", amount, refunded_amount,
                               platform_fee, status, purpose, currency, paid_at, created_at)
         VALUES ($1,$2,$3,$4,50,0,0,$5,'BOOKING','SAR', now(), now()) RETURNING id`,
        [
          tenantId,
          b1,
          o.invoiceId ?? null,
          o.appointmentId ?? null,
          o.status ?? 'PAID',
        ],
      )
    )[0].id as string;
  const row = async (id: string) =>
    (
      await ds.query(
        `SELECT status, voided_at, void_reason, voided_by_user_id, balance_due::float AS due
           FROM invoices WHERE id = $1`,
        [id],
      )
    )[0] as {
      status: string;
      voided_at: Date | null;
      void_reason: string | null;
      voided_by_user_id: string | null;
      due: number;
    };
  const transitions = async (id: string) =>
    ds.query(
      `SELECT from_status, to_status, actor_user_id, reason, metadata
         FROM finance_state_transitions WHERE "tenantId" = $1 AND entity_type = 'invoice' AND entity_id = $2`,
      [tenantId, id],
    );
  const doVoid = (
    id: string,
    over: Partial<{
      reason: string;
      key: string;
      scope: { branchIds: string[] | null };
      tenant: string;
    }> = {},
  ) =>
    service.voidInvoice(over.tenant ?? tenantId, id, {
      reason: over.reason ?? 'Entered by mistake',
      idempotencyKey: over.key ?? `key-${randomUUID()}`,
      actorUserId: actorId,
      scope: over.scope ?? WIDE,
    });

  beforeAll(async () => {
    try {
      ds = await SeedDataSource.initialize();
    } catch (e) {
      infraUnavailable('Postgres', (e as Error).message);
      return;
    }
    available = true;
    tenantId = await mkTenant('void');
    otherTenantId = await mkTenant('void-other');
    b1 = await mkBranch(tenantId, 'B1');
    b2 = await mkBranch(tenantId, 'B2');
    const [u] = await ds.query(
      `INSERT INTO users (email, full_name, is_active, "tenantId") VALUES ($1,'Dr Void',true,$2) RETURNING id`,
      [`dr-${randomUUID()}@example.test`, tenantId],
    );
    actorId = u.id as string;
    staffId = (
      await ds.query(
        `INSERT INTO staff_profiles ("tenantId", user_id, public_slug) VALUES ($1,$2,$3) RETURNING id`,
        [tenantId, u.id, `dr-${randomUUID().slice(0, 10)}`],
      )
    )[0].id as string;
    customerId = (
      await ds.query(
        `INSERT INTO customers ("tenantId", full_name, phone) VALUES ($1,'Void patient','+966500000003') RETURNING id`,
        [tenantId],
      )
    )[0].id as string;
    service = new InvoiceService(
      ds.getRepository(Invoice),
      undefined as never,
      ds,
      undefined as never,
      { enqueueAnalyticsInvoiceDocument: enqueue } as never,
      { emit } as never,
      { record } as never,
      undefined as never,
    );
  }, 60_000);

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
          `DELETE FROM finance_state_transitions WHERE "tenantId"=$1`,
          `DELETE FROM financial_periods WHERE "tenantId"=$1`,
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

  beforeEach(() => jest.clearAllMocks());

  const guard = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!available) return;
      await fn();
    });

  guard(
    'voids an unpaid invoice: status, date, reason and actor are server-stamped; its balance leaves the receivables',
    async () => {
      const id = await mkInvoice({ total: 120 });
      const before = await receivablesAsOf(ds, {
        tenantId,
        currency: 'SAR',
        timezone: TZ,
        branchIds: null,
      });

      const { replay, invoice } = await doVoid(id, {
        reason: '  Entered by mistake ',
      });

      expect(replay).toBe(false);
      expect(invoice).toMatchObject({ id, status: 'VOID', balanceDue: 0 });
      expect(await row(id)).toMatchObject({
        status: 'VOID',
        void_reason: 'Entered by mistake',
        voided_by_user_id: actorId,
        due: 0,
      });
      expect((await row(id)).voided_at).toBeInstanceOf(Date);

      const t = await transitions(id);
      expect(t).toHaveLength(1);
      expect(t[0]).toMatchObject({
        from_status: 'OPEN',
        to_status: 'VOID',
        actor_user_id: actorId,
        reason: 'Entered by mistake',
      });
      // The idempotency key is stored hashed, never raw.
      expect(JSON.stringify(t[0].metadata)).toMatch(/keyHash/);
      expect(JSON.stringify(t[0].metadata)).not.toMatch(/key-/);

      const after = await receivablesAsOf(ds, {
        tenantId,
        currency: 'SAR',
        timezone: TZ,
        branchIds: null,
      });
      expect(before.total - after.total).toBe(120);

      // Post-commit effects, once.
      expect(emit).toHaveBeenCalledWith(
        'invoice.voided',
        expect.objectContaining({ invoiceId: id, clearedBalanceMinor: 12_000 }),
      );
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'invoice.voided',
          entityId: id,
          actorUserId: actorId,
        }),
      );
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  guard(
    'the same Idempotency-Key replays the original result: no second transition, no second event',
    async () => {
      const id = await mkInvoice();
      const key = `replay-${randomUUID()}`;
      await doVoid(id, { key });
      jest.clearAllMocks();

      const again = await doVoid(id, { key });

      expect(again.replay).toBe(true);
      expect(again.invoice).toMatchObject({ id, status: 'VOID' });
      expect(await transitions(id)).toHaveLength(1);
      expect(emit).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  guard('the same key with a DIFFERENT reason is 409 KEY_REUSED', async () => {
    const id = await mkInvoice();
    const key = `reuse-${randomUUID()}`;
    await doVoid(id, { key, reason: 'First reason' });
    await expect(
      doVoid(id, { key, reason: 'Another reason' }),
    ).rejects.toMatchObject({
      code: ErrorCode.KEY_REUSED,
    });
    expect(await transitions(id)).toHaveLength(1);
  });

  guard(
    'a different key on an already void invoice is 409 INVALID_STATE',
    async () => {
      const id = await mkInvoice();
      await doVoid(id);
      await expect(doVoid(id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE,
      });
      expect(await transitions(id)).toHaveLength(1);
    },
  );

  guard(
    'an invoice with a captured payment cannot be voided — it is left untouched',
    async () => {
      const id = await mkInvoice();
      await mkPayment({ invoiceId: id });
      await expect(doVoid(id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE,
        publicContext: { reason: 'INVOICE_HAS_PAYMENTS' },
      });
      expect((await row(id)).status).toBe('OPEN');
      expect(await transitions(id)).toHaveLength(0);
      expect(emit).not.toHaveBeenCalled();
    },
  );

  guard(
    'a refunded payment still counts: money that was ever taken blocks the void',
    async () => {
      const id = await mkInvoice();
      await mkPayment({ invoiceId: id, status: 'REFUNDED' });
      await expect(doVoid(id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE,
      });
    },
  );

  guard(
    'an UNLINKED booking payment of the same visit blocks the void (the sync would adopt it)',
    async () => {
      const appt = await mkAppt();
      const id = await mkInvoice({ appointmentId: appt });
      await mkPayment({ appointmentId: appt });
      await expect(doVoid(id)).rejects.toMatchObject({
        code: ErrorCode.INVALID_STATE,
        publicContext: { reason: 'INVOICE_HAS_PAYMENTS' },
      });
      expect((await row(id)).status).toBe('OPEN');
    },
  );

  guard(
    'a still-open online attempt on the invoice is failed so it cannot be paid after the void',
    async () => {
      const id = await mkInvoice();
      const pending = await mkPayment({ invoiceId: id, status: 'PENDING' });
      await doVoid(id);
      const [p] = await ds.query(
        `SELECT status, failure_reason FROM payments WHERE id=$1`,
        [pending],
      );
      expect(p).toMatchObject({
        status: 'FAILED',
        failure_reason: 'Invoice voided',
      });
    },
  );

  guard('a DRAFT invoice was never issued: 409 INVALID_STATE', async () => {
    const id = await mkInvoice({ status: 'DRAFT' });
    await expect(doVoid(id)).rejects.toMatchObject({
      code: ErrorCode.INVALID_STATE,
    });
  });

  guard(
    'a reason is required (3+ characters after trimming): 422 REASON_REQUIRED',
    async () => {
      const id = await mkInvoice();
      await expect(doVoid(id, { reason: '  a ' })).rejects.toMatchObject({
        code: ErrorCode.REASON_REQUIRED,
      });
      expect((await row(id)).status).toBe('OPEN');
    },
  );

  guard(
    'a foreign tenant’s invoice is a 404, indistinguishable from a missing one',
    async () => {
      const id = await mkInvoice();
      await expect(doVoid(id, { tenant: otherTenantId })).rejects.toMatchObject(
        {
          code: ErrorCode.NOT_FOUND,
        },
      );
      await expect(doVoid(randomUUID())).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect((await row(id)).status).toBe('OPEN');
    },
  );

  guard(
    'branch scope: a restricted caller cannot void another branch’s or a branchless invoice (404)',
    async () => {
      const inB1 = await mkInvoice({ branchId: b1 });
      const branchless = await mkInvoice({ branchId: null });
      const scopeB2 = { branchIds: [b2] };
      await expect(doVoid(inB1, { scope: scopeB2 })).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      await expect(
        doVoid(branchless, { scope: scopeB2 }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      // …but their own branch works.
      const own = await mkInvoice({ branchId: b2 });
      await expect(doVoid(own, { scope: scopeB2 })).resolves.toMatchObject({
        replay: false,
      });
    },
  );

  guard(
    'a closed financial month refuses the void (409 PERIOD_CLOSED) and writes nothing',
    async () => {
      const id = await mkInvoice();
      const period = todayInZone(TZ).slice(0, 7);
      await ds.query(
        `INSERT INTO financial_periods ("tenantId", period, status, snapshot, closed_at)
       VALUES ($1,$2,'CLOSED','{}'::jsonb, now())`,
        [tenantId, period],
      );
      try {
        await expect(doVoid(id)).rejects.toMatchObject({
          code: ErrorCode.PERIOD_CLOSED,
        });
        expect((await row(id)).status).toBe('OPEN');
        expect(await transitions(id)).toHaveLength(0);
      } finally {
        await ds.query(
          `DELETE FROM financial_periods WHERE "tenantId"=$1 AND period=$2`,
          [tenantId, period],
        );
      }
    },
  );

  guard(
    'two concurrent voids with different keys: exactly one wins, the other is INVALID_STATE',
    async () => {
      const id = await mkInvoice();
      const results = await Promise.allSettled([doVoid(id), doVoid(id)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find(
        (r) => r.status === 'rejected',
      ) as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: ErrorCode.INVALID_STATE });
      expect(await transitions(id)).toHaveLength(1);
      expect(emit).toHaveBeenCalledTimes(1);
    },
  );

  guard(
    'ten concurrent retries with ONE key produce one void and nine replays',
    async () => {
      const id = await mkInvoice();
      const key = `burst-${randomUUID()}`;
      const results = await Promise.all(
        Array.from({ length: 10 }, () => doVoid(id, { key })),
      );
      expect(results.filter((r) => !r.replay)).toHaveLength(1);
      expect(results.filter((r) => r.replay)).toHaveLength(9);
      expect(await transitions(id)).toHaveLength(1);
    },
  );
});
