/**
 * Visit checkout, invoices, partial payments and queue skip against REAL
 * Postgres (no mocks of the database): eligibility, server-side amounts,
 * idempotency, concurrency, tenant / branch isolation, database backstops, the
 * Tap-first and refund paths, the read models, and skip-before-arrival.
 *
 * Creates its own synthetic tenants and removes everything in `afterAll`.
 * Needs a MIGRATED scratch DB (run via `DATABASE_URL`; never point it at
 * production) — migrations `InvoiceCollections` and `QueueEntryNotArrived`
 * must be applied.
 */
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { VisitCheckoutService } from './visit-checkout.service';
import { PatientQueueService } from '../patient-queue/patient-queue.service';
import { closeLiveQueueEntry } from '../patient-queue/queue-entry-close';
import { zonedYmd } from '../scheduling/timezone.util';
import { recordSaleForCompletedVisit } from '../consultation-sales/consultation-sales.service';
import {
  issueInvoiceForAppointment,
  issueInvoiceForStandalonePayment,
  syncInvoiceBalance,
} from '../payments/invoice-collection';
import { loadInvoiceView } from '../payments/invoice-view';
import {
  listInvoiceRows,
  loadCustomerFinancials,
} from '../payments/invoice-queries';
import { PERMISSION } from '../../rbac/rbac.constants';
import { AppError, ErrorCode } from '../../common/errors';

import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { User } from '../../entities/Auth&RBAC/User';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Customer } from '../../entities/CRM/Customer';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { QueueEntry } from '../../entities/Calendar&Appointments/QueueEntry';
import { Service } from '../../entities/Services/Service';
import {
  AppointmentPaymentStatus,
  AppointmentSource,
  AppointmentStatus,
  InvoiceSource,
  QueueState,
  TenantApprovalStatus,
} from '../../entities/enums';

jest.setTimeout(180_000);

const TZ = 'Asia/Riyadh'; // UTC+3, no DST

