/**
 * Started-consultation log (`consultation_sales`) against REAL Postgres (no mocks):
 * exactly-once recording, concurrency, rollback and tenant isolation. The log is
 * history — Sales figures are read from collected payments instead.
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

  // The READ side (what counts as a sale, bucketing, comparison, branch/channel/doctor/service
  // tables, tenant isolation) moved to collected payments — see
  // `appointment/visit-payment.real-data.spec.ts`. This file keeps only the started-consultation
  // log, which is history now and no longer a reporting source.
});
