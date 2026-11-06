/**
 * Real-Postgres accuracy proof for the Advanced tab's staff + customer
 * analytics: seeded rows -> the real SQL -> `PeopleAnalyticsService` -> the
 * JSON the frontend (and the export workbook) receives.
 *
 * Every expected value is HAND-COUNTED from the dataset documented in
 * `beforeAll`, never read back from the code under test. The dataset is built
 * to hit each trap: a soft-deleted customer / appointment / user, an
 * inactive user, a cancelled booking, a duplicate message, a user with two
 * roles, an audit action outside the Activity allow-list, a system audit row
 * with no actor, a second tenant holding look-alike rows, and a branch-pinned
 * caller. Creates throwaway tenants (year 2031) and deletes them in
 * `afterAll`. Requires Postgres (`SeedDataSource`).
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import { PERMISSION } from '../../../rbac/rbac.constants';
import { ErrorCode } from '../../../common/errors';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { BranchScopeService } from '../../../core/branch-scope/branch-scope.service';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import type { AppRedisService } from '../../../queue/app-redis.service';
import { ACTIVITY_VISIBLE_AUDIT_ACTIONS } from '../../activity-log/activity-allowlist';
import { ConsultationSalesService } from '../../consultation-sales/consultation-sales.service';
import { AnalyticsAggregationService } from '../analytics-aggregation.service';
import { AdvancedAnalyticsService } from '../advanced-analytics.service';
import type {
  AnalyticsCacheService,
  CacheNamespace,
} from '../analytics-cache.service';
import { PeopleAggregationService } from './people-aggregation.service';
import { PeopleAnalyticsService } from './people-analytics.service';

import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../../entities/SaaS-Core/TenantSetting';
import { Branch } from '../../../entities/SaaS-Core/Branch';
import { BranchUser } from '../../../entities/Multi Branch/BranchUser';
import { User } from '../../../entities/Auth&RBAC/User';
import { Role } from '../../../entities/Auth&RBAC/Role';
import { UserRole } from '../../../entities/Auth&RBAC/UserRole';
import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { StaffProfile } from '../../../entities/Staff/StaffProfile';
import { Customer } from '../../../entities/CRM/Customer';
import { CustomerTag } from '../../../entities/CRM/CustomerTag';
import { CustomerTagRelation } from '../../../entities/CRM/CustomerTagRelation';
import { CustomerReview } from '../../../entities/CRM/CustomerReview';
import { Appointment } from '../../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentCancellation } from '../../../entities/Calendar&Appointments/AppointmentCancellation';
import { Payment } from '../../../entities/Payments/Payment';
import { AiMessage } from '../../../entities/AI Agent/AiMessage';
import { Conversation } from '../../../entities/Conversations/Conversation';
import { Message } from '../../../entities/Conversations/Message';
import {
  AppointmentPaymentStatus,
  AppointmentSource,
  AppointmentStatus,
  TenantApprovalStatus,
} from '../../../entities/enums';

const FAILING_REDIS = {
  get: () => Promise.reject(new Error('no redis in this suite')),
  set: () => Promise.reject(new Error('no redis in this suite')),
};

const LISTED = ACTIVITY_VISIBLE_AUDIT_ACTIONS[0];
const UNLISTED = 'people-spec.not.on.the.activity.allow-list';

const FROM = '2031-03-10';
const TO = '2031-03-12';
// The equal-length period immediately before: 2031-03-07 .. 2031-03-09.
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00.000Z`);

describe('PeopleAnalyticsService — staff + customer figures against hand-counted data', () => {
  let ds: DataSource;
  let people: PeopleAnalyticsService;

  let tenantId: string;
  let otherTenantId: string;
  let branchAId: string;
  let branchBId: string;
  let docUserId: string;
  let recUserId: string;

  const WIDE: AuthenticatedUser = {
    id: 'wide-stub',
    tenantId: null,
    roles: [],
    permissions: [
      PERMISSION.ANALYTICS_DASHBOARD_READ,
      PERMISSION.ANALYTICS_REPORTS_READ,
      PERMISSION.AUDIT_READ,
    ],
  };
  const WIDE_NO_AUDIT: AuthenticatedUser = {
    ...WIDE,
    permissions: [
      PERMISSION.ANALYTICS_DASHBOARD_READ,
      PERMISSION.ANALYTICS_REPORTS_READ,
    ],
  };
  let restricted: AuthenticatedUser; // reports.read only, member of Branch B

  const dto = (branchId?: string) => ({ from: FROM, to: TO, branchId });

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();

    const aggregation = new AnalyticsAggregationService(
      ds.getRepository(Branch),
      ds.getRepository(Appointment),
      ds.getRepository(Payment),
      ds.getRepository(Customer),
      ds.getRepository(AiMessage),
      ds.getRepository(Conversation),
      ds.getRepository(CustomerReview),
      ds.getRepository(AppointmentServiceEntity),
      ds.getRepository(StaffProfile),
      ds.getRepository(AppointmentCancellation),
      ds.getRepository(TenantSetting),
    );
    const passThroughCache = {
      wrap: <T>(
        _t: string,
        _ns: CacheNamespace,
        _s: string,
        producer: () => Promise<T>,
      ) => producer(),
    } as unknown as AnalyticsCacheService;
    const advanced = new AdvancedAnalyticsService(
      aggregation,
      new BranchScopeService(
        ds.getRepository(BranchUser),
        { application: FAILING_REDIS } as unknown as AppRedisService,
        new TenantContextService(),
      ),
      ds.getRepository(TenantSetting),
      passThroughCache,
      new ConsultationSalesService(ds),
    );
    people = new PeopleAnalyticsService(
      advanced,
      aggregation,
      new PeopleAggregationService(ds.getRepository(Appointment)),
      passThroughCache,
    );

    const suffix = randomUUID().slice(0, 8);
    const mkTenant = async (label: string) => {
      const t = await ds.getRepository(Tenant).save(
        ds.getRepository(Tenant).create({
          name: `People ${label} ${suffix}`,
          slug: `people-${label}-${suffix}`,
          contact_email: `people-${label}-${suffix}@example.test`,
          approval_status: TenantApprovalStatus.APPROVED,
          is_active: true,
        }),
      );
      await ds
        .getRepository(TenantSetting)
        .save(
          ds
            .getRepository(TenantSetting)
            .create({ tenant: { id: t.id } as Tenant, currency: 'SAR' }),
        );
      return t.id;
    };
    tenantId = await mkTenant('main');
    otherTenantId = await mkTenant('other');
    const T = { id: tenantId } as Tenant;

    const branches = ds.getRepository(Branch);
    branchAId = (
      await branches.save(branches.create({ tenant: T, name: 'Branch A' }))
    ).id;
    branchBId = (
      await branches.save(branches.create({ tenant: T, name: 'Branch B' }))
    ).id;
    const BA = { id: branchAId } as Branch;
    const BB = { id: branchBId } as Branch;

    // ── Users and roles ────────────────────────────────────────────────────
    // docUser: Doctor, Branch A, has the staff profile that owns every appt.
    // recUser: Receptionist, Branch B (also the branch-pinned caller).
    // dualUser: Doctor + Receptionist, Branch A  -> counted under BOTH roles, once in the total.
    // noRoleUser: no role.
    // inactiveUser / deletedUser: must never be counted.
    const users = ds.getRepository(User);
    const mkUser = (name: string, over: Partial<User> = {}) =>
      users.save(
        users.create({
          tenant: T,
          // users.email is CHECK-constrained to lowercase (ck_user_email_lowercase); `name` is mixed-case with spaces
          email: `${name.replace(/\s+/g, '-')}-${suffix}@example.test`.toLowerCase(),
          full_name: name,
          is_active: true,
          ...over,
        }),
      );
    const docUser = await mkUser('Dr Doc');
    const recUser = await mkUser('Rec');
    const dualUser = await mkUser('Dual');
    const noRoleUser = await mkUser('NoRole');
    const inactiveUser = await mkUser('Inactive', { is_active: false });
    const deletedUser = await mkUser('Deleted');
    await users.softDelete(deletedUser.id);
    docUserId = docUser.id;
    recUserId = recUser.id;
    void noRoleUser;
    void inactiveUser;

    const roles = ds.getRepository(Role);
    const doctorRole = await roles.save(
      roles.create({ tenant: T, name: 'Doctor', slug: `doctor-${suffix}` }),
    );
    const recRole = await roles.save(
      roles.create({
        tenant: T,
        name: 'Receptionist',
        slug: `reception-${suffix}`,
      }),
    );
    const userRoles = ds.getRepository(UserRole);
    for (const [u, r] of [
      [docUser, doctorRole],
      [recUser, recRole],
      [dualUser, doctorRole],
      [dualUser, recRole],
      [inactiveUser, doctorRole],
      [deletedUser, doctorRole],
    ] as const) {
      await userRoles.save(userRoles.create({ user: u, role: r }));
    }

    const branchUsers = ds.getRepository(BranchUser);
    for (const [u, b] of [
      [docUser, BA],
      [dualUser, BA],
      [recUser, BB],
    ] as const) {
      await branchUsers.save(
        branchUsers.create({ tenant: T, branch: b, user: u }),
      );
    }
    restricted = {
      id: recUser.id,
      tenantId: null,
      roles: [],
      permissions: [PERMISSION.ANALYTICS_REPORTS_READ],
    };

    const staff = await ds.getRepository(StaffProfile).save(
      ds.getRepository(StaffProfile).create({
        user: { id: docUser.id } as User,
        tenant: T,
        public_slug: `people-staff-${suffix}`,
      }),
    );

    // ── Customers ──────────────────────────────────────────────────────────
    //  c1  created in the PRIOR period      c2, c3  created in the range
    //  c4  created long ago                 c5      created in range, SOFT-DELETED
    const customers = ds.getRepository(Customer);
    const mkCustomer = (n: number, createdAt: Date) =>
      customers.save(
        customers.create({
          tenant: T,
          full_name: `Patient ${n}`,
          phone: `+96650000000${n}`,
          email: `p${n}-${suffix}@example.test`,
          created_at: createdAt,
        }),
      );
    const c1 = await mkCustomer(1, at('2031-03-08', '08:00'));
    const c2 = await mkCustomer(2, at('2031-03-10', '08:00'));
    const c3 = await mkCustomer(3, at('2031-03-11', '08:00'));
    const c4 = await mkCustomer(4, at('2031-01-01', '08:00'));
    const c5 = await mkCustomer(5, at('2031-03-11', '09:00'));
    await customers.softDelete(c5.id);

    // ── Appointments (all staffed by docUser's profile) ────────────────────
    const appts = ds.getRepository(Appointment);
    const mkAppt = (
      c: Customer,
      day: string,
      hhmm: string,
      status: AppointmentStatus,
      branch: Branch,
    ) =>
      appts.save(
        appts.create({
          tenant: T,
          branch,
          customer: { id: c.id } as Customer,
          staff: { id: staff.id } as StaffProfile,
          start_at: at(day, hhmm),
          // 30 minutes: the per-practitioner no-overlap constraint is live.
          end_at: new Date(at(day, hhmm).getTime() + 30 * 60_000),
          status,
          payment_status: AppointmentPaymentStatus.PAID,
          currency: 'SAR',
          source: AppointmentSource.MANUAL,
        }),
      );
    // current period
    await mkAppt(c1, '2031-03-10', '09:00', AppointmentStatus.COMPLETED, BA);
    await mkAppt(c2, '2031-03-10', '10:00', AppointmentStatus.COMPLETED, BA);
    await mkAppt(c3, '2031-03-11', '09:00', AppointmentStatus.CANCELLED, BA);
    await mkAppt(c1, '2031-03-11', '10:00', AppointmentStatus.NO_SHOW, BB);
    await mkAppt(c4, '2031-03-12', '09:00', AppointmentStatus.CONFIRMED, BB);
    const ghost = await mkAppt(
      c3,
      '2031-03-12',
      '11:00',
      AppointmentStatus.COMPLETED,
      BA,
    );
    await appts.softDelete(ghost.id); // must be invisible everywhere
    // prior period
    await mkAppt(c1, '2031-03-08', '09:00', AppointmentStatus.COMPLETED, BA);
    await mkAppt(c4, '2031-03-09', '09:00', AppointmentStatus.CANCELLED, BA);

    // ── Messages ───────────────────────────────────────────────────────────
    const convs = ds.getRepository(Conversation);
    const conv1 = await convs.save(
      convs.create({
        tenant: T,
        branch: BA,
        customer: { id: c1.id } as Customer,
      }),
    );
    const conv2 = await convs.save(
      convs.create({
        tenant: T,
        branch: BB,
        customer: { id: c2.id } as Customer,
      }),
    );
    const msgs = ds.getRepository(Message);
    const msg = (
      conv: Conversation,
      sender: 'CUSTOMER' | 'AGENT',
      c: Customer | null,
      when: Date,
    ) =>
      msgs.save(
        msgs.create({
          tenant: T,
          conversation: { id: conv.id } as Conversation,
          sender_type: sender,
          sender_customer: c ? ({ id: c.id } as Customer) : undefined,
          sender_user: !c ? ({ id: docUser.id } as User) : undefined,
          content: 'x',
          created_at: when,
        }),
      );
    await msg(conv1, 'CUSTOMER', c1, at('2031-03-10', '12:00'));
    await msg(conv1, 'CUSTOMER', c1, at('2031-03-12', '12:00')); // duplicate sender
    await msg(conv2, 'CUSTOMER', c2, at('2031-03-11', '12:00'));
    await msg(conv1, 'AGENT', null, at('2031-03-10', '13:00')); // staff reply: not "engaged"
    await msg(conv1, 'CUSTOMER', c5, at('2031-03-10', '14:00')); // deleted customer
    await msg(conv1, 'CUSTOMER', c4, at('2031-03-08', '12:00')); // prior period

    // ── Tags ───────────────────────────────────────────────────────────────
    const tags = ds.getRepository(CustomerTag);
    const vip = await tags.save(tags.create({ tenant: T, name: 'VIP' }));
    const chronic = await tags.save(
      tags.create({ tenant: T, name: 'Chronic' }),
    );
    await tags.save(tags.create({ tenant: T, name: 'Unused' }));
    const rel = ds.getRepository(CustomerTagRelation);
    for (const [c, t] of [
      [c1, vip],
      [c2, vip],
      [c5, vip], // deleted customer: must not count
      [c1, chronic],
    ] as const) {
      await rel.save(
        rel.create({ customer: { id: c.id } as Customer, tag: t }),
      );
    }

    // ── Audit log (activity) ───────────────────────────────────────────────
    const audit = ds.getRepository(AuditLog);
    const log = (
      user: User | null,
      branch: Branch | null,
      action: string,
      when: Date,
    ) =>
      audit.save(
        audit.create({
          tenant: T,
          user: user ? ({ id: user.id } as User) : undefined,
          branch: branch ?? undefined,
          action,
          entity_type: 'Appointment',
          created_at: when,
        }),
      );
    await log(docUser, BA, LISTED, at('2031-03-10', '09:00'));
    await log(docUser, BA, LISTED, at('2031-03-10', '10:00'));
    await log(docUser, BB, LISTED, at('2031-03-11', '09:00'));
    await log(docUser, BA, UNLISTED, at('2031-03-10', '11:00')); // not on the allow-list
    await log(docUser, BA, LISTED, at('2031-03-01', '09:00')); // outside the range
    await log(recUser, BB, LISTED, at('2031-03-10', '09:00'));
    await log(recUser, BB, LISTED, at('2031-03-12', '09:00'));
    await log(null, BA, LISTED, at('2031-03-10', '09:00')); // system: no actor

    // ── A second tenant with look-alike rows in the same window ────────────
    const OT = { id: otherTenantId } as Tenant;
    const otherUser = await users.save(
      users.create({
        tenant: OT,
        email: `o-${suffix}@example.test`,
        full_name: 'Other Tenant User',
        is_active: true,
      }),
    );
    const otherRole = await roles.save(
      roles.create({ tenant: OT, name: 'Doctor', slug: `doctor-o-${suffix}` }),
    );
    await userRoles.save(
      userRoles.create({ user: otherUser, role: otherRole }),
    );
    const oc = await customers.save(
      customers.create({
        tenant: OT,
        full_name: 'Other Patient',
        phone: '+966599999999',
        email: `oc-${suffix}@example.test`,
        created_at: at('2031-03-10', '08:00'),
      }),
    );
    const otherTag = await tags.save(tags.create({ tenant: OT, name: 'VIP' }));
    await rel.save(
      rel.create({ customer: { id: oc.id } as Customer, tag: otherTag }),
    );
    await audit.save(
      audit.create({
        tenant: OT,
        user: { id: otherUser.id } as User,
        action: LISTED,
        entity_type: 'Appointment',
        created_at: at('2031-03-10', '09:00'),
      }),
    );
  }, 120_000);

  afterAll(async () => {
    for (const tid of [tenantId, otherTenantId]) {
      if (!tid) continue;
      const q = (sql: string) => ds.query(sql, [tid]);
      await q(`DELETE FROM audit_logs WHERE "tenantId" = $1`);
      await q(`DELETE FROM messages WHERE "tenantId" = $1`);
      await q(`DELETE FROM conversations WHERE "tenantId" = $1`);
      await q(`DELETE FROM appointments WHERE "tenantId" = $1`);
      await q(
        `DELETE FROM customer_tag_relations WHERE "tagId" IN (SELECT id FROM customer_tags WHERE "tenantId" = $1)`,
      );
      await q(`DELETE FROM customer_tags WHERE "tenantId" = $1`);
      await q(`DELETE FROM customers WHERE "tenantId" = $1`);
      await q(`DELETE FROM staff_profiles WHERE "tenantId" = $1`);
      await q(`DELETE FROM branch_users WHERE "tenantId" = $1`);
      await q(
        `DELETE FROM user_roles WHERE "roleId" IN (SELECT id FROM roles WHERE "tenantId" = $1)`,
      );
      await q(`DELETE FROM roles WHERE "tenantId" = $1`);
      await q(`DELETE FROM users WHERE "tenantId" = $1`);
      await q(`DELETE FROM branches WHERE "tenantId" = $1`);
      await q(`DELETE FROM tenant_settings WHERE "tenant_id" = $1`);
      await q(`DELETE FROM tenants WHERE id = $1`);
    }
    await ds.destroy();
  }, 60_000);

  // ───────────────────────────────── Staff ────────────────────────────────── //

  describe('staff overview', () => {
    it('counts active staff once and groups by role (a two-role user is under both; inactive, deleted and other-tenant users are out)', async () => {
      const out = await people.staffOverview(tenantId, WIDE, dto());
      // docUser, recUser, dualUser, noRoleUser
      expect(out.staff.total).toBe(4);
      expect(out.staff.byRole).toEqual([
        { slug: expect.stringContaining('doctor'), name: 'Doctor', members: 2 },
        {
          slug: expect.stringContaining('reception'),
          name: 'Receptionist',
          members: 2,
        },
        { slug: null, name: null, members: 1 },
      ]);
    });

    it('pins the head-count to the selected branch', async () => {
      const out = await people.staffOverview(tenantId, WIDE, dto(branchAId));
      // docUser + dualUser are Branch A members.
      expect(out.staff.total).toBe(2);
      expect(out.staff.byRole).toEqual([
        { slug: expect.stringContaining('doctor'), name: 'Doctor', members: 2 },
        {
          slug: expect.stringContaining('reception'),
          name: 'Receptionist',
          members: 1,
        },
      ]);
    });

    it('per-staff figures: appointments by status, distinct clients, activities — deleted rows and look-alike tenants excluded', async () => {
      const out = await people.staffOverview(tenantId, WIDE, dto());
      expect(out.activitiesIncluded).toBe(true);
      expect(out.data).toHaveLength(2); // the practitioner, and reception (activity only)

      const [doc, rec] = out.data;
      expect(doc).toMatchObject({
        userId: docUserId,
        name: 'Dr Doc',
        appointments: 5, // the soft-deleted 6th is invisible
        completedAppointments: 2,
        cancelledAppointments: 1,
        noShowAppointments: 1,
        noShowRate: 0.2,
        revenue: 0,
        avgRating: null,
        clients: 4, // c1, c2, c3, c4 (c1 twice counts once)
        activities: 3, // 3 listed in range; unlisted + out-of-range + system excluded
      });
      expect(rec).toMatchObject({
        userId: recUserId,
        appointments: 0,
        noShowRate: null,
        clients: 0,
        activities: 2,
      });
      expect(out.totals).toMatchObject({
        appointments: 5,
        completedAppointments: 2,
        activities: 5,
      });
    });

    it('branch scope narrows appointments, clients AND activities to that branch', async () => {
      const out = await people.staffOverview(tenantId, WIDE, dto(branchAId));
      expect(out.data).toHaveLength(1);
      expect(out.data[0]).toMatchObject({
        userId: docUserId,
        appointments: 3, // a1, a2, a3 at Branch A
        completedAppointments: 2,
        cancelledAppointments: 1,
        noShowAppointments: 0,
        clients: 3,
        activities: 2, // the two Branch A listed actions
      });
    });

    it('without audit.read the payload carries no activity figure at all, and no activity-only rows', async () => {
      const out = await people.staffOverview(tenantId, WIDE_NO_AUDIT, dto());
      expect(out.activitiesIncluded).toBe(false);
      expect(out.data).toHaveLength(1);
      expect(out.data[0].activities).toBeNull();
      expect(out.totals.activities).toBeNull();
    });

    it('a branch-restricted caller is pinned to their own branch, and may not ask for another', async () => {
      // recUser belongs to Branch B only.
      const own = await people.staffOverview(tenantId, restricted, dto());
      expect(own.scope.branchId).toBe(branchBId);
      expect(own.staff.total).toBe(1);
      await expect(
        people.staffOverview(tenantId, restricted, dto(branchAId)),
      ).rejects.toMatchObject({ code: ErrorCode.PERMISSION_DENIED });
    });

    it('rejects an inverted range', async () => {
      await expect(
        people.staffOverview(tenantId, WIDE, { from: TO, to: FROM }),
      ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    });
  });

  // ─────────────────────────────── Customers ──────────────────────────────── //

  describe('customers overview', () => {
    it('clinic-wide: totals, new / active / engaged against the previous period, and rates', async () => {
      const out = await people.customersOverview(tenantId, WIDE, dto());

      expect(out.previousRange).toEqual({
        from: '2031-03-07',
        to: '2031-03-09',
      });
      expect(out.totalCustomers).toBe(4); // c1..c4; the soft-deleted c5 is out
      expect(out.current).toEqual({
        newCustomers: 2, // c2, c3
        activeCustomers: 3, // c1, c2, c4 (c3's only booking is cancelled)
        engagedCustomers: 2, // c1 (twice), c2; agent reply + deleted c5 excluded
        newCustomersBooked: 1, // c2
      });
      expect(out.previous).toEqual({
        newCustomers: 1, // c1
        activeCustomers: 1, // c1 (c4's booking was cancelled)
        engagedCustomers: 1, // c4
        newCustomersBooked: 1, // c1: created and booked inside the prior period
      });
      expect(out.rates).toEqual({
        bookingRate: 0.75, // 3 of 4
        newCustomerBookingRate: 0.5, // 1 of 2
      });
    });

    it('tag distribution counts live customers per tag, lists unused tags, and splits tagged / untagged', async () => {
      const out = await people.customersOverview(tenantId, WIDE, dto());
      expect(out.tags).toEqual({
        data: [
          expect.objectContaining({ name: 'VIP', customers: 2 }), // c1, c2 — not the deleted c5
          expect.objectContaining({ name: 'Chronic', customers: 1 }),
          expect.objectContaining({ name: 'Unused', customers: 0 }),
        ],
        tagged: 2, // c1, c2
        untagged: 2, // c3, c4
      });
    });

    it('selecting a branch keeps booking/message figures for that branch and withholds the clinic-wide ones', async () => {
      const a = await people.customersOverview(tenantId, WIDE, dto(branchAId));
      expect(a.totalCustomers).toBeNull();
      expect(a.tags).toBeNull();
      expect(a.rates).toEqual({
        bookingRate: null,
        newCustomerBookingRate: null,
      });
      expect(a.current).toEqual({
        newCustomers: null,
        activeCustomers: 2, // c1, c2 at Branch A
        engagedCustomers: 1, // c1 in Branch A's conversation
        newCustomersBooked: null,
      });

      const b = await people.customersOverview(tenantId, WIDE, dto(branchBId));
      expect(b.current.activeCustomers).toBe(2); // c1 (no-show), c4 (confirmed)
      expect(b.current.engagedCustomers).toBe(1); // c2
    });

    it('a branch-restricted caller only ever receives their own branch figures', async () => {
      const out = await people.customersOverview(tenantId, restricted, dto());
      expect(out.scope.branchId).toBe(branchBId);
      expect(out.totalCustomers).toBeNull();
      expect(out.tags).toBeNull();
      expect(out.current.activeCustomers).toBe(2);
    });
  });

  it('never leaks the second tenant into either payload (it holds a role, a tagged customer and an audit row in the same window)', async () => {
    const staff = await people.staffOverview(otherTenantId, WIDE, dto());
    expect(staff.staff.total).toBe(1);
    expect(staff.data.map((r) => r.name)).toEqual(['Other Tenant User']);
    expect(staff.data[0].activities).toBe(1);

    const customers = await people.customersOverview(
      otherTenantId,
      WIDE,
      dto(),
    );
    expect(customers.totalCustomers).toBe(1);
    expect(customers.current.newCustomers).toBe(1);
    expect(customers.tags?.data).toEqual([
      expect.objectContaining({ name: 'VIP', customers: 1 }),
    ]);
  });
});
