/**
 * Sales vs Revenue — the unified ledger end to end, on a REAL Postgres
 * (`SeedDataSource` / `DATABASE_URL`; run it on a scratch database).
 *
 * Proves the 2026-11-08 decisions:
 *  - D1  a sale is recognised once, when a visit is COMPLETED, at the price
 *        approved at booking (`appointments.total_amount` snapshot);
 *  - D4  Sales (value sold) ≠ Collected (money held); the payment method and
 *        status are attributes of a sale, never a second source of sales;
 *  - cash ("Mark as paid") and Tap give the SAME sales value;
 *  - the dashboard summary and the analytics breakdown/trend agree for the
 *    same window and branch; "collected" equals the Revenue rule;
 *  - history never moves when a price changes or an offer expires.
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { SeedDataSource } from '../../seed/data-source';
import { VisitCheckoutService } from '../appointment/visit-checkout.service';
import {
  ConsultationSalesService,
  recordSaleForCompletedVisit,
} from './consultation-sales.service';
import { AnalyticsAggregationService } from '../analytics/analytics-aggregation.service';
import { AdvancedAnalyticsService } from '../analytics/advanced-analytics.service';
import { todayInZone } from '../analytics/analytics.constants';
import { syncInvoiceBalance } from '../payments/invoice-collection';
import { PERMISSION } from '../../rbac/rbac.constants';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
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

const TZ = 'Asia/Riyadh';
// A quiet clinic-local window nobody else writes to.
const WIN = { from: '2034-04-01', to: '2034-04-30' };
const IN_WIN = (day: number, hhmm = '09:00') =>
  `2034-04-${String(day).padStart(2, '0')}T${hhmm}:00+03:00`;

describe('Sales ledger (D1/D4) — real Postgres', () => {
  let ds: DataSource;
  let pay: VisitCheckoutService;
  let sales: ConsultationSalesService;
  let advanced: AdvancedAnalyticsService;
  const tenants: string[] = [];
  let tenantId: string;
  let otherTenantId: string;
  let br1: string;
  let br2: string;
  let doc: string;
  let customerId: string;
  let svcA: string;
  let svcB: string;
  let userId: string;
  const suffix = randomUUID().slice(0, 8);
  const r = <T extends object>(e: new () => T) => ds.getRepository(e);

  const OWNER = (t = () => tenantId) =>
    ({
      id: 'owner',
      tenantId: t(),
      roles: [],
      permissions: [
        PERMISSION.ANALYTICS_DASHBOARD_READ,
        PERMISSION.ANALYTICS_REPORTS_READ,
      ],
    }) as unknown as AuthenticatedUser;

  /** A visit with service lines, COMPLETED at `completedAt`, then put through the real sale writer. */
  const completeVisit = async (o: {
    total: number;
    lines?: { id: string; price: number; original?: number }[];
    branch?: string;
    completedAt?: string;
    status?: AppointmentStatus;
    paymentStatus?: AppointmentPaymentStatus;
    tenant?: string;
  }): Promise<string> => {
    const tid = o.tenant ?? tenantId;
    const start = new Date('2034-04-01T06:00:00Z');
    start.setUTCMinutes(
      start.getUTCMinutes() + Math.floor(Math.random() * 20_000) * 30,
    );
    const a = await r(Appointment).save(
      r(Appointment).create({
        tenant: { id: tid } as Tenant,
        branch: { id: o.branch ?? br1 } as Branch,
        customer: { id: customerId } as Customer,
        staff: { id: doc } as StaffProfile,
        start_at: start,
        end_at: new Date(start.getTime() + 30 * 60_000),
        status: o.status ?? AppointmentStatus.COMPLETED,
        payment_status: o.paymentStatus ?? AppointmentPaymentStatus.UNPAID,
        total_amount: o.total,
        currency: 'SAR',
        source: AppointmentSource.PLATFORM,
        completed_at: new Date(o.completedAt ?? IN_WIN(5)),
      }),
    );
    for (const l of o.lines ?? [{ id: svcA, price: o.total }]) {
      await r(AppointmentServiceEntity).save(
        r(AppointmentServiceEntity).create({
          tenant: { id: tid } as Tenant,
          appointment: { id: a.id } as Appointment,
          service: { id: l.id } as Service,
          price: l.price,
          original_price: l.original ?? l.price,
          duration_minutes: 30,
        }),
      );
    }
    await recordSaleForCompletedVisit(ds, tid, a.id, userId);
    return a.id;
  };

  /** An online (Tap) payment row as the webhook leaves it. */
  const tapPayment = async (
    appointmentId: string,
    amount: number,
    status: 'PAID' | 'FAILED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'PENDING',
    o: { refunded?: number; paidAt?: string } = {},
  ) => {
    const paidAt =
      status === 'FAILED' || status === 'PENDING'
        ? null
        : (o.paidAt ?? IN_WIN(5, '10:00'));
    const [row] = await ds.query(
      `INSERT INTO payments ("tenantId","branchId","appointmentId","customerId","amount","currency","status",
          "gateway","gateway_payment_id","gateway_fee","platform_fee","net_amount","purpose","refunded_amount","paid_at")
       VALUES ($1,$2,$3,$4,$5,'SAR',$6,'tap',$7,0,0,$5,'BOOKING',$8,$9) RETURNING id`,
      [
        tenantId,
        br1,
        appointmentId,
        customerId,
        amount,
        status,
        `chg_${randomUUID()}`,
        o.refunded ?? 0,
        paidAt,
      ],
    );
    // Spec 018 (Q1): a refund is a money event dated by when it COMPLETED, read from `refunds`
    // (the truth `refunded_amount` mirrors). It completes at the payment's own instant here.
    if ((o.refunded ?? 0) > 0 && paidAt) await refundRow(row.id, o.refunded!, paidAt);
    return row;
  };

  const refundRow = (paymentId: string, amount: number, at: string) =>
    ds.query(
      `INSERT INTO refunds ("tenantId","paymentId", amount, status, created_at, completed_at)
       VALUES ($1,$2,$3,'SUCCEEDED',$4::timestamptz,$4::timestamptz)`,
      [tenantId, paymentId, amount, at],
    );

  const counterPaid = async (appointmentId: string, paidAt: string) => {
    await pay.markPaid(tenantId, appointmentId, userId);
    await ds.query(
      `UPDATE payments SET paid_at = $1 WHERE "appointmentId" = $2 AND gateway = 'counter'`,
      [paidAt, appointmentId],
    );
  };

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    sales = new ConsultationSalesService(ds);
    pay = new VisitCheckoutService(
      ds,
      { resolveCurrent: async () => ({}), isAllowed: () => true } as never,
      { record: async () => undefined } as never,
      { emit: () => undefined } as never,
      { enqueueAnalyticsInvoiceDocument: async () => undefined } as never,
      { incrementIfWithinLimit: async () => ({ applied: true }), increment: async () => undefined } as never,
    );
    const mkTenant = async (tag: string) => {
      const t = await r(Tenant).save(
        r(Tenant).create({
          name: `SL ${tag} ${suffix}`,
          slug: `sl-${tag}-${suffix}`,
          contact_email: `sl-${tag}-${suffix}@example.test`,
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
          r(Branch).create({ tenant: { id: t } as Tenant, name, timezone: TZ }),
        )
      ).id;
    br1 = await mkBranch(tenantId, 'SL Branch 1');
    br2 = await mkBranch(tenantId, 'SL Branch 2');
    await mkBranch(otherTenantId, 'SL Other');
    const user = await r(User).save(
      r(User).create({
        tenant: { id: tenantId } as Tenant,
        email: `sl-doc-${suffix}@example.test`,
        full_name: 'Dr SL',
        is_active: true,
      }),
    );
    userId = user.id;
    doc = (
      await r(StaffProfile).save(
        r(StaffProfile).create({
          user: { id: user.id } as User,
          tenant: { id: tenantId } as Tenant,
          public_slug: `sl-doc-${suffix}`,
        }),
      )
    ).id;
    customerId = (
      await r(Customer).save(
        r(Customer).create({
          tenant: { id: tenantId } as Tenant,
          full_name: 'SL Patient',
          phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
        }),
      )
    ).id;
    const mkSvc = async (name: string, base: number) =>
      (
        await r(Service).save(
          r(Service).create({
            tenant: { id: tenantId } as Tenant,
            name: `${name} ${suffix}`,
            public_slug: `sl-${name}-${suffix}`,
            duration_minutes: 30,
            base_price: base,
          }),
        )
      ).id;
    svcA = await mkSvc('alpha', 500);
    svcB = await mkSvc('beta', 60);

    const noCache = {
      wrap: (_t: string, _n: string, _k: string, p: () => Promise<unknown>) =>
        p(),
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

  afterAll(async () => {
    for (const tid of [...tenants].reverse()) {
      const qr = ds.createQueryRunner();
      await qr.query(`SET session_replication_role = 'replica'`);
      await qr.query(`DELETE FROM transactions WHERE "tenantId" = $1`, [tid]);
      await qr.release();
      for (const table of [
        'consultation_sales',
        'refunds',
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
      await ds.query(`DELETE FROM tenant_settings WHERE "tenant_id" = $1`, [
        tid,
      ]);
      await ds.query(`DELETE FROM tenants WHERE id = $1`, [tid]);
    }
    await ds.destroy();
  });

  // ─────────────────────────── scenario fixtures ─────────────────────────── //
  // Same service, same price, same day — once in cash, once via Tap.
  let cashSale: string;
  let tapSale: string;
  let offerUnpaid: string; // sold at an offer price 400 (original 500), unpaid
  let tapPartlyRefunded: string; // 400 paid via Tap, 200 refunded back -> 200 held
  let failedThenPaid: string; // a failed Tap attempt, then a successful retry
  let failedOnly: string; // only a failed attempt -> unpaid
  let fullyRefunded: string;
  let multiService: string; // 30 (B) + 60 (B) … lines by service
  let branch2Sale: string;

  beforeAll(async () => {
    cashSale = await completeVisit({ total: 100, completedAt: IN_WIN(3) });
    await counterPaid(cashSale, IN_WIN(3, '10:00'));

    tapSale = await completeVisit({
      total: 100,
      completedAt: IN_WIN(3, '11:00'),
    });
    await tapPayment(tapSale, 100, 'PAID', { paidAt: IN_WIN(1) }); // prepaid two days before the visit

    offerUnpaid = await completeVisit({
      total: 400,
      lines: [{ id: svcA, price: 400, original: 500 }],
      completedAt: IN_WIN(6),
    });

    tapPartlyRefunded = await completeVisit({
      total: 400,
      completedAt: IN_WIN(7),
    });
    await tapPayment(tapPartlyRefunded, 400, 'PARTIALLY_REFUNDED', {
      refunded: 200,
      paidAt: IN_WIN(7),
    });

    failedThenPaid = await completeVisit({ total: 80, completedAt: IN_WIN(8) });
    await tapPayment(failedThenPaid, 80, 'FAILED');
    await tapPayment(failedThenPaid, 80, 'PAID', { paidAt: IN_WIN(8) });

    failedOnly = await completeVisit({ total: 70, completedAt: IN_WIN(9) });
    await tapPayment(failedOnly, 70, 'FAILED');

    fullyRefunded = await completeVisit({
      total: 300,
      completedAt: IN_WIN(10),
    });
    await counterPaid(fullyRefunded, IN_WIN(10, '10:00'));
    const [refundedPay] = await ds.query(
      `UPDATE payments SET status='REFUNDED', refunded_amount=300 WHERE "appointmentId"=$1 RETURNING id`,
      [fullyRefunded],
    );
    await refundRow(refundedPay[0]?.id ?? refundedPay.id, 300, IN_WIN(10, '10:00'));

    multiService = await completeVisit({
      total: 90,
      lines: [
        { id: svcA, price: 30 },
        { id: svcB, price: 60 },
      ],
      completedAt: IN_WIN(11),
    });
    await counterPaid(multiService, IN_WIN(11, '10:00'));

    branch2Sale = await completeVisit({
      total: 250,
      branch: br2,
      completedAt: IN_WIN(12),
    });
    await counterPaid(branch2Sale, IN_WIN(12, '10:00'));

    // The fixture writes Tap / refund rows directly, as the webhook does; the webhook then
    // re-syncs the invoice (spec 018). Do the same so the stored status is the truth.
    for (const tid of [tenantId]) {
      const invs: { id: string }[] = await ds.query(
        `SELECT id FROM invoices WHERE "tenantId" = $1`,
        [tid],
      );
      for (const { id } of invs)
        await ds.transaction((m) => syncInvoiceBalance(m, tid, id));
    }
  });

  // 100 + 100 + 400 + 400 + 80 + 70 + 300 + 90 + 250
  const TOTAL_SALES = 1790;
  // held: cash 100 + tap 100 + 200 + 80 + 0 + 0 + 90 + 250
  const COLLECTED = 820;

  it('records exactly one sale per completed visit at the booking snapshot (offer price kept, original stored)', async () => {
    const [row] = await ds.query(
      `SELECT amount, original_amount, source FROM consultation_sales WHERE "appointmentId" = $1`,
      [offerUnpaid],
    );
    expect(Number(row.amount)).toBe(400);
    expect(Number(row.original_amount)).toBe(500);
    expect(row.source).toBe('CONSULTATION_COMPLETED');

    // a retry / duplicate completion adds nothing
    expect(
      await recordSaleForCompletedVisit(ds, tenantId, offerUnpaid, userId),
    ).toBe(false);
    const [{ n }] = await ds.query(
      `SELECT COUNT(*)::int AS n FROM consultation_sales WHERE "appointmentId" = $1`,
      [offerUnpaid],
    );
    expect(n).toBe(1);
  });

  it('a cancelled or not-completed visit, or one with no value, is never a sale', async () => {
    const cancelled = await completeVisit({
      total: 999,
      status: AppointmentStatus.CANCELLED,
    });
    const scheduled = await completeVisit({
      total: 999,
      status: AppointmentStatus.CONFIRMED,
    });
    const free = await completeVisit({ total: 0 });
    const rows = await ds.query(
      `SELECT 1 FROM consultation_sales WHERE "appointmentId" = ANY($1::uuid[])`,
      [[cancelled, scheduled, free]],
    );
    expect(rows).toHaveLength(0);
  });

  it('sales are the value sold; collected is the money held — never mixed', async () => {
    const t = await advanced.salesTrend(tenantId, OWNER(), WIN);
    expect(t.summary.totalSales).toBe(TOTAL_SALES);
    expect(t.summary.consultations).toBe(9);
    expect(t.summary.salesCount).toBe(9);
    // Collected is dated by payment: the Tap prepayment on Apr 1 is in the window too.
    expect(t.summary.collected).toBe(COLLECTED);
    // Remaining balance: 400 (offer, unpaid) + 200 (partly refunded) + 70 (failed only) + 300 (refunded)
    expect(t.summary.unpaid).toEqual({ amount: 970, visits: 4 });
  });

  it('cash and Tap sales of the same service at the same price are the same sales value', async () => {
    const b = await advanced.salesBreakdown(tenantId, OWNER(), {
      from: '2034-04-03',
      to: '2034-04-03',
    });
    expect(b.summary.totalSales).toBe(200);
    const byMethod = Object.fromEntries(
      b.byPaymentMethod.map((m: { key: string; sales: number }) => [
        m.key,
        m.sales,
      ]),
    );
    expect(byMethod).toEqual({ 'counter:cash': 100, tap: 100 });
    // The sale is dated by completion, NOT by the Tap prepayment two days earlier.
    const t = await advanced.salesTrend(tenantId, OWNER(), {
      from: '2034-04-01',
      to: '2034-04-01',
    });
    expect(t.summary.totalSales).toBe(0);
  });

  it('sales by payment method and by payment status add up to total sales', async () => {
    const b = await advanced.salesBreakdown(tenantId, OWNER(), WIN);
    const sum = (rows: { sales: number }[]) =>
      Math.round(rows.reduce((s, x) => s + x.sales, 0) * 100) / 100;
    expect(sum(b.byPaymentMethod)).toBe(TOTAL_SALES);
    expect(sum(b.byPaymentStatus)).toBe(TOTAL_SALES);
    expect(sum(b.byDoctor)).toBe(TOTAL_SALES);
    expect(sum(b.byService)).toBe(TOTAL_SALES);

    const status = Object.fromEntries(
      b.byPaymentStatus.map((m: { key: string; sales: number }) => [
        m.key,
        m.sales,
      ]),
    );
    expect(status).toEqual({
      PAID: 100 + 100 + 80 + 90 + 250, // cash, tap, retry-after-failure, multi, branch 2
      REFUNDED: 400 + 300, // partly and fully refunded
      UNPAID: 400 + 70, // offer unpaid, failed-only
    });
    const method = Object.fromEntries(
      b.byPaymentMethod.map((m: { key: string; sales: number }) => [
        m.key,
        m.sales,
      ]),
    );
    expect(method).toEqual({
      'counter:cash': 100 + 300 + 90 + 250,
      tap: 100 + 400 + 80,
      unpaid: 400 + 70,
    });
    // a failed attempt + successful retry is ONE fully-paid sale
    expect(b.summary.paidConsultations).toBe(5);
    // the multi-service visit is split by line price
    const svc = Object.fromEntries(
      b.byService.map((s: { id: string | null; sales: number }) => [
        s.id as string,
        s.sales,
      ]),
    );
    expect(svc[svcB]).toBe(60);
  });

  it('history never moves: a later price change or an expired offer leaves the recorded sales intact', async () => {
    const before = await advanced.salesTrend(tenantId, OWNER(), WIN);
    await ds.query(
      `UPDATE services SET base_price = 999, promo_price = 450, promo_starts_at = now() - interval '2 days',
              promo_ends_at = now() - interval '1 day' WHERE id = $1`,
      [svcA],
    );
    const after = await advanced.salesTrend(tenantId, OWNER(), WIN);
    expect(after.summary.totalSales).toBe(before.summary.totalSales);
    const [row] = await ds.query(
      `SELECT amount FROM consultation_sales WHERE "appointmentId"=$1`,
      [offerUnpaid],
    );
    expect(Number(row.amount)).toBe(400);
  });

  it('collected equals the Revenue rule (Overview / revenue trend) for the same window', async () => {
    const t = await advanced.salesTrend(tenantId, OWNER(), WIN);
    const rev = await advanced.revenueTrend(tenantId, OWNER(), WIN);
    const revenue =
      Math.round(
        ((rev as { data?: { revenue: number }[] }).data ?? []).reduce(
          (s, d) => s + d.revenue,
          0,
        ) * 100,
      ) / 100;
    expect(revenue).toBe(t.summary.collected);
  });

  it('dashboard summary equals analytics for the same dates and the same branch filter', async () => {
    const tz = await advanced.reportingTimezone(tenantId);
    const today = todayInZone(tz);
    const now = new Date().toISOString();
    const v1 = await completeVisit({ total: 120, completedAt: now });
    await counterPaid(v1, now);
    const v2 = await completeVisit({
      total: 130,
      completedAt: now,
      branch: br2,
    });
    await tapPayment(v2, 130, 'PAID', { paidAt: now });

    const first = `${today.slice(0, 7)}-01`;
    for (const branchId of [undefined, br1, br2]) {
      const s = await advanced.salesSummary(tenantId, OWNER(), { branchId });
      const day = await advanced.salesTrend(tenantId, OWNER(), {
        from: today,
        to: today,
        branchId,
      });
      const month = await advanced.salesBreakdown(tenantId, OWNER(), {
        from: first,
        to: today,
        branchId,
      });
      expect(s.today.sales).toBe(day.summary.totalSales);
      expect(s.today.salesCount).toBe(day.summary.consultations);
      expect(s.today.collected).toBe(day.summary.collected);
      expect(s.month.sales).toBe(month.summary.totalSales);
      expect(s.month.salesCount).toBe(month.summary.salesCount);
      expect(s.month.paidConsultations).toBe(month.summary.paidConsultations);
      expect(s.month.unpaid).toEqual(month.summary.unpaid);
    }
    const all = await advanced.salesSummary(tenantId, OWNER(), {});
    const b1 = await advanced.salesSummary(tenantId, OWNER(), {
      branchId: br1,
    });
    const b2 = await advanced.salesSummary(tenantId, OWNER(), {
      branchId: br2,
    });
    expect(all.today.sales).toBe(b1.today.sales + b2.today.sales);
  });

  it('is tenant-isolated (another clinic sees none of these sales or payments)', async () => {
    const t = await advanced.salesTrend(
      otherTenantId,
      OWNER(() => otherTenantId),
      WIN,
    );
    expect(t.summary.totalSales).toBe(0);
    expect(t.summary.collected).toBe(0);
    expect(t.summary.unpaid.visits).toBe(0);
    // and the writer cannot attach one tenant's visit to another tenant
    expect(
      await recordSaleForCompletedVisit(ds, otherTenantId, cashSale, userId),
    ).toBe(false);
  });

  it('cash "Mark as paid" twice is still one payment and one sale', async () => {
    await pay.markPaid(tenantId, cashSale, userId);
    const pays = await ds.query(
      `SELECT 1 FROM payments WHERE "appointmentId"=$1`,
      [cashSale],
    );
    const sold = await ds.query(
      `SELECT 1 FROM consultation_sales WHERE "appointmentId"=$1`,
      [cashSale],
    );
    expect(pays).toHaveLength(1);
    expect(sold).toHaveLength(1);
    expect([
      tapSale,
      failedThenPaid,
      failedOnly,
      fullyRefunded,
      multiService,
      branch2Sale,
      tapPartlyRefunded,
    ]).toHaveLength(7);
  });
});
