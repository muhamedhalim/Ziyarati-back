/**
 * Per-staff goals against REAL Postgres: calculation, periods/time zones,
 * refunds, duplicates and tenant isolation.
 *
 * Opt-in: set `TARGETS_IT_DATABASE_URL` to a database with every migration
 * applied (`node dist/src/migrate.js run`). Without it the suite is skipped.
 * Every row lives under two throwaway tenants and is removed afterwards.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../common/errors';
import { AnalyticsAggregationService } from '../analytics/analytics-aggregation.service';
import { todayInZone } from '../analytics/analytics.constants';
import { StaffTargetsService } from './staff-targets.service';
import { addDays } from './staff-target-period.util';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentService as AppointmentServiceEntity } from '../../entities/Calendar&Appointments/AppointmentService';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { Payment } from '../../entities/Payments/Payment';
import { Customer } from '../../entities/CRM/Customer';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { Conversation } from '../../entities/Conversations/Conversation';
import { CustomerReview } from '../../entities/CRM/CustomerReview';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import {
  StaffTarget,
  StaffTargetPeriod,
} from '../../entities/Staff/StaffTarget';
import { User } from '../../entities/Auth&RBAC/User';
import { AppointmentStatus, PaymentStatus } from '../../entities/enums';

const URL = process.env.TARGETS_IT_DATABASE_URL;
const d = URL ? describe : describe.skip;

const TZ = 'Asia/Riyadh'; // UTC+3, no DST
// A fixed past week (Sun 2026-03-01 .. Sat 2026-03-07) and its month.
const WEEK_ANCHOR = '2026-03-04';

d('StaffTargetsService — real Postgres', () => {
  let ds: DataSource;
  let svc: StaffTargetsService;
  const sfx = randomUUID().slice(0, 8);
  let tA: string;
  let tB: string;
  let bA: string;
  let ownerId: string;
  let ahmed: string;
  let sara: string;
  let inactive: string;
  let foreignStaff: string;
  const users: string[] = [];

  const r = <T extends object>(e: new () => T) => ds.getRepository(e);
  const row = async (period: StaffTargetPeriod, date: string, staff: string) =>
    (await svc.list(tA, { periodType: period, date, staffId: staff })).items[0];

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url: URL,
      entities: [
        join(__dirname, '..', '..', 'entities', '**', '!(*.spec).{ts,js}'),
      ],
      synchronize: false,
    });
    await ds.initialize();
    const agg = new AnalyticsAggregationService(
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
    );
    svc = new StaffTargetsService(r(StaffTarget), r(StaffProfile), ds, agg);

    const mkTenant = async (n: string) =>
      (
        await r(Tenant).save(
          r(Tenant).create({
            name: n,
            slug: `${n}-${sfx}`,
            contact_email: `${n}-${sfx}@t.test`,
          }),
        )
      ).id;
    tA = await mkTenant('sa');
    tB = await mkTenant('sb');
    await r(TenantSetting).save(
      r(TenantSetting).create({
        tenant: { id: tA } as Tenant,
        currency: 'SAR',
      }),
    );
    bA = (
      await r(Branch).save(
        r(Branch).create({
          tenant: { id: tA } as Tenant,
          name: 'A',
          is_active: true,
          timezone: TZ,
        }),
      )
    ).id;
    const bB = (
      await r(Branch).save(
        r(Branch).create({
          tenant: { id: tB } as Tenant,
          name: 'B',
          is_active: true,
          timezone: 'UTC',
        }),
      )
    ).id;
    const mkUser = async (t: string, name: string, active = true) => {
      const u = await r(User).save(
        r(User).create({
          tenant: { id: t } as Tenant,
          email: `${name}-${sfx}@t.test`,
          full_name: name,
          is_active: active,
        }),
      );
      users.push(u.id);
      return u.id;
    };
    const mkStaff = async (t: string, uid: string, slug: string) => {
      await ds.query(
        `INSERT INTO user_roles ("userId", "roleId")
         SELECT $1, id FROM roles WHERE slug = 'doctor' AND "tenantId" IS NULL`,
        [uid],
      );
      return (
        await r(StaffProfile).save(
          r(StaffProfile).create({
            tenant: { id: t } as Tenant,
            user: { id: uid } as User,
            public_slug: `${slug}-${sfx}`,
            is_available_for_booking: true,
          }),
        )
      ).id;
    };
    ownerId = await mkUser(tA, 'owner');
    ahmed = await mkStaff(tA, await mkUser(tA, 'ahmed'), 'ahmed');
    sara = await mkStaff(tA, await mkUser(tA, 'sara'), 'sara');
    inactive = await mkStaff(tA, await mkUser(tA, 'gone', false), 'gone');
    foreignStaff = await mkStaff(tB, await mkUser(tB, 'bob'), 'bob');

    const cust = await r(Customer).save(
      r(Customer).create({
        tenant: { id: tA } as Tenant,
        full_name: 'P',
        phone: '+1000',
        email: `p-${sfx}@t.test`,
      }),
    );
    // Distinct slots per staff: the no-double-booking guard ignores only
    // CANCELLED / NO_SHOW rows.
    const appt = (
      staff: string,
      startIso: string,
      status: AppointmentStatus,
    ) => {
      const start = new Date(startIso);
      return r(Appointment).save(
        r(Appointment).create({
          tenant: { id: tA } as Tenant,
          branch: { id: bA } as Branch,
          customer: { id: cust.id } as Customer,
          staff: { id: staff } as StaffProfile,
          start_at: start,
          end_at: new Date(start.getTime() + 1_200_000),
          status,
        }),
      );
    };
    const pay = async (
      a: Appointment,
      amount: number,
      status: PaymentStatus,
      paidAtIso: string,
      extra: Partial<Payment> = {},
    ) => {
      const saved = await r(Payment).save(
        r(Payment).create({
          tenant: { id: tA } as Tenant,
          branch: { id: bA } as Branch,
          appointment: { id: a.id } as Appointment,
          amount,
          currency: 'SAR',
          status,
          paid_at: new Date(paidAtIso),
          ...extra,
        }),
      );
      // Collected revenue reads the REFUND LEDGER (spec 018), never the
      // `refunded_amount` mirror alone: a seeded refund needs its `refunds` row,
      // completed when the payment was taken (same period as the old expectation).
      if (Number(extra.refunded_amount ?? 0) > 0) {
        await ds.query(
          `INSERT INTO refunds ("tenantId", "paymentId", amount, status, created_at, completed_at)
           VALUES ($1, $2, $3, 'SUCCEEDED', $4, $4)`,
          [tA, saved.id, extra.refunded_amount, new Date(paidAtIso)],
        );
      }
      return saved;
    };

    // ── Ahmed, week 2026-03-01..07 (Riyadh), month 2026-03 ─────────────
    const a1 = await appt(
      ahmed,
      '2026-03-02T07:00:00Z',
      AppointmentStatus.COMPLETED,
    );
    const a2 = await appt(
      ahmed,
      '2026-03-02T08:00:00Z',
      AppointmentStatus.COMPLETED,
    );
    await appt(ahmed, '2026-03-02T09:00:00Z', AppointmentStatus.CANCELLED);
    await appt(ahmed, '2026-03-02T09:00:00Z', AppointmentStatus.NO_SHOW);
    await appt(ahmed, '2026-03-02T10:00:00Z', AppointmentStatus.CONFIRMED);
    // 2026-02-28 21:30Z == 2026-03-01 00:30 Riyadh → FIRST instant of the week/month.
    const aStart = await appt(
      ahmed,
      '2026-02-28T21:30:00Z',
      AppointmentStatus.COMPLETED,
    );
    // 2026-03-07 20:30Z == 23:30 Riyadh Sat → LAST day of the week; 21:00Z is Sunday.
    const aEndWk = await appt(
      ahmed,
      '2026-03-07T20:30:00Z',
      AppointmentStatus.COMPLETED,
    );
    const aNextWk = await appt(
      ahmed,
      '2026-03-07T21:00:00Z',
      AppointmentStatus.COMPLETED,
    );
    // 2026-03-31 21:30Z == 2026-04-01 00:30 Riyadh → belongs to APRIL.
    await appt(ahmed, '2026-03-31T21:30:00Z', AppointmentStatus.COMPLETED);
    // Duplicate-count guard: ONE appointment, TWO payments, still ONE appointment.
    // Payments:
    await pay(a1, 500, PaymentStatus.PAID, '2026-03-02T08:00:00Z');
    await pay(
      a1,
      300,
      PaymentStatus.PARTIALLY_REFUNDED,
      '2026-03-02T09:00:00Z',
      {
        refunded_amount: 100,
      },
    ); // net 200
    await pay(a2, 400, PaymentStatus.REFUNDED, '2026-03-02T09:00:00Z', {
      refunded_amount: 400,
    }); // excluded
    await pay(a2, 250, PaymentStatus.FAILED, '2026-03-02T09:00:00Z');
    await pay(a2, 250, PaymentStatus.PENDING, '2026-03-02T09:00:00Z');
    await pay(a2, 999, PaymentStatus.PAID, '2026-03-02T09:00:00Z', {
      currency: 'USD',
    }); // other currency excluded
    await pay(aStart, 50, PaymentStatus.PAID, '2026-02-28T21:30:00Z'); // 03-01 local
    await pay(aEndWk, 25, PaymentStatus.PAID, '2026-03-07T20:59:00Z');
    await pay(aNextWk, 1000, PaymentStatus.PAID, '2026-03-07T21:00:00Z'); // next week
    // ── Sara: her own revenue must never reach Ahmed ───────────────────
    const s1 = await appt(
      sara,
      '2026-03-03T07:00:00Z',
      AppointmentStatus.COMPLETED,
    );
    await pay(s1, 700, PaymentStatus.PAID, '2026-03-03T08:00:00Z');
    void bB;
  }, 90_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const ignore = () => undefined;
    for (const t of [tA, tB].filter(Boolean)) {
      for (const sql of [
        `DELETE FROM staff_targets WHERE tenant_id=$1`,
        `DELETE FROM refunds WHERE "tenantId"=$1`,
        `DELETE FROM payments WHERE "tenantId"=$1`,
        `DELETE FROM appointments WHERE "tenantId"=$1`,
        `DELETE FROM staff_profiles WHERE "tenantId"=$1`,
        `DELETE FROM customers WHERE "tenantId"=$1`,
        `DELETE FROM branches WHERE "tenantId"=$1`,
        `DELETE FROM tenant_settings WHERE tenant_id=$1`,
      ])
        await ds.query(sql, [t]).catch(ignore);
    }
    for (const u of users)
      await ds.query(`DELETE FROM users WHERE id=$1`, [u]).catch(ignore);
    for (const t of [tA, tB].filter(Boolean))
      await ds.query(`DELETE FROM tenants WHERE id=$1`, [t]).catch(ignore);
    await ds.destroy();
  });

  // ─────────────────────────── calculation ─────────────────────────── //

  describe('actuals', () => {
    beforeAll(async () => {
      await r(StaffTarget).save([
        r(StaffTarget).create({
          tenant_id: tA,
          staff_id: ahmed,
          period_type: StaffTargetPeriod.WEEKLY,
          period_start: '2026-03-01',
          period_end: '2026-03-07',
          appointment_target: 10,
          revenue_target: '1000.00',
        }),
        r(StaffTarget).create({
          tenant_id: tA,
          staff_id: ahmed,
          period_type: StaffTargetPeriod.MONTHLY,
          period_start: '2026-03-01',
          period_end: '2026-03-31',
          appointment_target: 20,
          revenue_target: '5000.00',
        }),
      ]);
    });

    it('weekly: counts only COMPLETED, de-duplicated, with tz-correct boundaries', async () => {
      const it = await row(StaffTargetPeriod.WEEKLY, WEEK_ANCHOR, ahmed);
      // a1, a2, aStart (03-01 00:30 local), aEndWk (03-07 23:59 local) = 4.
      // Excluded: cancelled, no-show, confirmed, next-week (03-08 00:00 local),
      // and the April one.
      expect(it.appointments).toMatchObject({
        target: 10,
        current: 4,
        remaining: 6,
        percentage: 40,
        isCompleted: false,
      });
    });

    it('weekly revenue: paid + partial-refund NET, no refunded/failed/pending/other-currency, no other staff', async () => {
      const it = await row(StaffTargetPeriod.WEEKLY, WEEK_ANCHOR, ahmed);
      // 500 + (300-100) + 50 + 25 = 775
      expect(it.revenue).toMatchObject({
        target: 1000,
        current: 775,
        remaining: 225,
        percentage: 77.5,
      });
    });

    it('monthly: includes the week-end spill (03-08) but not April', async () => {
      const it = await row(StaffTargetPeriod.MONTHLY, '2026-03-20', ahmed);
      expect(it.appointments.current).toBe(5); // + aNextWk
      expect(it.revenue.current).toBe(1775); // + 1000
    });

    it('daily: a single local day', async () => {
      const it = await row(StaffTargetPeriod.DAILY, '2026-03-02', ahmed);
      expect(it.appointments.current).toBe(2);
      expect(it.revenue.current).toBe(700); // 500 + 200
      expect(it.appointments.target).toBeNull(); // no daily goal set → independent
    });

    it('the revenue belongs to the staff on the appointment, not the booker', async () => {
      const it = await row(StaffTargetPeriod.WEEKLY, WEEK_ANCHOR, sara);
      expect(it.revenue.current).toBe(700);
      expect(it.appointments.current).toBe(1);
    });

    it('staff without a goal still report actuals with null targets', async () => {
      const it = await row(StaffTargetPeriod.WEEKLY, WEEK_ANCHOR, sara);
      expect(it.targetId).toBeNull();
      expect(it.revenue).toMatchObject({ target: null, percentage: null });
    });

    it('lists active staff only (inactive excluded)', async () => {
      const res = await svc.list(tA, {
        periodType: StaffTargetPeriod.WEEKLY,
        date: WEEK_ANCHOR,
      });
      const ids = res.items.map((i) => i.staff.id);
      expect(ids).toEqual(expect.arrayContaining([ahmed, sara]));
      expect(ids).not.toContain(inactive);
      expect(ids).not.toContain(foreignStaff);
      expect(res.period).toMatchObject({
        start: '2026-03-01',
        end: '2026-03-07',
        timezone: TZ,
      });
      expect(res.currency).toBe('SAR');
    });
  });

  // ───────────────────────────── writes ───────────────────────────── //

  describe('upsert / duplicates / isolation', () => {
    const today = () => todayInZone(TZ);

    it('creates, then modifies the SAME row (no duplicate), keeping omitted fields', async () => {
      const date = today();
      const a = await svc.upsert(tA, ownerId, {
        staffId: ahmed,
        periodType: StaffTargetPeriod.DAILY,
        date,
        appointmentTarget: 8,
        revenueTarget: 1234.5,
      });
      const first = a.items[0];
      expect(first.appointments.target).toBe(8);
      expect(first.revenue.target).toBe(1234.5);

      const b = await svc.upsert(tA, ownerId, {
        staffId: ahmed,
        periodType: StaffTargetPeriod.DAILY,
        date,
        appointmentTarget: 12,
      });
      expect(b.items[0].targetId).toBe(first.targetId);
      expect(b.items[0].appointments.target).toBe(12);
      expect(b.items[0].revenue.target).toBe(1234.5);
      const rows = await r(StaffTarget).count({
        where: {
          tenant_id: tA,
          staff_id: ahmed,
          period_type: StaffTargetPeriod.DAILY,
          period_start: date,
        },
      });
      expect(rows).toBe(1);
      const saved = await r(StaffTarget).findOneByOrFail({
        id: first.targetId!,
      });
      expect(saved.updated_by).toBe(ownerId);
      expect(saved.revenue_target).toBe('1234.50');
    });

    it('the DB unique index rejects a raw duplicate', async () => {
      const date = today();
      await expect(
        r(StaffTarget).insert({
          tenant_id: tA,
          staff_id: ahmed,
          period_type: StaffTargetPeriod.DAILY,
          period_start: date,
          period_end: date,
          appointment_target: 1,
        }),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('daily / weekly / monthly goals are independent for one staff member', async () => {
      const date = today();
      await svc.upsert(tA, ownerId, {
        staffId: ahmed,
        periodType: StaffTargetPeriod.WEEKLY,
        date,
        revenueTarget: 5000,
      });
      const day = await row(StaffTargetPeriod.DAILY, date, ahmed);
      const week = await row(StaffTargetPeriod.WEEKLY, date, ahmed);
      expect(day.appointments.target).toBe(12);
      expect(week.appointments.target).toBeNull();
      expect(week.revenue.target).toBe(5000);
    });

    it('rejects a past period, an impossible date and an empty goal', async () => {
      await expect(
        svc.upsert(tA, ownerId, {
          staffId: ahmed,
          periodType: StaffTargetPeriod.DAILY,
          date: addDays(today(), -1),
          appointmentTarget: 1,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
      await expect(
        svc.upsert(tA, ownerId, {
          staffId: ahmed,
          periodType: StaffTargetPeriod.DAILY,
          date: '2026-02-31',
          appointmentTarget: 1,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
      await expect(
        svc.upsert(tA, ownerId, {
          staffId: sara,
          periodType: StaffTargetPeriod.DAILY,
          date: today(),
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BAD_REQUEST });
    });

    it('cannot target another tenant’s staff or an inactive one (IDOR)', async () => {
      for (const staffId of [foreignStaff, inactive]) {
        await expect(
          svc.upsert(tA, ownerId, {
            staffId,
            periodType: StaffTargetPeriod.DAILY,
            date: today(),
            appointmentTarget: 1,
          }),
        ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      }
      await expect(
        svc.list(tA, {
          periodType: StaffTargetPeriod.DAILY,
          staffId: foreignStaff,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      expect(
        await r(StaffTarget).count({ where: { staff_id: foreignStaff } }),
      ).toBe(0);
    });

    it('a goal id from another tenant cannot be deleted; own can', async () => {
      const mine = (await row(StaffTargetPeriod.DAILY, today(), ahmed))
        .targetId!;
      await expect(svc.remove(tB, mine)).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
      expect(await r(StaffTarget).count({ where: { id: mine } })).toBe(1);
      await expect(svc.remove(tA, mine)).resolves.toEqual({ deleted: true });
      expect(await r(StaffTarget).count({ where: { id: mine } })).toBe(0);
    });

    it('listOwn returns only the caller’s own staff profile', async () => {
      const uid = (
        await r(StaffProfile).findOneOrFail({
          where: { id: sara },
          relations: { user: true },
        })
      ).user.id;
      const res = await svc.listOwn(tA, uid, {
        periodType: StaffTargetPeriod.WEEKLY,
        date: WEEK_ANCHOR,
      });
      expect(res.items).toHaveLength(1);
      expect(res.items[0].staff.id).toBe(sara);
      // The owner has no staff profile → 404, not somebody else's data.
      await expect(
        svc.listOwn(tA, ownerId, {
          periodType: StaffTargetPeriod.WEEKLY,
          date: WEEK_ANCHOR,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
      // And a user of another tenant can't resolve this tenant's profile.
      await expect(
        svc.listOwn(tB, uid, {
          periodType: StaffTargetPeriod.WEEKLY,
          date: WEEK_ANCHOR,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });
  });
});
