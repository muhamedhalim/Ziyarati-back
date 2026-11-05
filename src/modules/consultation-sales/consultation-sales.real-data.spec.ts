/**
 * Sales ledger against REAL Postgres (no mocks): exactly-once recognition,
 * concurrency, rollback, tenant isolation, clinic-local bucketing, aggregation
 * agreement, and independence from payments.
 *
 * Creates its own synthetic tenants and removes everything in `afterAll`.
 * Needs a schema that already has `consultation_sales` (run against a migrated
 * or synchronized scratch DB via `DATABASE_URL`; never point it at production).
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { SeedDataSource } from '../../seed/data-source';
import { ConsultationSalesService } from './consultation-sales.service';
import { AnalyticsAggregationService } from '../analytics/analytics-aggregation.service';
import { AdvancedAnalyticsService } from '../analytics/advanced-analytics.service';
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
  PaymentStatus,
  TenantApprovalStatus,
} from '../../entities/enums';

jest.setTimeout(120_000);

describe('ConsultationSalesService — real Postgres', () => {
  let ds: DataSource;
  let sales: ConsultationSalesService;
  let advanced: AdvancedAnalyticsService;
  const tenants: string[] = [];
  let tenantId: string;
  let otherTenantId: string;
  let br1: string;
  let br2: string;
  let otherBranch: string;
  let staffId: string;
  let customerId: string;
  let serviceId: string;
  let ownerUserId: string;
  let receptionistUserId: string;
  const suffix = randomUUID().slice(0, 8);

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

  const r = <T extends object>(e: new () => T) => ds.getRepository(e);

  /** Riyadh is UTC+3, no DST — a fixed offset that makes bucketing assertions exact. */
  const TZ = 'Asia/Riyadh';

  const mkAppt = async (opts: {
    branch?: string;
    start: string; // ISO
    status?: AppointmentStatus;
    total?: number | null;
    source?: AppointmentSource;
    tenant?: string;
    withService?: boolean;
  }): Promise<string> => {
    const t = opts.tenant ?? tenantId;
    const start = new Date(opts.start);
    const a = await r(Appointment).save(
      r(Appointment).create({
        tenant: { id: t } as Tenant,
        branch: { id: opts.branch ?? br1 } as Branch,
        customer: { id: customerId } as Customer,
        staff: { id: staffId } as StaffProfile,
        start_at: start,
        end_at: new Date(start.getTime() + 30 * 60_000),
        status: opts.status ?? AppointmentStatus.CONFIRMED,
        payment_status: AppointmentPaymentStatus.UNPAID,
        total_amount: opts.total === null ? undefined : (opts.total ?? 100),
        currency: 'SAR',
        source: opts.source ?? AppointmentSource.PLATFORM,
      }),
    );
    if (opts.withService !== false && t === tenantId) {
      await r(AppointmentServiceEntity).save(
        r(AppointmentServiceEntity).create({
          tenant: { id: t } as Tenant,
          appointment: { id: a.id } as Appointment,
          service: { id: serviceId } as Service,
          price: opts.total ?? 100,
          duration_minutes: 30,
        }),
      );
    }
    return a.id;
  };

  /** One "Start" as the appointment service performs it: inside a transaction. */
  const start = (
    appointmentId: string,
    t = tenantId,
    by: string | null = ownerUserId,
  ) =>
    ds.transaction((m) =>
      sales.recordConsultationStart(m, t, appointmentId, by),
    );

  const count = async (appointmentId?: string) =>
    Number(
      (
        await ds.query(
          `SELECT COUNT(*)::int n FROM consultation_sales WHERE "tenantId" = $1 ${
            appointmentId ? `AND "appointmentId" = '${appointmentId}'` : ''
          }`,
          [tenantId],
        )
      )[0].n,
    );

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    sales = new ConsultationSalesService(ds);

    const mkTenant = async (tag: string) => {
      const t = await r(Tenant).save(
        r(Tenant).create({
          name: `Sales ${tag} ${suffix}`,
          slug: `sales-${tag}-${suffix}`,
          contact_email: `sales-${tag}-${suffix}@example.test`,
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
    br1 = await mkBranch(tenantId, 'Sales Branch 1');
    br2 = await mkBranch(tenantId, 'Sales Branch 2');
    otherBranch = await mkBranch(otherTenantId, 'Other Branch');

    const mkUser = (t: string, tag: string) =>
      r(User).save(
        r(User).create({
          tenant: { id: t } as Tenant,
          email: `sales-${tag}-${suffix}@example.test`,
          full_name: tag,
          is_active: true,
        }),
      );
    const staffUser = await mkUser(tenantId, 'doctor');
    staffId = (
      await r(StaffProfile).save(
        r(StaffProfile).create({
          user: { id: staffUser.id } as User,
          tenant: { id: tenantId } as Tenant,
          public_slug: `sales-doc-${suffix}`,
        }),
      )
    ).id;
    ownerUserId = (await mkUser(tenantId, 'owner')).id;
    receptionistUserId = (await mkUser(tenantId, 'receptionist')).id;

    customerId = (
      await r(Customer).save(
        r(Customer).create({
          tenant: { id: tenantId } as Tenant,
          full_name: 'Sales Patient',
          phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
          email: `sales-p-${suffix}@example.test`,
        }),
      )
    ).id;
    serviceId = (
      await r(Service).save(
        r(Service).create({
          tenant: { id: tenantId } as Tenant,
          name: 'Sales Svc',
          public_slug: `sales-svc-${suffix}`,
          duration_minutes: 30,
        }),
      )
    ).id;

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
    // The foreign-clinic fixture reuses this clinic's patient/doctor, so remove it first.
    for (const tid of [...tenants].reverse()) {
      for (const table of [
        'consultation_sales',
        'payments',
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

  // ───────────────────────────── Recognition rules ──────────────────────────── //

  it('a booking that has not started (created / confirmed) has no sale', async () => {
    await mkAppt({
      start: '2032-04-01T09:00:00Z',
      status: AppointmentStatus.PENDING_PAYMENT,
    });
    await mkAppt({
      start: '2032-04-01T10:00:00Z',
      status: AppointmentStatus.CONFIRMED,
    });
    expect(await count()).toBe(0);
  });

  it('records exactly one row at start, from the SERVER price snapshot, with who/when/where', async () => {
    const id = await mkAppt({
      start: '2032-04-02T09:00:00Z',
      total: 250.5,
      branch: br2,
    });
    expect(await start(id)).toBe(true);
    const [row] = await ds.query(
      `SELECT * FROM consultation_sales WHERE "appointmentId" = $1`,
      [id],
    );
    expect(Number(row.amount)).toBe(250.5);
    expect(row.currency).toBe('SAR');
    expect(row.tenantId).toBe(tenantId);
    expect(row.branchId).toBe(br2);
    expect(row.staff_id).toBe(staffId);
    expect(row.service_id).toBe(serviceId); // exactly one service on the booking
    expect(row.source).toBe('CONSULTATION_STARTED');
    expect(row.source_channel).toBe('PLATFORM');
    expect(row.recognized_by_user_id).toBe(ownerUserId);
    expect(row.backfilled).toBe(false);
    expect(
      Math.abs(Date.now() - new Date(row.recognized_at).getTime()),
    ).toBeLessThan(60_000);
  });

  it('a receptionist start records the same way (actor stored)', async () => {
    const id = await mkAppt({ start: '2032-04-02T11:00:00Z', total: 80 });
    expect(await start(id, tenantId, receptionistUserId)).toBe(true);
    const [row] = await ds.query(
      `SELECT recognized_by_user_id FROM consultation_sales WHERE "appointmentId" = $1`,
      [id],
    );
    expect(row.recognized_by_user_id).toBe(receptionistUserId);
  });

  it('a repeated start (retry / double click / reload) does not add a second row', async () => {
    const id = await mkAppt({ start: '2032-04-03T09:00:00Z', total: 60 });
    expect(await start(id)).toBe(true);
    expect(await start(id)).toBe(false);
    expect(await start(id, tenantId, receptionistUserId)).toBe(false);
    expect(await count(id)).toBe(1);
    // The first writer's values stand.
    const [row] = await ds.query(
      `SELECT recognized_by_user_id FROM consultation_sales WHERE "appointmentId" = $1`,
      [id],
    );
    expect(row.recognized_by_user_id).toBe(ownerUserId);
  });

  it('N simultaneous starts of one booking (owner + receptionist + retries) yield exactly one row', async () => {
    const id = await mkAppt({ start: '2032-04-03T10:00:00Z', total: 300 });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        start(id, tenantId, i % 2 ? ownerUserId : receptionistUserId),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await count(id)).toBe(1);
  });

  it('a failure after the sale write rolls the sale back (all-or-nothing)', async () => {
    const id = await mkAppt({ start: '2032-04-03T11:00:00Z', total: 90 });
    await expect(
      ds.transaction(async (m) => {
        await sales.recordConsultationStart(m, tenantId, id, ownerUserId);
        throw new Error('status change failed');
      }),
    ).rejects.toThrow('status change failed');
    expect(await count(id)).toBe(0);
    // …and a clean retry then succeeds exactly once.
    expect(await start(id)).toBe(true);
    expect(await count(id)).toBe(1);
  });

  it('a ledger write failure surfaces as an error (so the status transaction rolls back)', async () => {
    await expect(
      ds.transaction((m) =>
        // not a uuid -> the INSERT … SELECT errors
        sales.recordConsultationStart(m, tenantId, 'not-a-uuid', ownerUserId),
      ),
    ).rejects.toBeDefined();
  });

  it('a missing price records 0 (the consultation still counts) and never throws', async () => {
    const id = await mkAppt({
      start: '2032-04-04T09:00:00Z',
      total: null,
      withService: false,
    });
    expect(await start(id)).toBe(true);
    const [row] = await ds.query(
      `SELECT amount, service_id FROM consultation_sales WHERE "appointmentId" = $1`,
      [id],
    );
    expect(Number(row.amount)).toBe(0);
    expect(row.service_id).toBeNull();
  });

  it('refuses to record another clinic’s appointment (tenant taken from the caller, never the row)', async () => {
    const foreign = await mkAppt({
      tenant: otherTenantId,
      branch: otherBranch,
      start: '2032-04-04T10:00:00Z',
    });
    expect(await start(foreign, tenantId)).toBe(false);
    expect(
      Number(
        (
          await ds.query(
            `SELECT COUNT(*)::int n FROM consultation_sales WHERE "appointmentId" = $1`,
            [foreign],
          )
        )[0].n,
      ),
    ).toBe(0);
  });

  // ───────────────────────── Reads: bucketing + aggregation ─────────────────────── //

  describe('Sales Trend', () => {
    const RANGE = { from: '2032-06-01', to: '2032-06-30' };
    // The appointment's own start is irrelevant to Sales (only the recognised
    // instant counts), so each gets its own far-away hour: the doctor can't
    // overlap himself, and the test proves bucketing ignores `start_at`.
    let slot = 0;
    const sale = async (
      iso: string,
      total: number,
      branch = br1,
      source = AppointmentSource.PLATFORM,
    ) => {
      const id = await mkAppt({
        start: new Date(Date.UTC(2033, 0, 1, slot++)).toISOString(),
        total,
        branch,
        source,
      });
      // record, then pin the recognised instant (the writer uses now()).
      await start(id);
      await ds.query(
        `UPDATE consultation_sales SET recognized_at = $2 WHERE "appointmentId" = $1`,
        [id, iso],
      );
      return id;
    };

    beforeAll(async () => {
      // Riyadh is UTC+3: 21:30Z on 1 June is 00:30 on 2 June LOCAL.
      await sale('2032-06-01T20:59:59Z', 100); // 1 June 23:59:59 local  -> day 06-01
      await sale('2032-06-01T21:00:00Z', 200); // 2 June 00:00:00 local  -> day 06-02
      await sale('2032-06-02T10:00:00Z', 50, br2, AppointmentSource.MANUAL); // 06-02
      await sale('2032-06-08T10:00:00Z', 400); // Tuesday of ISO week starting 06-07 (Mon)
      await sale('2032-06-30T20:59:59Z', 25); // last instant of the range (local)
      await sale('2032-07-01T00:00:00Z', 999); // outside the range
      // another clinic with heavy activity on the same days must never leak
      const foreign = await mkAppt({
        tenant: otherTenantId,
        branch: otherBranch,
        start: '2032-06-02T12:00:00Z',
        total: 5000,
      });
      await ds.query(
        `INSERT INTO consultation_sales ("tenantId","branchId","appointmentId",amount,currency,source_channel,recognized_at)
         VALUES ($1,$2,$3,5000,'SAR','PLATFORM',$4)`,
        [otherTenantId, otherBranch, foreign, '2032-06-02T10:00:00Z'],
      );
    });

    it('daily buckets use the CLINIC-LOCAL day (not UTC), zero-fill quiet days', async () => {
      const out = await advanced.salesTrend(tenantId, OWNER(), RANGE);
      if (out.empty) throw new Error('expected data');
      const byDay = Object.fromEntries(out.data.map((d) => [d.date, d.sales]));
      expect(byDay['2032-06-01']).toBe(100);
      expect(byDay['2032-06-02']).toBe(250); // 200 (00:00 local) + 50
      expect(byDay['2032-06-03']).toBe(0);
      expect(byDay['2032-06-08']).toBe(400);
      expect(byDay['2032-06-30']).toBe(25);
      expect(out.data).toHaveLength(30);
      expect(out.timezone).toBe(TZ);
    });

    it('total = sum of buckets = sum of branch rows (day, week and month all agree)', async () => {
      for (const granularity of ['day', 'week', 'month'] as const) {
        const out = await advanced.salesTrend(tenantId, OWNER(), {
          ...RANGE,
          granularity,
        });
        if (out.empty) throw new Error('expected data');
        const total = out.data.reduce((s, d) => s + d.sales, 0);
        expect(total).toBe(775); // 100+200+50+400+25
        expect(out.summary.totalSales).toBe(775);
        expect(out.summary.consultations).toBe(5);
        expect(out.summary.averageSale).toBe(155);
        expect(out.data.reduce((s, d) => s + d.consultations, 0)).toBe(5);
      }
      const branches = await advanced.performanceBranches(tenantId, OWNER(), {
        ...RANGE,
        page: 1,
        limit: 20,
      });
      if (branches.empty) throw new Error('expected data');
      expect(branches.data.reduce((s, b) => s + b.sales, 0)).toBe(775);
      expect(branches.data.find((b) => b.branchId === br2)?.sales).toBe(50);
    });

    it('weekly buckets start on Monday; monthly on the 1st', async () => {
      const weekly = await advanced.salesTrend(tenantId, OWNER(), {
        ...RANGE,
        granularity: 'week',
      });
      if (weekly.empty) throw new Error('expected data');
      const w = Object.fromEntries(weekly.data.map((d) => [d.date, d.sales]));
      // 2032-06-01 is a Tuesday -> first bucket is Monday 05-31.
      expect(w['2032-05-31']).toBe(350); // 100 + 200 + 50
      expect(w['2032-06-07']).toBe(400);
      expect(w['2032-06-28']).toBe(25);
      const monthly = await advanced.salesTrend(tenantId, OWNER(), {
        ...RANGE,
        granularity: 'month',
      });
      if (monthly.empty) throw new Error('expected data');
      expect(monthly.data).toEqual([
        { date: '2032-06-01', sales: 775, consultations: 5 },
      ]);
    });

    it('a branch filter narrows it; the channel table adds up to the same total', async () => {
      const b2 = await advanced.salesTrend(tenantId, OWNER(), {
        ...RANGE,
        branchId: br2,
      });
      if (b2.empty) throw new Error('expected data');
      expect(b2.summary.totalSales).toBe(50);
      const channels = await advanced.performanceChannels(tenantId, OWNER(), {
        ...RANGE,
        page: 1,
        limit: 20,
      });
      if (channels.empty) throw new Error('expected data');
      expect(channels.data.reduce((s, c) => s + c.sales, 0)).toBe(775);
      expect(channels.data.find((c) => c.source === 'MANUAL')?.sales).toBe(50);
    });

    it('compares with the immediately preceding period of equal length', async () => {
      // previous period of 06-01..06-30 is 05-02..05-31 -> empty; change is null, not 0 or ∞
      const out = await advanced.salesTrend(tenantId, OWNER(), RANGE);
      if (out.empty) throw new Error('expected data');
      expect(out.summary.previous.totalSales).toBe(0);
      expect(out.summary.changePct).toBeNull();
      // 06-08..06-14 vs the week before it (06-01..06-07: 100+200+50 = 350)
      const wk = await advanced.salesTrend(tenantId, OWNER(), {
        from: '2032-06-08',
        to: '2032-06-14',
      });
      if (wk.empty) throw new Error('expected data');
      expect(wk.summary.totalSales).toBe(400);
      expect(wk.summary.previous.totalSales).toBe(350);
      expect(wk.summary.changePct).toBe(14.3);
    });

    it('another clinic’s sales never appear, and an empty range reports empty (not zeros)', async () => {
      const out = await advanced.salesTrend(tenantId, OWNER(), RANGE);
      if (out.empty) throw new Error('expected data');
      expect(out.summary.totalSales).toBe(775); // not 5775
      const quiet = await advanced.salesTrend(tenantId, OWNER(), {
        from: '2031-01-01',
        to: '2031-01-31',
      });
      expect(quiet.empty).toBe(true);
    });

    it('payments do not create, move or change sales — and sales do not change payment reports', async () => {
      const before = await advanced.revenueTrend(tenantId, OWNER(), RANGE);
      // A PAID payment for a booking that never started: collection only.
      const unstarted = await mkAppt({
        start: '2032-06-10T09:00:00Z',
        total: 7777,
      });
      await r(Payment).save(
        r(Payment).create({
          tenant: { id: tenantId } as Tenant,
          branch: { id: br1 } as Branch,
          appointment: { id: unstarted } as Appointment,
          amount: 7777,
          currency: 'SAR',
          status: PaymentStatus.PAID,
          paid_at: new Date('2032-06-10T09:30:00Z'),
        }),
      );
      const sales2 = await advanced.salesTrend(tenantId, OWNER(), RANGE);
      if (sales2.empty) throw new Error('expected data');
      expect(sales2.summary.totalSales).toBe(775); // payment alone adds nothing
      const after = await advanced.revenueTrend(tenantId, OWNER(), RANGE);
      if (after.empty) throw new Error('expected collected revenue');
      // Collection reflects the payment; it never reflects the ledger.
      expect(after.data.reduce((s, d) => s + d.revenue, 0)).toBe(
        (before.empty ? 0 : before.data.reduce((s, d) => s + d.revenue, 0)) +
          7777,
      );
    });
  });
});