describe('Visit checkout + invoices + queue skip — real Postgres', () => {
  let ds: DataSource;
  let checkout: VisitCheckoutService;
  let queue: PatientQueueService;
  const tenants: string[] = [];
  let tenantId: string;
  let otherTenantId: string;
  let br1: string;
  let br2: string;
  let docA: string;
  let mkDoc: (tag: string) => Promise<string>;
  let customerId: string;
  let svcX: string;
  let userId: string;
  let reception: { id: string; permissions: string[] };
  const emitted: unknown[] = [];
  const audited: unknown[] = [];
  let allowedBranches: string[] | null = null; // null = unrestricted
  const suffix = randomUUID().slice(0, 8);
  let slotSeq = 0;

  const r =<T extends object>(e: new () => T) => ds.getRepository(e);

  const mkAppt = async (o: {
    status?: AppointmentStatus;
    total?: number | null;
    branch?: string;
    staff?: string;
    paymentStatus?: AppointmentPaymentStatus;
    services?: { id: string; price: number; original?: number }[];
    start?: Date;
    customer?: string;
  }): Promise<string> => {
    const start =
      o.start ??
      // A unique half-hour slot per call. A random slot out of 10,000 collided on the same
      // doctor's `appointments_no_overlap` exclusion constraint often enough to fail CI
      // (birthday paradox over the ~100 appointments this file creates).
      new Date(
        new Date('2032-05-10T09:00:00Z').getTime() + slotSeq++ * 30 * 60_000,
      );
    const a = await r(Appointment).save(
      r(Appointment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: o.branch ?? br1 } as Branch,
        customer: { id: o.customer ?? customerId } as Customer,
        staff: { id: o.staff ?? docA } as StaffProfile,
        start_at: start,
        end_at: new Date(start.getTime() + 30 * 60_000),
        status: o.status ?? AppointmentStatus.COMPLETED,
        payment_status: o.paymentStatus ?? AppointmentPaymentStatus.UNPAID,
        total_amount: o.total === null ? undefined : (o.total ?? 100),
        currency: 'SAR',
        source: AppointmentSource.PLATFORM,
        completed_at:
          (o.status ?? AppointmentStatus.COMPLETED) ===
          AppointmentStatus.COMPLETED
            ? new Date()
            : undefined,
      }),
    );
    for (const s of o.services ?? [{ id: svcX, price: o.total ?? 100 }]) {
      await r(AppointmentServiceEntity).save(
        r(AppointmentServiceEntity).create({
          tenant: { id: tenantId } as Tenant,
          appointment: { id: a.id } as Appointment,
          service: { id: s.id } as Service,
          price: s.price,
          original_price: s.original ?? null,
          duration_minutes: 30,
        }),
      );
    }
    return a.id;
  };

  const payments = (appointmentId: string) =>
    ds.query(
      `SELECT * FROM payments WHERE "appointmentId" = $1 ORDER BY created_at`,
      [appointmentId],
    );
  const invoicesOf = (appointmentId: string) =>
    ds.query(`SELECT * FROM invoices WHERE "appointmentId" = $1`, [
      appointmentId,
    ]);
  const apptRow = async (id: string) =>
    (await ds.query(`SELECT * FROM appointments WHERE id = $1`, [id]))[0];

  const expectAppError = async (
    p: Promise<unknown>,
    code: ErrorCode,
    reason?: string,
  ) => {
    let err: unknown;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
    if (reason)
      expect(JSON.stringify((err as AppError).publicContext)).toContain(reason);
  };

  /** What the real `AppointmentsService.applyStatusChangeInTx` does for →COMPLETED, minus its permission plumbing. */
  const appointmentsStub = {
    applyStatusChangeInTx: async (
      m: EntityManager,
      t: string,
      u: string,
      id: string,
    ) => {
      const [row] = await m.query(
        `SELECT status FROM appointments WHERE id = $1 AND "tenantId" = $2 FOR UPDATE`,
        [id, t],
      );
      await m.query(
        `UPDATE appointments SET status = 'COMPLETED', completed_at = now() WHERE id = $1 AND "tenantId" = $2`,
        [id, t],
      );
      await recordSaleForCompletedVisit(m, t, id, u);
      await closeLiveQueueEntry(m, t, id);
      return row.status as AppointmentStatus;
    },
    // markAbsent without a live entry goes through the plain status route.
    changeStatus: async (
      t: string,
      _u: string,
      id: string,
      dto: { status: string },
    ) => {
      await ds.query(
        `UPDATE appointments SET status = $3 WHERE id = $1 AND "tenantId" = $2`,
        [id, t, dto.status],
      );
    },
    afterStatusChange: async () => undefined,
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    const branchScope = {
      resolveCurrent: async () => ({}),
      isAllowed: (_s: unknown, branchId?: string) =>
        allowedBranches === null ||
        (!!branchId && allowedBranches.includes(branchId)),
      getMembershipBranchIds: async () => [] as string[],
    };
    checkout = new VisitCheckoutService(
      ds,
      branchScope as never,
      { record: async (...a: unknown[]) => void audited.push(a) } as never,
      { emit: (...a: unknown[]) => void emitted.push(a) } as never,
      { enqueueAnalyticsInvoiceDocument: async () => undefined } as never,
      { incrementIfWithinLimit: async () => ({ applied: true }), increment: async () => undefined } as never,
    );
    queue = new PatientQueueService(
      ds.getRepository(QueueEntry),
      ds.getRepository(Appointment),
      ds.getRepository(Branch),
      appointmentsStub as never,
      { record: async () => undefined } as never,
      branchScope as never,
      {
        resolveOwnStaffId: async () => null,
        assertMayDriveAppointment: async () => false,
      } as never,
    );

    const mkTenant = async (tag: string) => {
      const t = await r(Tenant).save(
        r(Tenant).create({
          name: `VC ${tag} ${suffix}`,
          slug: `vc-${tag}-${suffix}`,
          contact_email: `vc-${tag}-${suffix}@example.test`,
          contact_phone: '+966500000001',
          approval_status: TenantApprovalStatus.APPROVED,
          is_active: true,
        }),
      );
      tenants.push(t.id);
      await r(TenantSetting).save(
        r(TenantSetting).create({
          tenant: { id: t.id } as Tenant,
          currency: 'SAR',
        }),
      );
      return t.id;
    };
    tenantId = await mkTenant('main');
    otherTenantId = await mkTenant('other');

    const mkBranch = async (t: string, name: string) =>
      (
        await r(Branch).save(
          r(Branch).create({
            tenant: { id: t } as Tenant,
            name,
            phone: '+966112222222',
            timezone: TZ,
          }),
        )
      ).id;
    br1 = await mkBranch(tenantId, 'VC Branch 1');
    br2 = await mkBranch(tenantId, 'VC Branch 2');
    await mkBranch(otherTenantId, 'VC Other');

    const mkUser = (tag: string) =>
      r(User).save(
        r(User).create({
          tenant: { id: tenantId } as Tenant,
          email: `vc-${tag}-${suffix}@example.test`,
          full_name: `Dr ${tag}`,
          is_active: true,
        }),
      );
    mkDoc = async (tag: string) =>
      (
        await r(StaffProfile).save(
          r(StaffProfile).create({
            user: { id: (await mkUser(tag)).id } as User,
            tenant: { id: tenantId } as Tenant,
            public_slug: `vc-doc-${tag}-${suffix}`,
          }),
        )
      ).id;
    docA = await mkDoc('alpha');
    userId = (await mkUser('receptionist')).id;
    reception = {
      id: userId,
      permissions: [
        PERMISSION.APPOINTMENTS_PAYMENT_COLLECT,
        PERMISSION.APPOINTMENTS_UPDATE,
      ],
    };

    customerId = (
      await r(Customer).save(
        r(Customer).create({
          tenant: { id: tenantId } as Tenant,
          full_name: 'VC Patient',
          phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
          email: `vc-p-${suffix}@example.test`,
        }),
      )
    ).id;
    const mkSvc = async (name: string) =>
      (
        await r(Service).save(
          r(Service).create({
            tenant: { id: tenantId } as Tenant,
            name: `${name} ${suffix}`,
            public_slug: `vc-${name}-${suffix}`,
            duration_minutes: 30,
          }),
        )
      ).id;
    svcX = await mkSvc('Xray');
  });

  beforeEach(() => {
    allowedBranches = null;
    emitted.length = 0;
    audited.length = 0;
  });

  afterAll(async () => {
    for (const tid of [...tenants].reverse()) {
      // `transactions` is append-only by trigger; this synthetic test data is the one
      // thing allowed to bypass it (superuser-only, and scoped to this connection).
      const qr = ds.createQueryRunner();
      await qr.query(`SET session_replication_role = 'replica'`);
      await qr.query(`DELETE FROM transactions WHERE "tenantId" = $1`, [tid]);
      await qr.release();
      for (const table of [
        'payments',
        'invoice_items',
        'invoices',
        'queue_entries',
        'consultation_sales',
        'appointment_history',
        'appointment_status_logs',
        'appointment_services',
        'appointments',
        'services',
        'customers',
        'staff_profiles',
        'users',
        'branches',
      ]) {
        await ds
          .query(`DELETE FROM ${table} WHERE "tenantId" = $1`, [tid])
          .catch(() => undefined);
      }
      await ds.query(`DELETE FROM tenant_counters WHERE tenant_id = $1`, [tid]);
      await ds.query(`DELETE FROM tenant_settings WHERE "tenant_id" = $1`, [
        tid,
      ]);
      await ds.query(`DELETE FROM tenants WHERE id = $1`, [tid]);
    }
    await ds.destroy();
  });

  // ──────────────────────────── Mark as paid (compat) ───────────────────── //

  describe('mark as paid — the shortcut over the same core', () => {
    it('refuses a visit that is not completed (409 VISIT_NOT_COMPLETED) and writes nothing', async () => {
      for (const status of [
        AppointmentStatus.CONFIRMED,
        AppointmentStatus.IN_PROGRESS,
        AppointmentStatus.CANCELLED,
        AppointmentStatus.NO_SHOW,
      ]) {
        const id = await mkAppt({ status });
        await expectAppError(
          checkout.markPaid(tenantId, id, userId),
          ErrorCode.CONFLICT,
          'VISIT_NOT_COMPLETED',
        );
        expect(await payments(id)).toHaveLength(0);
        expect(await invoicesOf(id)).toHaveLength(0);
      }
    });

    it('refuses an insured visit, a refunded visit and a visit with no fee', async () => {
      const insured = await mkAppt({
        paymentStatus: AppointmentPaymentStatus.INSURANCE,
      });
      await expectAppError(
        checkout.markPaid(tenantId, insured, userId),
        ErrorCode.CONFLICT,
        'VISIT_COVERED_BY_INSURANCE',
      );
      const refunded = await mkAppt({
        paymentStatus: AppointmentPaymentStatus.REFUNDED,
      });
      await expectAppError(
        checkout.markPaid(tenantId, refunded, userId),
        ErrorCode.CONFLICT,
        'VISIT_ALREADY_REFUNDED',
      );
      const free = await mkAppt({ total: 0 });
      await expectAppError(
        checkout.markPaid(tenantId, free, userId),
        ErrorCode.UNPROCESSABLE_ENTITY,
        'VISIT_HAS_NO_FEE',
      );
      for (const id of [insured, refunded, free])
        expect(await payments(id)).toHaveLength(0);
    });

    it('records ONE PAID counter payment from the server-side fee, links it to the invoice and marks the visit paid', async () => {
      const id = await mkAppt({ total: 345.5 });
      const res = await checkout.markPaid(tenantId, id, userId, {
        method: 'card',
        note: 'POS 4411',
      });

      expect(res).toMatchObject({
        appointmentId: id,
        paymentStatus: 'PAID',
        amount: 345.5,
        currency: 'SAR',
        method: 'card',
        alreadyPaid: false,
      });
      const rows = await payments(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenantId,
        branchId: br1,
        customerId,
        status: 'PAID',
        gateway: 'counter',
        purpose: 'BOOKING',
        settlement_mode: 'NONE',
        payment_method: 'card',
        collected_by_user_id: userId,
      });
      const [inv] = await invoicesOf(id);
      expect(rows[0].invoiceId).toBe(inv.id);
      expect(Number(rows[0].amount)).toBe(345.5);
      expect(Number(rows[0].net_amount)).toBe(345.5);
      expect(rows[0].metadata).toMatchObject({
        collectedByUserId: userId,
        source: 'counter',
        note: 'POS 4411',
      });
      expect(inv).toMatchObject({
        status: 'PAID',
        payment_status: 'PAID',
        source: 'VISIT',
      });
      expect(Number(inv.paid_amount)).toBe(345.5);
      expect((await apptRow(id)).payment_status).toBe('PAID');
      const [tx] = await ds.query(
        `SELECT type, status FROM transactions WHERE "paymentId" = $1`,
        [rows[0].id],
      );
      expect(tx).toMatchObject({ type: 'charge', status: 'paid' });
      const [hist] = await ds.query(
        `SELECT note FROM appointment_history WHERE "appointmentId" = $1`,
        [id],
      );
      expect(hist.note).toMatch(/collected at the clinic/i);
      expect(audited).toHaveLength(1);
      expect(emitted).toHaveLength(1);
    });

    it('the amount is the DATABASE fee even if a caller tries to pass one', async () => {
      const id = await mkAppt({ total: 120 });
      const res = await checkout.markPaid(tenantId, id, userId, {
        amount: 1,
      } as never);
      expect(res.amount).toBe(120);
      expect(Number((await payments(id))[0].amount)).toBe(120);
    });

    it('supersedes an open online attempt for the same visit', async () => {
      const id = await mkAppt({ total: 90 });
      await ds.query(
        `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode")
         VALUES ($1,$2,90,'SAR','PENDING','tap','BOOKING','PROVIDER')`,
        [tenantId, id],
      );
      await checkout.markPaid(tenantId, id, userId);
      const rows = await payments(id);
      expect(
        rows
          .map(
            (p: { status: string; gateway: string }) =>
              `${p.gateway}:${p.status}`,
          )
          .sort(),
      ).toEqual(['counter:PAID', 'tap:FAILED']);
    });

    it('a visit already paid online is answered idempotently — the Tap payment is ADOPTED by the invoice, no counter row', async () => {
      const id = await mkAppt({
        total: 200,
        paymentStatus: AppointmentPaymentStatus.PAID,
      });
      await ds.query(
        `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode","paid_at","gateway_payment_id")
         VALUES ($1,$2,200,'SAR','PAID','tap','BOOKING','PROVIDER', now(), $3)`,
        [tenantId, id, `chg_${randomUUID()}`],
      );
      const res = await checkout.markPaid(tenantId, id, userId);
      expect(res.alreadyPaid).toBe(true);
      const rows = await payments(id);
      expect(rows).toHaveLength(1);
      const [inv] = await invoicesOf(id);
      expect(rows[0].invoiceId).toBe(inv.id);
      expect(inv.payment_status).toBe('PAID');
      expect(emitted).toHaveLength(0);
    });

    it('repeated clicks create exactly one payment and report alreadyPaid', async () => {
      const id = await mkAppt({ total: 75 });
      const first = await checkout.markPaid(tenantId, id, userId);
      const second = await checkout.markPaid(tenantId, id, userId);
      const third = await checkout.markPaid(tenantId, id, userId);
      expect([
        first.alreadyPaid,
        second.alreadyPaid,
        third.alreadyPaid,
      ]).toEqual([false, true, true]);
      expect(second.paymentId).toBe(first.paymentId);
      expect(await payments(id)).toHaveLength(1);
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(emitted).toHaveLength(1);
    });

    it('12 CONCURRENT confirmations (two users, same visit) produce exactly one invoice and one payment', async () => {
      const id = await mkAppt({ total: 410 });
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          checkout.markPaid(tenantId, id, i % 2 ? userId : randomUUID()),
        ),
      );
      expect(results.filter((x) => !x.alreadyPaid)).toHaveLength(1);
      expect(new Set(results.map((x) => x.paymentId)).size).toBe(1);
      expect(await invoicesOf(id)).toHaveLength(1);
      const rows = await payments(id);
      expect(rows).toHaveLength(1);
      expect(
        await ds.query(`SELECT 1 FROM transactions WHERE "paymentId" = $1`, [
          rows[0].id,
        ]),
      ).toHaveLength(1);
    });

    it('"Mark as paid" records a payment, never a sale (the ledger is written only at completion)', async () => {
      const id = await mkAppt({ total: 120 });
      await checkout.markPaid(tenantId, id, userId);
      expect(
        await ds.query(
          `SELECT 1 FROM consultation_sales WHERE "appointmentId" = $1`,
          [id],
        ),
      ).toHaveLength(0);
    });
  });

  // ─────────────────────────────── Checkout ─────────────────────────────── //

  describe('checkout — issue the invoice, take a payment (never ends the consultation)', () => {
    const CLINICAL_COLS = `status, start_at, end_at, completed_at`;
    const clinicalSnapshot = async (id: string) => ({
      appt: (
        await ds.query(
          `SELECT ${CLINICAL_COLS} FROM appointments WHERE id = $1`,
          [id],
        )
      )[0],
      queue: (
        await ds.query(
          `SELECT state, arrived_at, moved_to_back_at, called_at, started_at, ended_at FROM queue_entries WHERE "appointmentId" = $1`,
          [id],
        )
      )[0],
    });

    it('an IN-PROGRESS consultation CAN be invoiced and paid: ONE invoice, no duplicate on retry, status / times / queue untouched, no sale yet', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.IN_PROGRESS,
        total: 800,
      });
      await ds.query(
        `INSERT INTO queue_entries ("tenantId","branchId","appointmentId","customerId","business_date","state","arrived_at")
         VALUES ($1,$2,$3,$4,'2032-05-10','IN_CONSULTATION', now())`,
        [tenantId, br1, id, customerId],
      );
      const before = await clinicalSnapshot(id);
      const prev = await checkout.preview(tenantId, reception, id);
      expect(prev).toMatchObject({ issuable: true, reason: null });
      const res = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 300 },
        idempotencyKey: 'k-inprog',
      });
      expect(res.invoiceCreated).toBe(true);
      // retry (same key) and a second issue (new key, no payment) → same invoice
      const again = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 300 },
        idempotencyKey: 'k-inprog',
      });
      expect(again.payment?.replay).toBe(true);
      const second = await checkout.checkout(tenantId, reception, id, {
        idempotencyKey: 'k-inprog-2',
      });
      expect(second.invoiceCreated).toBe(false);
      expect(await clinicalSnapshot(id)).toEqual(before);
      expect(before.appt.status).toBe('IN_PROGRESS');
      expect(before.appt.completed_at).toBeNull();
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await payments(id)).toHaveLength(1);
      expect(
        await ds.query(
          `SELECT 1 FROM consultation_sales WHERE "appointmentId" = $1`,
          [id],
        ),
      ).toHaveLength(0);
    });

    it('a CONFIRMED (not started) visit can be invoiced WITHOUT a payment: invoice issued UNPAID, status untouched', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 500,
      });
      const before = await clinicalSnapshot(id);
      const res = await checkout.checkout(tenantId, reception, id, {
        idempotencyKey: 'k-pre',
      });
      expect(res.invoiceCreated).toBe(true);
      expect(res.payment).toBeNull();
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await payments(id)).toHaveLength(0);
      expect(await clinicalSnapshot(id)).toEqual(before);
      expect((await apptRow(id)).status).toBe('CONFIRMED');
    });

    it('after the doctor concluded: issues ONE invoice with the backend figures and leaves the appointment times, completed_at and the queue entry unchanged', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 800,
        services: [{ id: svcX, price: 800, original: 1000 }],
      });
      await ds.query(
        `UPDATE appointments SET completed_at = '2032-05-10 09:25:00+00' WHERE id = $1`,
        [id],
      );
      await ds.query(
        `INSERT INTO queue_entries ("tenantId","branchId","appointmentId","customerId","business_date","state","arrived_at","started_at","ended_at")
         VALUES ($1,$2,$3,$4,'2032-05-10','COMPLETED', '2032-05-10 08:50:00+00','2032-05-10 09:00:00+00','2032-05-10 09:25:00+00')`,
        [tenantId, br1, id, customerId],
      );
      const before = await clinicalSnapshot(id);

      const res = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 300 },
        idempotencyKey: 'k-open',
      });
      // A second click with the same key and a retry with a new one for the
      // remaining balance never create a second invoice.
      const again = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 300 },
        idempotencyKey: 'k-open',
      });
      expect(again.payment?.replay).toBe(true);
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await clinicalSnapshot(id)).toEqual(before);

      expect(res).toMatchObject({ invoiceCreated: true });
      const appt = await apptRow(id);
      expect(appt.status).toBe('COMPLETED');
      expect(appt.payment_status).toBe('UNPAID'); // part paid

      const [inv] = await invoicesOf(id);
      expect(inv).toMatchObject({
        source: 'VISIT',
        status: 'OPEN',
        payment_status: 'PARTIALLY_PAID',
        branchId: br1,
        staffId: docA,
        customerId,
        currency: 'SAR',
      });
      expect(inv.invoice_number).toMatch(/^INV-\d{4}-\d{6}$/);
      expect(Number(inv.total_amount)).toBe(800);
      expect(Number(inv.subtotal_amount)).toBe(1000);
      expect(Number(inv.discount_amount)).toBe(200);
      expect(Number(inv.paid_amount)).toBe(300);
      expect(inv.snapshot).toMatchObject({
        clinicName: `VC main ${suffix}`,
        clinicPhone: '+966500000001',
        branchName: 'VC Branch 1',
        branchPhone: '+966112222222',
        patientName: 'VC Patient',
        doctorName: 'Dr alpha',
      });
      const items = await ds.query(
        `SELECT * FROM invoice_items WHERE "invoiceId" = $1`,
        [inv.id],
      );
      expect(items).toHaveLength(1);
      expect(Number(items[0].unit_price)).toBe(800);
      expect(Number(items[0].original_unit_price)).toBe(1000);
      expect(items[0].serviceId).toBe(svcX);

      expect(res.invoice).toMatchObject({
        number: inv.invoice_number,
        total: 800,
        discount: 200,
        paid: 300,
        balanceDue: 500,
        paymentStatus: 'PARTIALLY_PAID',
        clinic: { name: `VC main ${suffix}` },
        doctor: { name: 'Dr alpha' },
      });
      expect(res.invoice.payments).toHaveLength(1);
      expect(res.invoice.payments[0]).toMatchObject({
        amount: 300,
        method: 'cash',
        channel: 'COUNTER',
        collectedBy: 'Dr receptionist',
      });
    });

    it('PARTIAL PAYMENTS: 500 then 500 on the same invoice → two payments, one invoice, PAID; a third is refused', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 1000,
      });
      const a = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 500 },
        idempotencyKey: 'p1',
      });
      expect(a.invoice).toMatchObject({
        paid: 500,
        balanceDue: 500,
        paymentStatus: 'PARTIALLY_PAID',
      });
      const invoiceId = a.invoice.id as string;

      const b = await checkout.recordInvoicePayment(
        tenantId,
        reception,
        invoiceId,
        {
          payment: { method: 'card', amount: 500 },
          idempotencyKey: 'p2',
        },
      );
      expect(b.invoice).toMatchObject({
        paid: 1000,
        balanceDue: 0,
        paymentStatus: 'PAID',
        status: 'PAID',
      });
      expect(b.invoice.payments.map((p) => p.method)).toEqual(['cash', 'card']);
      expect((await apptRow(id)).payment_status).toBe('PAID');
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await payments(id)).toHaveLength(2);

      await expectAppError(
        checkout.recordInvoicePayment(tenantId, reception, invoiceId, {
          payment: { method: 'cash', amount: 1 },
          idempotencyKey: 'p3',
        }),
        ErrorCode.CONFLICT,
        'INVOICE_ALREADY_PAID',
      );
    });

    it('an amount above the balance is refused (no overpayment) and nothing is written', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 600,
      });
      const a = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 400 },
        idempotencyKey: 'o1',
      });
      await expectAppError(
        checkout.recordInvoicePayment(
          tenantId,
          reception,
          a.invoice.id as string,
          {
            payment: { method: 'cash', amount: 250 },
            idempotencyKey: 'o2',
          },
        ),
        ErrorCode.UNPROCESSABLE_ENTITY,
        'AMOUNT_EXCEEDS_BALANCE',
      );
      expect(await payments(id)).toHaveLength(1);
    });

    it('with no payment while a balance is due, the invoice is issued UNPAID (collected later); status unchanged', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 300,
      });
      const res = await checkout.checkout(tenantId, reception, id, {
        idempotencyKey: 'r1',
      });
      expect(res.invoiceCreated).toBe(true);
      expect(res.payment).toBeNull();
      expect((await apptRow(id)).status).toBe('COMPLETED');
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await payments(id)).toHaveLength(0);
    });

    it('a payment above the fee rolls back the completion too', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 300,
      });
      await expectAppError(
        checkout.checkout(tenantId, reception, id, {
          payment: { method: 'cash', amount: 999 },
          idempotencyKey: 'r2',
        }),
        ErrorCode.UNPROCESSABLE_ENTITY,
      );
      expect((await apptRow(id)).status).toBe('COMPLETED');
      expect(await invoicesOf(id)).toHaveLength(0);
    });

    it('an insured visit ends with no payment and an INSURANCE invoice; a payment on it is refused', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 500,
        paymentStatus: AppointmentPaymentStatus.INSURANCE,
      });
      const res = await checkout.checkout(tenantId, reception, id, {
        idempotencyKey: 'i1',
      });
      expect(res.invoice).toMatchObject({
        paymentStatus: 'INSURANCE',
        balanceDue: 0,
        insured: true,
      });
      expect(await payments(id)).toHaveLength(0);
      await expectAppError(
        checkout.recordInvoicePayment(
          tenantId,
          reception,
          res.invoice.id as string,
          {
            payment: { method: 'cash', amount: 10 },
            idempotencyKey: 'i2',
          },
        ),
        ErrorCode.CONFLICT,
        'VISIT_COVERED_BY_INSURANCE',
      );
    });

    it('a visit already paid ONLINE ends with no counter payment: the Tap money is the invoice’s payment', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 250,
        paymentStatus: AppointmentPaymentStatus.PAID,
      });
      await ds.query(
        `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode","paid_at","gateway_payment_id")
         VALUES ($1,$2,250,'SAR','PAID','tap','BOOKING','PROVIDER', now(), $3)`,
        [tenantId, id, `chg_${randomUUID()}`],
      );
      const res = await checkout.checkout(tenantId, reception, id, {
        idempotencyKey: 't1',
      });
      expect(res.invoice).toMatchObject({
        paid: 250,
        balanceDue: 0,
        paymentStatus: 'PAID',
      });
      expect(res.invoice.payments[0]).toMatchObject({
        method: 'tap',
        channel: 'ONLINE',
      });
      expect(await payments(id)).toHaveLength(1);
    });

    it('5 CONCURRENT identical requests (a double click + retries) → one invoice, one payment, and the clinical times never move', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 640,
      });
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          checkout.checkout(tenantId, reception, id, {
            payment: { method: 'cash', amount: 640 },
            idempotencyKey: 'same-key',
          }),
        ),
      );
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(5);
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await payments(id)).toHaveLength(1);
      const fulfilled = results.filter(
        (
          x,
        ): x is PromiseFulfilledResult<
          Awaited<ReturnType<typeof checkout.checkout>>
        > => x.status === 'fulfilled',
      );
      expect(
        fulfilled.filter((x) => x.value.payment && !x.value.payment.replay),
      ).toHaveLength(1);
    });

    it('concurrent DIFFERENT partial payments can never exceed the invoice total', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 1000,
      });
      const first = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 100 },
        idempotencyKey: 'c0',
      });
      const invoiceId = first.invoice.id as string;
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) =>
          checkout.recordInvoicePayment(tenantId, reception, invoiceId, {
            payment: { method: 'cash', amount: 300 },
            idempotencyKey: `c${i + 1}`,
          }),
        ),
      );
      const ok = results.filter((x) => x.status === 'fulfilled').length;
      expect(ok).toBe(3); // 100 + 3×300 = 1000, the 4th would overpay
      const [{ total }] = await ds.query(
        `SELECT COALESCE(SUM(amount),0) AS total FROM payments WHERE "invoiceId" = $1 AND status = 'PAID'`,
        [invoiceId],
      );
      expect(Number(total)).toBe(1000);
      const [inv] = await invoicesOf(id);
      expect(inv.payment_status).toBe('PAID');
      expect(Number(inv.paid_amount)).toBe(1000);
    });

    it('a key reused for a different payment is a 409 and never records a second one', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 500,
      });
      const a = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 200 },
        idempotencyKey: 'dup',
      });
      await expectAppError(
        checkout.recordInvoicePayment(
          tenantId,
          reception,
          a.invoice.id as string,
          {
            payment: { method: 'cash', amount: 100 },
            idempotencyKey: 'dup',
          },
        ),
        ErrorCode.CONFLICT,
        'IDEMPOTENCY_KEY_REUSED',
      );
      expect(await payments(id)).toHaveLength(1);
    });

    it('the database refuses a second live invoice for one visit (unique index backstop)', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 100,
      });
      await checkout.markPaid(tenantId, id, userId);
      await expect(
        ds.query(
          `INSERT INTO invoices ("tenantId","appointmentId","invoice_number","currency","total_amount","status","source")
           VALUES ($1,$2,$3,'SAR',100,'OPEN','VISIT')`,
          [tenantId, id, `INV-X-${randomUUID().slice(0, 6)}`],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('invoice numbers are sequential per tenant and never repeat under concurrency', async () => {
      const ids = await Promise.all(
        Array.from({ length: 6 }, () =>
          mkAppt({ status: AppointmentStatus.COMPLETED, total: 50 }),
        ),
      );
      await Promise.all(
        ids.map((id) => checkout.markPaid(tenantId, id, userId)),
      );
      const numbers = (
        await ds.query(
          `SELECT invoice_number FROM invoices WHERE "appointmentId" = ANY($1::uuid[])`,
          [ids],
        )
      ).map((x: { invoice_number: string }) => x.invoice_number);
      expect(new Set(numbers).size).toBe(6);
    });

    it('a collect-only user can invoice an open AND a completed consultation, never touching the status', async () => {
      const collectOnly = {
        id: userId,
        permissions: [PERMISSION.APPOINTMENTS_PAYMENT_COLLECT],
      };
      const open = await mkAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 80,
      });
      await expect(
        checkout.checkout(tenantId, collectOnly, open, {
          payment: { method: 'cash', amount: 80 },
          idempotencyKey: 'f1',
        }),
      ).resolves.toBeDefined();
      expect((await apptRow(open)).status).toBe('CONFIRMED');
      const done = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 80,
      });
      await expect(
        checkout.checkout(tenantId, collectOnly, done, {
          payment: { method: 'cash', amount: 80 },
          idempotencyKey: 'f2',
        }),
      ).resolves.toBeDefined();
    });

    it('PENDING_PAYMENT / CANCELLED visits have no session to end', async () => {
      for (const status of [
        AppointmentStatus.PENDING_PAYMENT,
        AppointmentStatus.CANCELLED,
        AppointmentStatus.NO_SHOW,
      ]) {
        const id = await mkAppt({ status, total: 80 });
        await expectAppError(
          checkout.checkout(tenantId, reception, id, {
            payment: { method: 'cash', amount: 80 },
            idempotencyKey: `n-${status}`,
          }),
          ErrorCode.CONFLICT,
        );
        expect(await invoicesOf(id)).toHaveLength(0);
      }
    });

    it('the preview is the backend’s figures and writes nothing', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 90,
        services: [{ id: svcX, price: 90, original: 120 }],
      });
      const p = await checkout.preview(tenantId, reception, id);
      expect(p).toMatchObject({
        issuable: true,
        collectable: true,
        reason: null,
      });
      expect(p.invoice).toMatchObject({
        id: null,
        total: 90,
        subtotal: 120,
        discount: 30,
        balanceDue: 90,
        clinic: { name: `VC main ${suffix}` },
        branch: { name: 'VC Branch 1' },
        patient: { name: 'VC Patient' },
        doctor: { name: 'Dr alpha' },
      });
      expect(await invoicesOf(id)).toHaveLength(0);
      expect((await apptRow(id)).status).toBe('COMPLETED');
    });
  });

  // ───────────────────────── Tenant / branch isolation ───────────────────── //

  describe('isolation', () => {
    it("another clinic's staff cannot checkout, preview or pay this visit/invoice (404, nothing written)", async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 100,
      });
      const mine = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 40 },
        idempotencyKey: 'x1',
      });
      await expectAppError(
        checkout.checkout(otherTenantId, reception, id, {
          payment: { method: 'cash', amount: 60 },
          idempotencyKey: 'x2',
        }),
        ErrorCode.NOT_FOUND,
      );
      await expectAppError(
        checkout.preview(otherTenantId, reception, id),
        ErrorCode.NOT_FOUND,
      );
      await expectAppError(
        checkout.recordInvoicePayment(
          otherTenantId,
          reception,
          mine.invoice.id as string,
          {
            payment: { method: 'cash', amount: 60 },
            idempotencyKey: 'x3',
          },
        ),
        ErrorCode.NOT_FOUND,
      );
      await expectAppError(
        loadInvoiceView(ds, otherTenantId, mine.invoice.id as string),
        ErrorCode.NOT_FOUND,
      );
      expect(await payments(id)).toHaveLength(1);
    });

    it('a caller restricted to another branch gets 404 on the visit AND on its invoice', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 100,
        branch: br2,
      });
      allowedBranches = [br1];
      await expectAppError(
        checkout.checkout(tenantId, reception, id, {
          payment: { method: 'cash', amount: 100 },
          idempotencyKey: 'b1',
        }),
        ErrorCode.NOT_FOUND,
      );
      allowedBranches = [br2];
      const res = await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 50 },
        idempotencyKey: 'b2',
      });
      allowedBranches = [br1];
      await expectAppError(
        checkout.recordInvoicePayment(
          tenantId,
          reception,
          res.invoice.id as string,
          {
            payment: { method: 'cash', amount: 50 },
            idempotencyKey: 'b3',
          },
        ),
        ErrorCode.NOT_FOUND,
      );
      expect(await payments(id)).toHaveLength(1);
    });
  });

  // ───────────────────────────── Tap + refunds ───────────────────────────── //

  describe('online (Tap) invoices and refunds', () => {
    it('a captured booking payment becomes ONE ONLINE_PAYMENT invoice; replaying the consumer issues nothing new', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 300,
        paymentStatus: AppointmentPaymentStatus.PAID,
      });
      const [p] = await ds.query(
        `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode","paid_at","gateway_payment_id")
         VALUES ($1,$2,300,'SAR','PAID','tap','BOOKING','PROVIDER', now(), $3) RETURNING id`,
        [tenantId, id, `chg_${randomUUID()}`],
      );
      const issue = () =>
        ds.transaction(async (m) => {
          const issued = await issueInvoiceForAppointment(m, {
            tenantId,
            appointmentId: id,
            source: InvoiceSource.ONLINE_PAYMENT,
            actorUserId: null,
          });
          await syncInvoiceBalance(m, tenantId, issued.invoiceId);
          return issued;
        });
      const a = await issue();
      const b = await issue();
      expect(a.created).toBe(true);
      expect(b).toEqual({ invoiceId: a.invoiceId, created: false });
      const [inv] = await invoicesOf(id);
      expect(inv).toMatchObject({
        source: 'ONLINE_PAYMENT',
        payment_status: 'PAID',
        status: 'PAID',
      });
      expect((await payments(id))[0].invoiceId).toBe(inv.id);
      expect(p.id).toBeDefined();
    });

    it('a pending or failed attempt is never an invoice', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.PENDING_PAYMENT,
        total: 100,
      });
      await ds
        .query(
          `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode")
         VALUES ($1,$2,100,'SAR','PENDING','tap','BOOKING','PROVIDER'), ($1,$2,100,'SAR','FAILED','tap','BOOKING','PROVIDER')`,
          [tenantId, id],
        )
        .catch(() => undefined); // the one-PENDING-per-visit index may refuse the second row; irrelevant here
      expect(await invoicesOf(id)).toHaveLength(0);
    });

    it('an online payment with no visit becomes a single standalone invoice, once', async () => {
      const [p] = await ds.query(
        `INSERT INTO payments ("tenantId","branchId","customerId","amount","currency","status","gateway","purpose","settlement_mode","paid_at","gateway_payment_id")
         VALUES ($1,$2,$3,150,'SAR','PAID','tap','MANUAL','PROVIDER', now(), $4) RETURNING id`,
        [tenantId, br1, customerId, `chg_${randomUUID()}`],
      );
      const run = () =>
        ds.transaction((m) =>
          issueInvoiceForStandalonePayment(m, { tenantId, paymentId: p.id }),
        );
      const [x, y, z] = await Promise.all([run(), run(), run()]);
      expect(new Set([x, y, z].map((i) => i?.invoiceId)).size).toBe(1);
      expect([x, y, z].filter((i) => i?.created)).toHaveLength(1);
      const [inv] = await ds.query(`SELECT * FROM invoices WHERE id = $1`, [
        x?.invoiceId,
      ]);
      expect(inv).toMatchObject({
        source: 'ONLINE_PAYMENT',
        payment_status: 'PAID',
        branchId: br1,
        customerId,
      });
      expect(Number(inv.total_amount)).toBe(150);
    });

    it('a refund re-derives the invoice: PARTIALLY_REFUNDED, then REFUNDED — and the sale stays', async () => {
      const id = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 400,
      });
      const res = await checkout.markPaid(tenantId, id, userId);
      const invoiceId = (await invoicesOf(id))[0].id as string;
      const resync = () =>
        ds.transaction((m) => syncInvoiceBalance(m, tenantId, invoiceId));

      await ds.query(
        `UPDATE payments SET status='PARTIALLY_REFUNDED', refunded_amount = 100 WHERE id = $1`,
        [res.paymentId],
      );
      expect(await resync()).toMatchObject({
        paymentStatus: 'PARTIALLY_REFUNDED',
        paidAmount: 300,
      });
      await ds.query(
        `UPDATE payments SET status='REFUNDED', refunded_amount = 400 WHERE id = $1`,
        [res.paymentId],
      );
      expect(await resync()).toMatchObject({
        paymentStatus: 'REFUNDED',
        status: 'REFUNDED',
        paidAmount: 0,
      });
    });
  });

  // ─────────────────────────────── Read models ───────────────────────────── //

  describe('invoice list + patient financials', () => {
    it('filters by source, payment status, method, branch, search; branch-restricted callers see only their branches', async () => {
      const cust = (
        await r(Customer).save(
          r(Customer).create({
            tenant: { id: tenantId } as Tenant,
            full_name: `Zed Finance ${suffix}`,
            phone: `+96651${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
          }),
        )
      ).id;
      const a1 = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 1000,
        customer: cust,
      });
      const first = await checkout.checkout(tenantId, reception, a1, {
        payment: { method: 'cash', amount: 400 },
        idempotencyKey: 'l1',
      });
      const a2 = await mkAppt({
        status: AppointmentStatus.COMPLETED,
        total: 200,
        branch: br2,
        customer: cust,
      });
      await checkout.checkout(tenantId, reception, a2, {
        payment: { method: 'card', amount: 200 },
        idempotencyKey: 'l2',
      });
      const page = { page: 1, limit: 50 };
      const all = { branchIds: null };

      const byCust = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust } as never,
        all,
      );
      expect(byCust.total).toBe(2);
      expect(byCust.data.map((x) => x.payment_status).sort()).toEqual([
        'PAID',
        'PARTIALLY_PAID',
      ]);

      const partly = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust, paymentStatus: 'PARTIALLY_PAID' } as never,
        all,
      );
      expect(partly.data).toHaveLength(1);
      expect(partly.data[0]).toMatchObject({
        id: first.invoice.id,
        total_amount: 1000,
        paid_amount: 400,
        balance_due: 600,
        payment_methods: ['cash'],
        branch: { id: br1, name: 'VC Branch 1' },
        doctor: 'Dr alpha',
        customer: { id: cust, full_name: `Zed Finance ${suffix}` },
      });

      const card = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust, method: 'card' } as never,
        all,
      );
      expect(card.data.map((x) => x.payment_methods)).toEqual([['card']]);
      const none = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust, method: 'tap' } as never,
        all,
      );
      expect(none.total).toBe(0);
      const byBranch = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust, branchId: br2 } as never,
        all,
      );
      expect(byBranch.total).toBe(1);
      const bySearch = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, search: `Zed Finance ${suffix}` } as never,
        all,
      );
      expect(bySearch.total).toBe(2);
      const byTotal = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust, minTotal: 500 } as never,
        all,
      );
      expect(byTotal.total).toBe(1);

      const restricted = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust } as never,
        { branchIds: [br2] },
      );
      expect(restricted.total).toBe(1);
      expect(restricted.data[0].branch?.id).toBe(br2);
      const nothing = await listInvoiceRows(
        ds,
        tenantId,
        { ...page, customerId: cust } as never,
        { branchIds: [] },
      );
      expect(nothing.total).toBe(0);
      const foreign = await listInvoiceRows(
        ds,
        otherTenantId,
        { ...page, customerId: cust } as never,
        all,
      );
      expect(foreign.total).toBe(0);

      // Patient financials: per-currency totals, history, tenant isolation.
      const fin = await loadCustomerFinancials(ds, tenantId, cust, all);
      expect(fin.totals).toEqual([
        {
          currency: 'SAR',
          invoices: 2,
          invoiced: 1200,
          paid: 600,
          outstanding: 600,
        },
      ]);
      expect(fin.invoices).toHaveLength(2);
      expect(fin.payments.map((p) => p.method).sort()).toEqual([
        'card',
        'cash',
      ]);
      const onlyBr2 = await loadCustomerFinancials(ds, tenantId, cust, {
        branchIds: [br2],
      });
      expect(onlyBr2.totals[0]).toMatchObject({
        invoices: 1,
        invoiced: 200,
        outstanding: 0,
      });
      await expectAppError(
        loadCustomerFinancials(ds, otherTenantId, cust, all),
        ErrorCode.NOT_FOUND,
      );

      // After the remainder is paid the patient's balance follows the SAME invoice.
      await checkout.recordInvoicePayment(
        tenantId,
        reception,
        first.invoice.id as string,
        {
          payment: { method: 'cash', amount: 600 },
          idempotencyKey: 'l3',
        },
      );
      const after = await loadCustomerFinancials(ds, tenantId, cust, all);
      expect(after.totals[0]).toMatchObject({
        invoiced: 1200,
        paid: 1200,
        outstanding: 0,
      });
      expect(after.invoices).toHaveLength(2);
    });
  });

  // ─────────────────────── Queue: skip before arrival ───────────────────── //

  describe('queue skip — before and after arrival', () => {
    const now = () => new Date();
    // Attendance is same-day only (branch zone). In the first hour of a Riyadh day "N minutes ago"
    // is yesterday there, so shift the whole set an hour forward: these tests only compare order.
    const minutesAgo = (minutes: number) => {
      const t = Date.now();
      const sameDay =
        zonedYmd(new Date(t - 60 * 60_000), TZ) === zonedYmd(new Date(t), TZ);
      return new Date((sameDay ? t : t + 60 * 60_000) - minutes * 60_000);
    };
    // One doctor per appointment: a doctor cannot have two overlapping visits (appointments_no_overlap).
    const qAppt = async (o: Parameters<typeof mkAppt>[0]) =>
      mkAppt({ ...o, staff: await mkDoc(randomUUID().slice(0, 6)) });
    const entryOf = async (appointmentId: string) =>
      (
        await ds.query(
          `SELECT * FROM queue_entries WHERE "appointmentId" = $1`,
          [appointmentId],
        )
      )[0];
    const arrive = (id: string) => queue.markArrived(tenantId, userId, id);
    const skip = (id: string) => queue.markSkipped(tenantId, userId, id);

    it('skipping a patient who has NOT arrived keeps them not-arrived: one NOT_ARRIVED row, no arrival, no sale, no invoice, appointment untouched', async () => {
      const id = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 100,
        start: now(),
      });
      const view = await skip(id);
      expect(view.state).toBe(QueueState.NOT_ARRIVED);
      expect(view.arrivedAt).toBeNull();
      const e = await entryOf(id);
      expect(e).toMatchObject({ state: 'NOT_ARRIVED', arrived_at: null });
      expect(e.moved_to_back_at).not.toBeNull();
      expect((await apptRow(id)).status).toBe('CONFIRMED');
      expect(await invoicesOf(id)).toHaveLength(0);
      expect(
        await ds.query(
          `SELECT 1 FROM consultation_sales WHERE "appointmentId" = $1`,
          [id],
        ),
      ).toHaveLength(0);
    });

    it('rapid / concurrent skips never create a second row', async () => {
      const id = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 100,
        start: now(),
      });
      await Promise.all(Array.from({ length: 10 }, () => skip(id)));
      expect(
        await ds.query(
          `SELECT 1 FROM queue_entries WHERE "appointmentId" = $1`,
          [id],
        ),
      ).toHaveLength(1);
    });

    it('a repeat skip while already the last one does not re-stamp; skipping someone else in between moves them back behind', async () => {
      const a = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 100,
        start: now(),
      });
      const b = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 100,
        start: now(),
      });
      await skip(a);
      const t1 = (await entryOf(a)).moved_to_back_at.getTime();
      await skip(a); // already last → no-op
      expect((await entryOf(a)).moved_to_back_at.getTime()).toBe(t1);
      await skip(b);
      await skip(a); // b is now behind a → a goes to the very back again
      expect((await entryOf(a)).moved_to_back_at.getTime()).toBeGreaterThan(
        (await entryOf(b)).moved_to_back_at.getTime(),
      );
    });

    it('the skip PERSISTS after arrival: they join the back of the waiting line, behind patients who were not skipped; same row, skip kept', async () => {
      const early = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: minutesAgo(20),
      });
      const later = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: minutesAgo(10),
      });
      await skip(early); // earliest appointment, skipped BEFORE arriving
      const rowBefore = await entryOf(early);
      await arrive(later); // the next patient arrives first…
      await arrive(early); // …then the skipped one

      const rowAfter = await entryOf(early);
      expect(rowAfter.id).toBe(rowBefore.id); // converted in place, not a second row
      expect(rowAfter.state).toBe('WAITING');
      expect(rowAfter.arrived_at).not.toBeNull();
      expect(rowAfter.moved_to_back_at.getTime()).toBe(
        rowBefore.moved_to_back_at.getTime(),
      );
      expect(
        await ds.query(
          `SELECT 1 FROM queue_entries WHERE "appointmentId" = $1`,
          [early],
        ),
      ).toHaveLength(1);

      const day = await queue.day(
        tenantId,
        { id: userId, permissions: [PERMISSION.APPOINTMENTS_READ] },
        { branchId: br1 } as never,
      );
      const order = day.data.filter((x) =>
        [early, later].includes(x.appointmentId),
      );
      expect(order.map((x) => x.appointmentId)).toEqual([later, early]); // NOT their appointment-time order
      expect(order.map((x) => x.position)).toEqual([1, 2]);
      expect(order[1].movedToBack).toBe(true);
      expect(order[0].movedToBack).toBe(false);
    });

    it('on the board a not-arrived skipped patient stays EXPECTED (no position) and is listed after the other expected ones', async () => {
      const skippedA = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: minutesAgo(30),
      });
      const plain = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: minutesAgo(5),
      });
      await skip(skippedA);
      const day = await queue.day(
        tenantId,
        { id: userId, permissions: [PERMISSION.APPOINTMENTS_READ] },
        { branchId: br1 } as never,
      );
      const rows = day.data.filter((x) =>
        [skippedA, plain].includes(x.appointmentId),
      );
      expect(rows.map((x) => x.appointmentId)).toEqual([plain, skippedA]);
      expect(rows[1]).toMatchObject({
        attendance: 'EXPECTED',
        position: null,
        movedToBack: true,
        arrivedAt: null,
      });
    });

    it('a NOT_ARRIVED row cannot be called or started (409); marking the patient absent closes it as NO_SHOW', async () => {
      const id = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: now(),
      });
      const view = await skip(id);
      await expectAppError(
        queue.call(tenantId, userId, view.id),
        ErrorCode.CONFLICT,
      );
      await expectAppError(
        queue.start(tenantId, userId, view.id),
        ErrorCode.CONFLICT,
      );
      expect((await apptRow(id)).status).toBe('CONFIRMED');

      await queue.markAbsent(tenantId, userId, id);
      expect((await apptRow(id)).status).toBe('NO_SHOW');
      expect(await entryOf(id)).toMatchObject({
        state: 'NO_SHOW',
        arrived_at: null,
      });
    });

    it('skipping works for an arrived patient too, keeps their state and sends them to the back', async () => {
      const a = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: minutesAgo(20),
      });
      const b = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: minutesAgo(10),
      });
      await arrive(a);
      await arrive(b);
      const view = await skip(a);
      expect(view.state).toBe(QueueState.WAITING);
      expect((await entryOf(a)).arrived_at).not.toBeNull();
    });

    it('a patient already in consultation, or a finished visit, cannot be skipped', async () => {
      const a = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: now(),
      });
      await arrive(a);
      await ds.query(
        `UPDATE queue_entries SET state='IN_CONSULTATION' WHERE "appointmentId" = $1`,
        [a],
      );
      await expectAppError(skip(a), ErrorCode.CONFLICT);
      const done = await qAppt({
        status: AppointmentStatus.COMPLETED,
        start: now(),
      });
      await expectAppError(skip(done), ErrorCode.CONFLICT, 'NOT_SKIPPABLE');
    });

    it('checkout of a skipped, never-arrived patient whose consultation is still open issues the invoice and leaves their queue row alone', async () => {
      const id = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        total: 60,
        start: now(),
      });
      await skip(id);
      const before = await entryOf(id);
      await checkout.checkout(tenantId, reception, id, {
        payment: { method: 'cash', amount: 60 },
        idempotencyKey: 'q1',
      });
      expect(await entryOf(id)).toEqual(before);
      expect((await apptRow(id)).status).toBe('CONFIRMED');
    });

    it('the day-close sweep cancels an unarrived skipped row from a past day', async () => {
      const id = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: now(),
      });
      await skip(id);
      await ds.query(
        `UPDATE queue_entries SET business_date = '2020-01-01' WHERE "appointmentId" = $1`,
        [id],
      );
      await queue.closeUnresolvedEntries();
      expect((await entryOf(id)).state).toBe('CANCELLED');
    });

    it('another clinic cannot skip this visit (404)', async () => {
      const id = await qAppt({
        status: AppointmentStatus.CONFIRMED,
        start: now(),
      });
      await expectAppError(
        queue.markSkipped(otherTenantId, userId, id),
        ErrorCode.NOT_FOUND,
      );
    });
  });
});
