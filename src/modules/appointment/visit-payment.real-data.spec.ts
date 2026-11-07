/**
 * "Mark as paid" + Sales against REAL Postgres (no mocks of the database):
 * eligibility, server-side amount, idempotency, concurrency, tenant/branch
 * isolation, database backstops, and that Sales / Dashboard / Analytics all read
 * the same collected payments.
 *
 * Creates its own synthetic tenants and removes everything in `afterAll`.
 * Needs a migrated scratch DB (run via `DATABASE_URL`; never point it at
 * production) — `UQ_payments_counter_per_appointment` must exist.
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { VisitPaymentService } from './visit-payment.service';
import { ConsultationSalesService } from '../consultation-sales/consultation-sales.service';
import { AnalyticsAggregationService } from '../analytics/analytics-aggregation.service';
import { AdvancedAnalyticsService } from '../analytics/advanced-analytics.service';
import { todayInZone } from '../analytics/analytics.constants';
import { PERMISSION } from '../../rbac/rbac.constants';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { AppError, ErrorCode } from '../../common/errors';

import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { User } from '../../entities/Auth&RBAC/User';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Customer } from '../../entities/CRM/Customer';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { Payment } from '../../entities/Payments/Payment';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { Conversation } from '../../entities/Conversations/Conversation';
import { CustomerReview } from '../../entities/CRM/CustomerReview';
import { Service } from '../../entities/Services/Service';
import {
  AppointmentPaymentStatus,
  AppointmentSource,
  AppointmentStatus,
  TenantApprovalStatus,
} from '../../entities/enums';

jest.setTimeout(180_000);

const TZ = 'Asia/Riyadh'; // UTC+3, no DST

describe('Mark as paid + Sales — real Postgres', () => {
  let ds: DataSource;
  let pay: VisitPaymentService;
  let sales: ConsultationSalesService;
  let advanced: AdvancedAnalyticsService;
  const tenants: string[] = [];
  let tenantId: string;
  let otherTenantId: string;
  let br1: string;
  let br2: string;
  let docA: string;
  let docB: string;
  let customerId: string;
  let svcX: string;
  let svcY: string;
  let userId: string;
  const emitted: unknown[] = [];
  const audited: unknown[] = [];
  let allowedBranches: string[] | null = null; // null = unrestricted
  const suffix = randomUUID().slice(0, 8);

  const r = <T extends object>(e: new () => T) => ds.getRepository(e);

  const OWNER = () =>
    ({
      id: 'owner',
      tenantId,
      roles: [],
      permissions: [
        PERMISSION.ANALYTICS_DASHBOARD_READ,
        PERMISSION.ANALYTICS_REPORTS_READ,
      ],
    }) as unknown as AuthenticatedUser;

  const mkAppt = async (o: {
    status?: AppointmentStatus;
    total?: number | null;
    branch?: string;
    staff?: string;
    paymentStatus?: AppointmentPaymentStatus;
    services?: { id: string; price: number }[];
    completedAt?: string;
    source?: AppointmentSource;
  }): Promise<string> => {
    const start = new Date('2032-05-10T09:00:00Z');
    start.setUTCMinutes(start.getUTCMinutes() + Math.floor(Math.random() * 10_000) * 30);
    const a = await r(Appointment).save(
      r(Appointment).create({
        tenant: { id: tenantId } as Tenant,
        branch: { id: o.branch ?? br1 } as Branch,
        customer: { id: customerId } as Customer,
        staff: { id: o.staff ?? docA } as StaffProfile,
        start_at: start,
        end_at: new Date(start.getTime() + 30 * 60_000),
        status: o.status ?? AppointmentStatus.COMPLETED,
        payment_status: o.paymentStatus ?? AppointmentPaymentStatus.UNPAID,
        total_amount: o.total === null ? undefined : (o.total ?? 100),
        currency: 'SAR',
        source: o.source ?? AppointmentSource.PLATFORM,
        completed_at: new Date(o.completedAt ?? Date.now()),
      }),
    );
    for (const s of o.services ?? [{ id: svcX, price: o.total ?? 100 }]) {
      await r(AppointmentServiceEntity).save(
        r(AppointmentServiceEntity).create({
          tenant: { id: tenantId } as Tenant,
          appointment: { id: a.id } as Appointment,
          service: { id: s.id } as Service,
          price: s.price,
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

  const expectAppError = async (p: Promise<unknown>, code: ErrorCode, reason?: string) => {
    let err: unknown;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
    if (reason) expect(JSON.stringify((err as AppError).publicContext)).toContain(reason);
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    sales = new ConsultationSalesService(ds);
    pay = new VisitPaymentService(
      ds,
      {
        resolveCurrent: async () => ({}),
        isAllowed: (_s: unknown, branchId?: string) =>
          allowedBranches === null || (!!branchId && allowedBranches.includes(branchId)),
      } as never,
      { record: async (...a: unknown[]) => void audited.push(a) } as never,
      { emit: (...a: unknown[]) => void emitted.push(a) } as never,
    );

    const mkTenant = async (tag: string) => {
      const t = await r(Tenant).save(
        r(Tenant).create({
          name: `VP ${tag} ${suffix}`,
          slug: `vp-${tag}-${suffix}`,
          contact_email: `vp-${tag}-${suffix}@example.test`,
          approval_status: TenantApprovalStatus.APPROVED,
          is_active: true,
        }),
      );
      tenants.push(t.id);
      await r(TenantSetting).save(
        r(TenantSetting).create({ tenant: { id: t.id } as Tenant, currency: 'SAR' }),
      );
      return t.id;
    };
    tenantId = await mkTenant('main');
    otherTenantId = await mkTenant('other');

    const mkBranch = async (t: string, name: string) =>
      (await r(Branch).save(r(Branch).create({ tenant: { id: t } as Tenant, name, timezone: TZ }))).id;
    br1 = await mkBranch(tenantId, 'VP Branch 1');
    br2 = await mkBranch(tenantId, 'VP Branch 2');
    await mkBranch(otherTenantId, 'VP Other');

    const mkUser = (tag: string) =>
      r(User).save(
        r(User).create({
          tenant: { id: tenantId } as Tenant,
          email: `vp-${tag}-${suffix}@example.test`,
          full_name: `Dr ${tag}`,
          is_active: true,
        }),
      );
    const mkDoc = async (tag: string) =>
      (
        await r(StaffProfile).save(
          r(StaffProfile).create({
            user: { id: (await mkUser(tag)).id } as User,
            tenant: { id: tenantId } as Tenant,
            public_slug: `vp-doc-${tag}-${suffix}`,
          }),
        )
      ).id;
    docA = await mkDoc('alpha');
    docB = await mkDoc('beta');
    userId = (await mkUser('receptionist')).id;

    customerId = (
      await r(Customer).save(
        r(Customer).create({
          tenant: { id: tenantId } as Tenant,
          full_name: 'VP Patient',
          phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
          email: `vp-p-${suffix}@example.test`,
        }),
      )
    ).id;
    const mkSvc = async (name: string) =>
      (
        await r(Service).save(
          r(Service).create({
            tenant: { id: tenantId } as Tenant,
            name: `${name} ${suffix}`,
            public_slug: `vp-${name}-${suffix}`,
            duration_minutes: 30,
          }),
        )
      ).id;
    svcX = await mkSvc('Xray');
    svcY = await mkSvc('Yoga');

    const noCache = {
      wrap: (_t: string, _n: string, _k: string, p: () => Promise<unknown>) => p(),
    };
    advanced = new AdvancedAnalyticsService(
      new AnalyticsAggregationService(
        r(Branch),
        r(Appointment),
        r(Payment),
        r(Customer),
        r(AiMessage),
        r(Conversation),
        r(CustomerReview),
        r(AppointmentServiceEntity),
        r(StaffProfile),
        r(AppointmentCancellation),
        r(TenantSetting),
      ),
      { getMembershipBranchIds: async () => [] } as never,
      r(TenantSetting),
      noCache as never,
      sales,
    );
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
        'appointment_history',
        'appointment_services',
        'appointments',
        'services',
        'customers',
        'staff_profiles',
        'users',
        'branches',
      ]) {
        await ds.query(`DELETE FROM ${table} WHERE "tenantId" = $1`, [tid]);
      }
      await ds.query(`DELETE FROM tenant_settings WHERE "tenant_id" = $1`, [tid]);
      await ds.query(`DELETE FROM tenants WHERE id = $1`, [tid]);
    }
    await ds.destroy();
  });

  // ───────────────────────────── Eligibility ───────────────────────────── //

  it('refuses a visit that is not completed (409 VISIT_NOT_COMPLETED) and writes nothing', async () => {
    for (const status of [
      AppointmentStatus.CONFIRMED,
      AppointmentStatus.IN_PROGRESS,
      AppointmentStatus.CANCELLED,
      AppointmentStatus.NO_SHOW,
    ]) {
      const id = await mkAppt({ status });
      await expectAppError(pay.markPaid(tenantId, id, userId), ErrorCode.CONFLICT, 'VISIT_NOT_COMPLETED');
      expect(await payments(id)).toHaveLength(0);
    }
  });

  it('refuses an insured visit, a refunded visit and a visit with no fee', async () => {
    const insured = await mkAppt({ paymentStatus: AppointmentPaymentStatus.INSURANCE });
    await expectAppError(pay.markPaid(tenantId, insured, userId), ErrorCode.CONFLICT, 'VISIT_COVERED_BY_INSURANCE');
    const refunded = await mkAppt({ paymentStatus: AppointmentPaymentStatus.REFUNDED });
    await expectAppError(pay.markPaid(tenantId, refunded, userId), ErrorCode.CONFLICT, 'VISIT_ALREADY_REFUNDED');
    const free = await mkAppt({ total: 0 });
    await expectAppError(pay.markPaid(tenantId, free, userId), ErrorCode.UNPROCESSABLE_ENTITY, 'VISIT_HAS_NO_FEE');
    for (const id of [insured, refunded, free]) expect(await payments(id)).toHaveLength(0);
  });

  // ───────────────────────────── Recording ─────────────────────────────── //

  it('records ONE PAID counter payment from the server-side fee, and updates the visit', async () => {
    const id = await mkAppt({ total: 345.5 });
    const res = await pay.markPaid(tenantId, id, userId, { method: 'card', note: 'POS 4411' });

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
      idempotency_key: `counter:${id}`,
    });
    expect(Number(rows[0].amount)).toBe(345.5);
    expect(Number(rows[0].net_amount)).toBe(345.5);
    expect(rows[0].metadata).toMatchObject({ collectedByUserId: userId, source: 'counter', note: 'POS 4411' });

    const [appt] = await ds.query(`SELECT payment_status FROM appointments WHERE id = $1`, [id]);
    expect(appt.payment_status).toBe('PAID');
    const [tx] = await ds.query(`SELECT type, status, amount FROM transactions WHERE "paymentId" = $1`, [rows[0].id]);
    expect(tx).toMatchObject({ type: 'charge', status: 'paid' });
    const [hist] = await ds.query(`SELECT note FROM appointment_history WHERE "appointmentId" = $1`, [id]);
    expect(hist.note).toMatch(/collected at the clinic/i);
    expect(audited).toHaveLength(1);
    expect(emitted).toHaveLength(1);
  });

  it('the amount is the DATABASE fee even if the booking price changes later or a caller tries to pass one', async () => {
    const id = await mkAppt({ total: 120 });
    // A hostile extra field is not part of the contract: the service simply has no such parameter,
    // and the HTTP DTO rejects it (see the controller spec). The stored value wins.
    const res = await pay.markPaid(tenantId, id, userId, { amount: 1 } as never);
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
    await pay.markPaid(tenantId, id, userId);
    const rows = await payments(id);
    expect(rows.map((p: { status: string; gateway: string }) => `${p.gateway}:${p.status}`).sort()).toEqual([
      'counter:PAID',
      'tap:FAILED',
    ]);
  });

  it('a visit already paid online is answered idempotently — no counter row, no second sale', async () => {
    const id = await mkAppt({ total: 200, paymentStatus: AppointmentPaymentStatus.PAID });
    await ds.query(
      `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode","paid_at","gateway_payment_id")
       VALUES ($1,$2,200,'SAR','PAID','tap','BOOKING','PROVIDER', now(), $3)`,
      [tenantId, id, `chg_${randomUUID()}`],
    );
    const res = await pay.markPaid(tenantId, id, userId);
    expect(res.alreadyPaid).toBe(true);
    expect(await payments(id)).toHaveLength(1);
    expect(emitted).toHaveLength(0);
  });

  // ───────────────────── Idempotency & concurrency ──────────────────────── //

  it('repeated clicks create exactly one payment and report alreadyPaid', async () => {
    const id = await mkAppt({ total: 75 });
    const first = await pay.markPaid(tenantId, id, userId);
    const second = await pay.markPaid(tenantId, id, userId);
    const third = await pay.markPaid(tenantId, id, userId);
    expect([first.alreadyPaid, second.alreadyPaid, third.alreadyPaid]).toEqual([false, true, true]);
    expect(second.paymentId).toBe(first.paymentId);
    expect(await payments(id)).toHaveLength(1);
    expect(emitted).toHaveLength(1); // only the real write announces a sale
  });

  it('12 CONCURRENT confirmations (two users, same visit) produce exactly one payment', async () => {
    const id = await mkAppt({ total: 410 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => pay.markPaid(tenantId, id, i % 2 ? userId : randomUUID())),
    );
    expect(results.filter((x) => !x.alreadyPaid)).toHaveLength(1);
    expect(new Set(results.map((x) => x.paymentId)).size).toBe(1);
    const rows = await payments(id);
    expect(rows).toHaveLength(1);
    expect(await ds.query(`SELECT 1 FROM transactions WHERE "paymentId" = $1`, [rows[0].id])).toHaveLength(1);
  });

  it('the database itself refuses a second counter payment for a visit (index backstop)', async () => {
    const id = await mkAppt({ total: 60 });
    await pay.markPaid(tenantId, id, userId);
    await expect(
      ds.query(
        `INSERT INTO payments ("tenantId","appointmentId","amount","currency","status","gateway","purpose","settlement_mode","idempotency_key","paid_at")
         VALUES ($1,$2,60,'SAR','PAID','counter','BOOKING','NONE', $3, now())`,
        [tenantId, id, `other-key-${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  // ───────────────────────────── Isolation ─────────────────────────────── //

  it("another clinic's staff cannot pay this visit (404, nothing written)", async () => {
    const id = await mkAppt({ total: 100 });
    await expectAppError(pay.markPaid(otherTenantId, id, userId), ErrorCode.NOT_FOUND);
    expect(await payments(id)).toHaveLength(0);
  });

  it('a caller restricted to another branch gets 404 and nothing is written', async () => {
    const id = await mkAppt({ total: 100, branch: br2 });
    allowedBranches = [br1];
    await expectAppError(pay.markPaid(tenantId, id, userId), ErrorCode.NOT_FOUND);
    expect(await payments(id)).toHaveLength(0);
    allowedBranches = [br2];
    await expect(pay.markPaid(tenantId, id, userId)).resolves.toMatchObject({ alreadyPaid: false });
    allowedBranches = null;
  });

  // ─────────────────────── Sales = collected payments ───────────────────── //

  describe('sales figures', () => {
    // A quiet window nobody else writes to: 2033-03-01 .. 2033-03-31 (clinic-local, Asia/Riyadh).
    const WIN = { from: '2033-03-01', to: '2033-03-31' };
    const at = (iso: string, id: string) =>
      ds.query(`UPDATE payments SET paid_at = $1 WHERE "appointmentId" = $2`, [iso, id]);
    let paidX1: string;
    let paidX2: string;
    let paidMulti: string;
    let unpaid: string;
    let refundedPartly: string;
    let refundedFully: string;
    let onlyScheduled: string;

    beforeAll(async () => {
      // Doctor A / service X: 100 paid on the 2nd (local) and 200 on the 3rd.
      paidX1 = await mkAppt({ total: 100, staff: docA });
      paidX2 = await mkAppt({ total: 200, staff: docA, branch: br2, source: AppointmentSource.WHATSAPP_BOT });
      // Doctor B, two services: 90 = 30 X + 60 Y.
      paidMulti = await mkAppt({
        total: 90,
        staff: docB,
        services: [
          { id: svcX, price: 30 },
          { id: svcY, price: 60 },
        ],
      });
      await pay.markPaid(tenantId, paidX1, userId);
      await pay.markPaid(tenantId, paidX2, userId);
      await pay.markPaid(tenantId, paidMulti, userId);
      // 2 March 23:30 UTC == 3 March 02:30 Riyadh  ->  must land on the 3rd, local.
      await at('2033-03-02T10:00:00Z', paidX1);
      await at('2033-03-02T23:30:00Z', paidX2);
      await at('2033-03-10T08:00:00Z', paidMulti);

      // Completed but NEVER marked paid: not a sale.
      unpaid = await mkAppt({ total: 500, completedAt: '2033-03-05T09:00:00Z' });
      // Partly refunded 40 of 150: still holds 110.
      refundedPartly = await mkAppt({ total: 150 });
      await pay.markPaid(tenantId, refundedPartly, userId);
      await at('2033-03-12T08:00:00Z', refundedPartly);
      await ds.query(
        `UPDATE payments SET status='PARTIALLY_REFUNDED', refunded_amount=40 WHERE "appointmentId"=$1`,
        [refundedPartly],
      );
      // Fully refunded: holds nothing.
      refundedFully = await mkAppt({ total: 300 });
      await pay.markPaid(tenantId, refundedFully, userId);
      await at('2033-03-13T08:00:00Z', refundedFully);
      await ds.query(
        `UPDATE payments SET status='REFUNDED', refunded_amount=300 WHERE "appointmentId"=$1`,
        [refundedFully],
      );
      // Merely scheduled: not a sale, not unpaid-completed either.
      onlyScheduled = await mkAppt({ status: AppointmentStatus.CONFIRMED, total: 999 });
    });

    // paid: 100 + 200 + 90 + 110 = 500 over 4 consultations.
    const EXPECTED_TOTAL = 500;

    it('counts only collected payments: unpaid, fully-refunded and scheduled visits add nothing; a partial refund nets out', async () => {
      const t = await advanced.salesTrend(tenantId, OWNER(), WIN);
      expect(t.summary.totalSales).toBe(EXPECTED_TOTAL);
      expect(t.summary.consultations).toBe(4);
      expect(t.summary.averageSale).toBe(125);
      // The 500 completed-but-unpaid visit is reported as UNPAID, never as a sale.
      expect(t.summary.unpaid).toEqual({ amount: 500, visits: 1 });
      expect(unpaid && onlyScheduled).toBeTruthy();
    });

    it('buckets by the CLINIC-LOCAL day of payment (23:30 UTC on the 2nd is the 3rd in Riyadh)', async () => {
      const t = await advanced.salesTrend(tenantId, OWNER(), WIN);
      const byDay = Object.fromEntries(t.data.map((d: { date: string; sales: number }) => [d.date, d.sales]));
      expect(byDay['2033-03-02']).toBe(100);
      expect(byDay['2033-03-03']).toBe(200);
      expect(byDay['2033-03-10']).toBe(90);
      expect(byDay['2033-03-12']).toBe(110);
      expect(byDay['2033-03-13']).toBe(0);
      const monthly = await advanced.salesTrend(tenantId, OWNER(), { ...WIN, granularity: 'month' });
      expect(monthly.data).toEqual([{ date: '2033-03-01', sales: EXPECTED_TOTAL, consultations: 4 }]);
    });

    it('trend, breakdown (doctor, service) and branch/channel tables all add up to the same total', async () => {
      const t = await advanced.salesTrend(tenantId, OWNER(), WIN);
      const b = await advanced.salesBreakdown(tenantId, OWNER(), WIN);
      const sum = (rows: { sales: number }[]) => Math.round(rows.reduce((s, x) => s + x.sales, 0) * 100) / 100;

      expect(sum(t.data)).toBe(EXPECTED_TOTAL);
      expect(b.summary.totalSales).toBe(t.summary.totalSales);
      expect(b.summary.paidConsultations).toBe(t.summary.consultations);
      expect(b.summary.unpaid).toEqual(t.summary.unpaid);
      expect(sum(b.byDoctor)).toBe(EXPECTED_TOTAL);
      expect(sum(b.byService)).toBe(EXPECTED_TOTAL);

      const doctors = Object.fromEntries(b.byDoctor.map((d: { id: string | null; sales: number }) => [d.id as string, d.sales]));
      expect(doctors[docA]).toBe(410); // 100 + 200 + 110
      expect(doctors[docB]).toBe(90);
      const services = Object.fromEntries(b.byService.map((d: { id: string | null; sales: number }) => [d.id as string, d.sales]));
      expect(services[svcX]).toBe(440); // 100 + 200 + 110 + 30
      expect(services[svcY]).toBe(60); // the multi-service visit split by line price

      const win = { start: new Date('2033-02-28T21:00:00Z'), end: new Date('2033-03-31T20:59:59.999Z') };
      const byBranch = await sales.byBranch(tenantId, undefined, 'SAR', win);
      expect(byBranch.get(br1)?.sales).toBe(300);
      expect(byBranch.get(br2)?.sales).toBe(200);
      const byChannel = await sales.byChannel(tenantId, undefined, 'SAR', win);
      expect(byChannel.get('WHATSAPP_BOT')?.sales).toBe(200);
      expect(byChannel.get('PLATFORM')?.sales).toBe(300);
    });

    it('a branch filter narrows every figure the same way on both reports', async () => {
      const t = await advanced.salesTrend(tenantId, OWNER(), { ...WIN, branchId: br2 });
      const b = await advanced.salesBreakdown(tenantId, OWNER(), { ...WIN, branchId: br2 });
      expect(t.summary.totalSales).toBe(200);
      expect(b.summary.totalSales).toBe(200);
      expect(b.byDoctor).toHaveLength(1);
    });

    it('is tenant-isolated', async () => {
      const t = await advanced.salesTrend(otherTenantId, { ...OWNER(), tenantId: otherTenantId }, WIN);
      expect(t.summary.totalSales).toBe(0);
      expect(t.summary.unpaid.visits).toBe(0);
    });

    it('marking the unpaid visit paid moves it from "unpaid" into sales, exactly once', async () => {
      await pay.markPaid(tenantId, unpaid, userId);
      await pay.markPaid(tenantId, unpaid, userId); // repeat: no change
      await at('2033-03-20T08:00:00Z', unpaid);
      const t = await advanced.salesTrend(tenantId, OWNER(), WIN);
      expect(t.summary.totalSales).toBe(EXPECTED_TOTAL + 500);
      expect(t.summary.consultations).toBe(5);
      expect(t.summary.unpaid).toEqual({ amount: 0, visits: 0 });
    });

    it('the dashboard summary equals analytics for the same dates (today / this month)', async () => {
      const tz = await advanced.reportingTimezone(tenantId);
      const today = todayInZone(tz);
      const id = await mkAppt({ total: 70 });
      await pay.markPaid(tenantId, id, userId);

      const s = await advanced.salesSummary(tenantId, OWNER(), {});
      const first = `${today.slice(0, 7)}-01`;
      const month = await advanced.salesTrend(tenantId, OWNER(), { from: first, to: today });
      const day = await advanced.salesTrend(tenantId, OWNER(), { from: today, to: today });

      expect(s.today.sales).toBe(day.summary.totalSales);
      expect(s.today.paidConsultations).toBe(day.summary.consultations);
      expect(s.month.sales).toBe(month.summary.totalSales);
      expect(s.month.paidConsultations).toBe(month.summary.consultations);
      expect(s.month.unpaid).toEqual(month.summary.unpaid);
      expect(s.today.sales).toBeGreaterThanOrEqual(70);
      expect(s.week.sales).toBeGreaterThanOrEqual(s.today.sales);
      expect(s.month.sales).toBeGreaterThanOrEqual(s.week.sales);
    });
  });
});
