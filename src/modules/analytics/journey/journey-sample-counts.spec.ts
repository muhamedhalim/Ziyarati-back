/**
 * Real-Postgres proof of WHICH appointments each Patient Journey figure
 * counts: the period total, the measured sample a KPI rests on, and the gap
 * between them — at 15, 20 and 80+ measured visits, under date/branch/staff
 * filters and beside a second clinic's data. Creates its own throwaway
 * tenants (year 2031) and deletes them in `afterAll`.
 */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { SeedDataSource } from '../../../seed/data-source';
import { AdvancedAnalyticsService } from '../advanced-analytics.service';
import { JourneyAggregationService } from './journey-aggregation.service';
import { PatientJourneyService } from './patient-journey.service';
import { PERMISSION } from '../../../rbac/rbac.constants';
import {
  closeLiveQueueEntry,
  startLiveQueueEntry,
} from '../../patient-queue/queue-entry-close';
import type { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';

import { Tenant } from '../../../entities/SaaS-Core/Tenant';
import { Branch } from '../../../entities/SaaS-Core/Branch';
import { User } from '../../../entities/Auth&RBAC/User';
import { StaffProfile } from '../../../entities/Staff/StaffProfile';
import { Customer } from '../../../entities/CRM/Customer';
import { Appointment } from '../../../entities/Calendar&Appointments/Appointment';
import { QueueEntry } from '../../../entities/Calendar&Appointments/QueueEntry';
import { ScheduledNotification } from '../../../entities/Notifications/ScheduledNotification';
import {
  AppointmentPaymentStatus,
  AppointmentSource,
  AppointmentStatus,
  QueueState,
  TenantApprovalStatus,
} from '../../../entities/enums';

interface Clinic {
  tenantId: string;
  branches: [string, string];
  staff: [string, string];
  customerId: string;
}

/** `timed` = completed through the queue; `direct` = completed with no queue step at all. */
type Kind = 'timed' | 'direct' | 'cancelled' | 'noShow' | 'open';

const STATUS: Record<Kind, AppointmentStatus> = {
  timed: AppointmentStatus.COMPLETED,
  direct: AppointmentStatus.COMPLETED,
  cancelled: AppointmentStatus.CANCELLED,
  noShow: AppointmentStatus.NO_SHOW,
  open: AppointmentStatus.CONFIRMED,
};

describe('Patient Journey — the counted sample matches the data (real Postgres)', () => {
  let ds: DataSource;
  let svc: PatientJourneyService;
  let main: Clinic;
  let other: Clinic;
  const suffix = randomUUID().slice(0, 8);

  const NOW = new Date('2031-12-01T00:00:00.000Z');
  const MAY = { from: '2031-05-01', to: '2031-05-31' };
  const JUNE = { from: '2031-06-01', to: '2031-06-30' };
  const JULY = { from: '2031-07-01', to: '2031-07-31' };
  const SEPTEMBER = { from: '2031-09-01', to: '2031-09-30' };
  const OCTOBER = { from: '2031-10-01', to: '2031-10-31' };
  let startedFromAppointmentPage: Appointment;

  const user = (tenantId: string) =>
    ({
      id: 'owner',
      tenantId,
      roles: [],
      permissions: [PERMISSION.ANALYTICS_DASHBOARD_READ],
    }) as unknown as AuthenticatedUser;

  const summary = (
    query: { from: string; to: string; branchId?: string; staffId?: string },
    clinic = main,
  ) => svc.summary(clinic.tenantId, user(clinic.tenantId), query, NOW);

  async function makeClinic(tag: string): Promise<Clinic> {
    const tenant = await ds.getRepository(Tenant).save(
      ds.getRepository(Tenant).create({
        name: `Journey Counts ${tag} ${suffix}`,
        slug: `journey-sc-${tag}-${suffix}`,
        contact_email: `journey-sc-${tag}-${suffix}@example.test`,
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      }),
    );
    const t = { id: tenant.id } as Tenant;
    const branches: string[] = [];
    const staff: string[] = [];
    for (const n of [1, 2]) {
      const branch = await ds
        .getRepository(Branch)
        .save(
          ds
            .getRepository(Branch)
            .create({ tenant: t, name: `B${n}`, timezone: 'Asia/Riyadh' }),
        );
      branches.push(branch.id);
      const person = await ds.getRepository(User).save(
        ds.getRepository(User).create({
          tenant: t,
          email: `sc-${tag}-${n}-${suffix}@example.test`,
          full_name: `Dr ${n}`,
          is_active: true,
        }),
      );
      const profile = await ds.getRepository(StaffProfile).save(
        ds.getRepository(StaffProfile).create({
          user: { id: person.id } as User,
          tenant: t,
          public_slug: `sc-${tag}-${n}-${suffix}`,
        }),
      );
      staff.push(profile.id);
    }
    const customer = await ds.getRepository(Customer).save(
      ds.getRepository(Customer).create({
        tenant: t,
        full_name: `Patient ${tag}`,
        phone: `+96650${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
        email: `sc-patient-${tag}-${suffix}@example.test`,
      }),
    );
    return {
      tenantId: tenant.id,
      branches: branches as [string, string],
      staff: staff as [string, string],
      customerId: customer.id,
    };
  }

  /** Slot `i` of a month: 20 non-overlapping 15-minute windows a day, from the 3rd. */
  const slot = (month: number, i: number) =>
    new Date(
      Date.UTC(2031, month - 1, 3 + Math.floor(i / 20), 6, (i % 20) * 15),
    );
  const mins = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

  async function appointment(
    clinic: Clinic,
    start: Date,
    kind: Kind,
    side: 0 | 1 = 0,
  ) {
    return ds.getRepository(Appointment).save(
      ds.getRepository(Appointment).create({
        tenant: { id: clinic.tenantId } as Tenant,
        branch: { id: clinic.branches[side] } as Branch,
        staff: { id: clinic.staff[side] } as StaffProfile,
        customer: { id: clinic.customerId } as Customer,
        start_at: start,
        end_at: mins(start, 15),
        status: STATUS[kind],
        payment_status: AppointmentPaymentStatus.PAID,
        currency: 'SAR',
        source: AppointmentSource.MANUAL,
      }),
    );
  }

  async function queueRow(
    clinic: Clinic,
    appt: Appointment,
    row: Partial<QueueEntry>,
    side: 0 | 1 = 0,
  ) {
    await ds.getRepository(QueueEntry).save(
      ds.getRepository(QueueEntry).create({
        tenant: { id: clinic.tenantId } as Tenant,
        branch: { id: clinic.branches[side] } as Branch,
        staff: { id: clinic.staff[side] } as StaffProfile,
        customer: { id: clinic.customerId } as Customer,
        appointment: { id: appt.id } as Appointment,
        business_date: appt.start_at.toISOString().slice(0, 10),
        ...row,
      }),
    );
  }

  /** Waits 10 minutes, consults 12. */
  const fullVisit = (start: Date): Partial<QueueEntry> => ({
    state: QueueState.COMPLETED,
    arrived_at: mins(start, -10),
    called_at: mins(start, -3),
    started_at: start,
    ended_at: mins(start, 12),
  });

  async function seedMonth(
    clinic: Clinic,
    month: number,
    mix: [Kind, number][],
  ) {
    let i = 0;
    for (const [kind, count] of mix) {
      for (let n = 0; n < count; n++, i++) {
        const side = (i % 2) as 0 | 1;
        const appt = await appointment(clinic, slot(month, i), kind, side);
        if (kind === 'timed')
          await queueRow(clinic, appt, fullVisit(appt.start_at), side);
      }
    }
  }

  beforeAll(async () => {
    ds = await SeedDataSource.initialize();
    main = await makeClinic('main');
    other = await makeClinic('other');

    // May: 82 appointments, of which only 15 carry a timing.
    await seedMonth(main, 5, [
      ['timed', 15],
      ['direct', 5],
      ['cancelled', 6],
      ['noShow', 4],
      ['open', 52],
    ]);
    // June: exactly the minimum sample.
    await seedMonth(main, 6, [
      ['timed', 20],
      ['open', 62],
    ]);
    // July: well above every limit and page size.
    await seedMonth(main, 7, [['timed', 85]]);
    // The neighbouring clinic, same dates.
    await seedMonth(other, 5, [['timed', 30]]);

    // September: the rows that used to be miscounted.
    const skipped = await appointment(main, slot(9, 0), 'direct');
    await queueRow(main, skipped, { state: QueueState.NOT_ARRIVED });
    // The product's own completion path stamps arrived_at = ended_at on this row.
    await closeLiveQueueEntry(ds.manager, main.tenantId, skipped.id);

    const walked = await appointment(main, slot(9, 1), 'timed');
    await queueRow(main, walked, fullVisit(walked.start_at));

    const outsideQueue = await appointment(main, slot(9, 2), 'direct');
    await ds.query(
      `INSERT INTO appointment_status_logs (id, "appointmentId", "tenantId", status, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'IN_PROGRESS', $3::timestamptz)`,
      [outsideQueue.id, main.tenantId, outsideQueue.start_at],
    );

    // October: checked in, then "Start consultation" clicked on the APPOINTMENT
    // page (not the queue) — the product's own sync stamps the queue start.
    // `started_at` is the database clock, so the arrival is taken from it too.
    startedFromAppointmentPage = await appointment(main, slot(10, 0), 'open');
    await queueRow(main, startedFromAppointmentPage, {
      state: QueueState.WAITING,
      arrived_at: mins(new Date(), -8),
    });
    await startLiveQueueEntry(
      ds.manager,
      main.tenantId,
      startedFromAppointmentPage.id,
    );
    await ds.getRepository(Appointment).update(startedFromAppointmentPage.id, {
      status: AppointmentStatus.IN_PROGRESS,
    });

    const reminders: [Appointment, string, string | null][] = [
      [walked, 'SENT', null],
      [skipped, 'CANCELLED', 'APPOINTMENT_CHANGED'],
      [outsideQueue, 'CANCELLED', 'TEMPLATE_INACTIVE'],
      [await appointment(main, slot(9, 3), 'noShow'), 'CANCELLED', 'OPTED_OUT'],
    ];
    const repo = ds.getRepository(ScheduledNotification);
    for (const [appt, status, skipReason] of reminders) {
      await repo.save(
        repo.create({
          tenant: { id: main.tenantId } as Tenant,
          appointment: { id: appt.id } as Appointment,
          recipient_type: 'CUSTOMER',
          recipient_id: main.customerId,
          scheduled_at: mins(appt.start_at, -1440),
          sent_at: status === 'SENT' ? mins(appt.start_at, -1440) : undefined,
          source_ref: `appointment-reminder:${appt.id}:1440`,
          status,
          skip_reason: skipReason ?? undefined,
          delivery_status: 'NONE',
        }),
      );
    }

    const settings = {
      findOne: async () => ({
        currency: 'SAR',
        reminders_enabled: true,
        reminder_lead_minutes: [1440],
      }),
    };
    const advanced = new AdvancedAnalyticsService(
      { assertBranch: async () => undefined } as never,
      { getMembershipBranchIds: async () => [] } as never,
      settings as never,
      { wrap: () => Promise.resolve('UTC') } as never,
      {} as never,
    );
    svc = new PatientJourneyService(
      new JourneyAggregationService(ds.getRepository(Appointment)),
      advanced,
      {
        wrap: (
          _t: string,
          _n: string,
          _k: string,
          producer: () => Promise<unknown>,
        ) => producer(),
      } as never,
      settings as never,
    );
  }, 180_000);

  afterAll(async () => {
    for (const clinic of [main, other]) {
      if (!clinic) continue;
      for (const table of [
        'scheduled_notifications',
        'queue_entries',
        'appointment_status_logs',
        'appointments',
        'customers',
        'staff_profiles',
        'users',
        'branches',
      ]) {
        await ds.query(`DELETE FROM ${table} WHERE "tenantId" = $1`, [
          clinic.tenantId,
        ]);
      }
      await ds.query(`DELETE FROM tenants WHERE id = $1`, [clinic.tenantId]);
    }
    await ds?.destroy();
  }, 60_000);

  it('15 timed visits among 82 appointments: the total is 82, the sample is 15 and stays withheld', async () => {
    const out = await summary(MAY);

    expect(out.counts).toMatchObject({
      booked: 82,
      completed: 20,
      cancelled: 6,
      noShow: 4,
    });
    for (const kpi of [
      out.kpis.waitToStart,
      out.kpis.readyDelay,
      out.kpis.consultation,
    ]) {
      expect(kpi).toMatchObject({
        n: 15,
        p50: null,
        suppressed: 'INSUFFICIENT_SAMPLE',
      });
    }
    expect(out.coverage.consultationTiming).toMatchObject({
      numerator: 15,
      denominator: 20,
    });
    expect(out.thresholds.minSample).toBe(20);
  });

  it('20 timed visits meet the minimum and are shown', async () => {
    const out = await summary(JUNE);

    expect(out.counts.booked).toBe(82);
    expect(out.kpis.waitToStart).toMatchObject({
      n: 20,
      p50: 10,
      suppressed: null,
    });
    expect(out.kpis.consultation).toMatchObject({
      n: 20,
      p50: 12,
      suppressed: null,
    });
  });

  it('a prior period below the minimum is not offered as a baseline', async () => {
    const out = await summary(JUNE); // prior window holds May's 15

    expect(out.comparison).not.toBeNull();
    expect(out.comparison).toMatchObject({
      waitToStartP50: null,
      readyDelayP50: null,
      consultationP50: null,
    });
    expect(out.comparison?.noShowRate).toBeGreaterThan(0);
  });

  it('85 timed visits are all counted — no limit or pagination on the sample', async () => {
    const out = await summary(JULY);

    expect(out.counts.booked).toBe(85);
    expect(out.kpis.waitToStart.n).toBe(85);
    expect(out.kpis.consultation.n).toBe(85);
  });

  it('widening the date range adds up exactly', async () => {
    const out = await summary({ from: MAY.from, to: JULY.to });

    expect(out.counts.booked).toBe(82 + 82 + 85);
    expect(out.counts.completed).toBe(20 + 20 + 85);
    expect(out.kpis.consultation.n).toBe(15 + 20 + 85);
    expect(out.kpis.consultation.suppressed).toBeNull();
  });

  it('branch and practitioner filters partition the period without losing rows', async () => {
    const [a, b] = await Promise.all([
      summary({ ...JULY, branchId: main.branches[0] }),
      summary({ ...JULY, branchId: main.branches[1] }),
    ]);
    expect(a.counts.booked + b.counts.booked).toBe(85);
    expect(a.kpis.consultation.n + b.kpis.consultation.n).toBe(85);

    const byStaff = await summary({ ...JULY, staffId: main.staff[0] });
    expect(byStaff.counts.booked).toBe(a.counts.booked);
  });

  it("never mixes in the neighbouring clinic's appointments", async () => {
    expect((await summary(MAY)).counts.booked).toBe(82);
    expect((await summary(MAY, other)).counts.booked).toBe(30);
    // Another clinic's branch id inside this clinic's scope matches nothing.
    expect(
      (await summary({ ...MAY, branchId: other.branches[0] })).counts.booked,
    ).toBe(0);
    await expect(summary({ ...MAY, staffId: other.staff[0] })).rejects.toThrow(
      'Staff not found',
    );
  });

  it('does not count a system-stamped arrival as a check-in', async () => {
    const out = await summary(SEPTEMBER);

    expect(out.counts.arrived).toBe(1);
    expect(out.kpis.arrivalOffset.n).toBe(1);
    expect(out.coverage.queue).toMatchObject({ numerator: 1, denominator: 3 });
  });

  it('"called to start" counts queue call-then-start only, not starts recorded elsewhere', async () => {
    const out = await summary(SEPTEMBER);
    const stage = (key: string) => out.stages.find((s) => s.key === key)?.count;

    expect(out.counts.consultationStarted).toBe(2);
    expect(stage('WAIT_FOR_CALL')).toBe(1);
    expect(stage('CALL_TO_START')).toBe(1);
  });

  it('"Waiting for doctor" counts a wait ended by Start on the appointment page, once', async () => {
    const entries = () =>
      ds.getRepository(QueueEntry).find({
        where: { appointment: { id: startedFromAppointmentPage.id } },
      });
    const [entry] = await entries();
    expect(entry.state).toBe(QueueState.IN_CONSULTATION);
    expect(entry.started_at).toBeInstanceOf(Date);

    // A second sync (e.g. the queue's Start racing it) never re-stamps or adds a row.
    expect(
      await startLiveQueueEntry(
        ds.manager,
        main.tenantId,
        startedFromAppointmentPage.id,
      ),
    ).toBe(0);
    const again = await entries();
    expect(again).toHaveLength(1);
    expect(again[0].started_at?.getTime()).toBe(entry.started_at?.getTime());

    const out = await summary(OCTOBER);
    const stage = (key: string) => out.stages.find((s) => s.key === key);
    expect(out.counts.arrived).toBe(1);
    expect(stage('WAIT_FOR_CALL')).toMatchObject({
      tracked: true,
      metricKey: 'journey.wait_to_start',
      count: 1,
    });
    expect(out.kpis.waitToStart.n).toBe(1);
    expect(out.dataQuality.invalidIntervals.waitToStart).toBe(0);
    // No call was recorded: the optional step is "not tracked", not 0.
    expect(stage('CALL_TO_START')?.tracked).toBe(false);
  });

  it('a reminder withdrawn by a reschedule or a switched-off template is not a failure', async () => {
    const out = await summary(SEPTEMBER);
    if (!out.reminders.available) throw new Error('expected reminder rows');

    expect(out.reminders.rows).toMatchObject({
      sent: 1,
      failed: 1,
      cancelled: 2,
    });
    expect(out.reminders.appointments.failedOnly).toBe(1);
    expect(out.reminders.failureReasons).toEqual([
      { reason: 'OPTED_OUT', count: 1 },
    ]);
  });
});
