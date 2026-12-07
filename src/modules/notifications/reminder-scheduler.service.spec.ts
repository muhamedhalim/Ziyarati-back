import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import {
  ReminderSchedulerService,
  REMINDER_TRIGGER_EVENT,
} from './reminder-scheduler.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import { NotificationRuleService } from './notification-rule.service';
import { NotificationSchedulerService } from './notification-scheduler.service';
import { RECIPIENT_TYPE } from './notification.constants';
import { PatientActionLinkVariablesService } from './patient-action-link-variables.service';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';

/**
 * T049 (US3, FR-M001–M005, FR-M013) — pins the reminder-scheduling
 * semantics BEFORE T052 wires the lifecycle listener on top of it.
 */
// Pins ONLY the clock (timers/promises stay real) so a fixed calendar date used as the
// appointment start cannot drift into the past as real time moves on.
const PIN_CLOCK_ONLY = [
  'nextTick',
  'setImmediate',
  'clearImmediate',
  'setInterval',
  'clearInterval',
  'setTimeout',
  'clearTimeout',
  'hrtime',
  'performance',
  'queueMicrotask',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
] as const;

describe('ReminderSchedulerService (T049, S3)', () => {
  let service: ReminderSchedulerService;
  let appointments: MockRepository;
  let tenantSettings: MockRepository;
  let scheduledNotifications: MockRepository;
  let tenants: MockRepository;
  let rules: { findActiveByTrigger: jest.Mock };
  let scheduler: { schedule: jest.Mock };
  let linkVariables: { buildLinkVariables: jest.Mock };

  const appointment = (overrides: Record<string, unknown> = {}) => ({
    id: 'appt-1',
    start_at: new Date(Date.now() + 48 * 3600_000),
    customer: { id: 'cust-1' },
    ...overrides,
  });

  const activeRule = (templateId: string | null = 'tmpl-1') => [
    { id: 'rule-1', template: templateId ? { id: templateId } : undefined },
  ];

  beforeEach(async () => {
    // Gap 10: reminders now respect 09:00–21:00 clinic time, so the clock is
    // pinned to 12:00 Riyadh; "now + whole days/hours" starts used below then
    // put every unshifted reminder inside the window.
    jest.useFakeTimers({
      now: new Date('2026-12-01T09:00:00.000Z'),
      doNotFake: [...PIN_CLOCK_ONLY],
    });
    appointments = createMockRepository();
    tenants = createMockRepository();
    tenants.findOne.mockResolvedValue({
      id: TENANT,
      default_timezone: 'Asia/Riyadh',
    });
    tenantSettings = createMockRepository();
    scheduledNotifications = createMockRepository();
    rules = { findActiveByTrigger: jest.fn().mockResolvedValue(activeRule()) };
    scheduler = { schedule: jest.fn().mockResolvedValue({ id: 'sched-1' }) };
    linkVariables = {
      buildLinkVariables: jest.fn().mockResolvedValue({
        cancelUrl: 'https://app.test/appointment-action/c',
        rescheduleUrl: 'https://app.test/appointment-action/r',
      }),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        ReminderSchedulerService,
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        {
          provide: getRepositoryToken(TenantSetting),
          useValue: tenantSettings,
        },
        {
          provide: getRepositoryToken(ScheduledNotification),
          useValue: scheduledNotifications,
        },
        { provide: getRepositoryToken(Tenant), useValue: tenants },
        { provide: NotificationRuleService, useValue: rules },
        { provide: NotificationSchedulerService, useValue: scheduler },
        { provide: PatientActionLinkVariablesService, useValue: linkVariables },
      ],
    }).compile();
    service = moduleRef.get(ReminderSchedulerService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('schedules one row per configured lead time, using the active rule template for REMINDER_TRIGGER_EVENT', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [1440, 180, 60],
    });
    appointments.findOne.mockResolvedValueOnce(appointment());

    await service.scheduleFor(TENANT, 'appt-1');

    expect(rules.findActiveByTrigger).toHaveBeenCalledWith(
      TENANT,
      REMINDER_TRIGGER_EVENT,
    );
    expect(scheduler.schedule).toHaveBeenCalledTimes(3);
    for (const lead of [1440, 180, 60]) {
      expect(scheduler.schedule).toHaveBeenCalledWith(
        TENANT,
        expect.objectContaining({
          templateId: 'tmpl-1',
          appointmentId: 'appt-1',
          recipientType: RECIPIENT_TYPE.CUSTOMER,
          recipientId: 'cust-1',
        }),
        `appointment-reminder:appt-1:${lead}`,
      );
    }
  });

  it('T054 / messaging audit 2026-11-06: no link is issued or stored at scheduling — the dispatcher issues fresh ones at send time', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [1440, 60],
    });
    appointments.findOne.mockResolvedValueOnce(appointment());

    await service.scheduleFor(TENANT, 'appt-1');

    expect(linkVariables.buildLinkVariables).not.toHaveBeenCalled();
    expect(scheduler.schedule).toHaveBeenCalledTimes(2);
    for (const call of scheduler.schedule.mock.calls) {
      // No per-row variables: a link secret is never persisted on the row.
      expect(call[3]).toBeUndefined();
    }
  });

  it('computes scheduled_at from start_at − leadMinutes (Asia/Riyadh-flavoured date)', async () => {
    const startAt = new Date(Date.now() + 30 * 24 * 3600_000); // 30 days out — any absolute instant
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [180],
    });
    appointments.findOne.mockResolvedValueOnce(
      appointment({ start_at: startAt }),
    );

    await service.scheduleFor(TENANT, 'appt-1');

    const [, dto] = scheduler.schedule.mock.calls[0];
    expect(new Date(dto.scheduledAt).getTime()).toBe(
      startAt.getTime() - 180 * 60_000,
    );
  });

  it('computes the same correct instant regardless of branch timezone label (America/New_York-flavoured date)', async () => {
    const startAt = new Date(Date.now() + 30 * 24 * 3600_000 + 4 * 3600_000);
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [60],
    });
    appointments.findOne.mockResolvedValueOnce(
      appointment({ start_at: startAt }),
    );

    await service.scheduleFor(TENANT, 'appt-1');

    const [, dto] = scheduler.schedule.mock.calls[0];
    expect(new Date(dto.scheduledAt).getTime()).toBe(
      startAt.getTime() - 60 * 60_000,
    );
  });

  it('correct across a DST transition — the instant, not the wall-clock, is what is subtracted', async () => {
    // 2026-11-01 is a US "fall back" DST transition date.
    // The clock is pinned to the week before the transition: the 24h lead must land
    // BEFORE "now" is reached, whatever the real date is when the suite runs.
    jest.useFakeTimers({
      now: new Date('2026-10-28T00:00:00.000Z'),
      doNotFake: [...PIN_CLOCK_ONLY],
    });
    const startAt = new Date('2026-11-02T10:00:00.000Z');
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [1440],
    });
    appointments.findOne.mockResolvedValueOnce(
      appointment({ start_at: startAt }),
    );

    await service.scheduleFor(TENANT, 'appt-1');

    const [, dto] = scheduler.schedule.mock.calls[0];
    expect(new Date(dto.scheduledAt).getTime()).toBe(
      startAt.getTime() - 1440 * 60_000,
    );
  });

  it('FR-M005: an appointment nearer than the lead time schedules nothing for that lead time', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [180], // 3h lead
    });
    appointments.findOne.mockResolvedValueOnce(
      appointment({ start_at: new Date(Date.now() + 30 * 60_000) }), // 30 min away
    );

    await service.scheduleFor(TENANT, 'appt-1');
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('a branch timezone change after booking cannot shift an already-scheduled reminder — start_at is never re-derived from the branch, by construction', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [60],
    });
    const startAt = new Date(Date.now() + 4 * 3600_000);
    appointments.findOne.mockResolvedValueOnce(
      appointment({ start_at: startAt }),
    );

    await service.scheduleFor(TENANT, 'appt-1');

    // The query never selects or joins branch/timezone data at all.
    expect(appointments.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.not.objectContaining({ branch: expect.anything() }),
      }),
    );
    const [, dto] = scheduler.schedule.mock.calls[0];
    expect(new Date(dto.scheduledAt).getTime()).toBe(
      startAt.getTime() - 60 * 60_000,
    );
  });

  it('reminders disabled: nothing is scheduled even with lead times configured', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: false,
      reminder_lead_minutes: [1440],
    });
    await service.scheduleFor(TENANT, 'appt-1');
    expect(appointments.findOne).not.toHaveBeenCalled();
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('no lead times configured: nothing is scheduled even with reminders enabled', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [],
    });
    await service.scheduleFor(TENANT, 'appt-1');
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('FR-M010: no active rule/template for REMINDER_TRIGGER_EVENT — nothing is scheduled', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [1440],
    });
    appointments.findOne.mockResolvedValueOnce(appointment());
    rules.findActiveByTrigger.mockResolvedValueOnce([]);

    await service.scheduleFor(TENANT, 'appt-1');
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });

  it('a failure scheduling one lead time does not prevent the others', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [1440, 60],
    });
    appointments.findOne.mockResolvedValueOnce(appointment());
    scheduler.schedule
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ id: 'sched-2' });

    await expect(
      service.scheduleFor(TENANT, 'appt-1'),
    ).resolves.toBeUndefined();
    expect(scheduler.schedule).toHaveBeenCalledTimes(2);
  });

  it('idempotent: calling scheduleFor twice relies on the existing unique-source_ref catch, never a second dispatch for the same lead time', async () => {
    tenantSettings.findOne.mockResolvedValue({
      reminders_enabled: true,
      reminder_lead_minutes: [1440],
    });
    appointments.findOne.mockResolvedValue(appointment());
    // Second call simulates NotificationSchedulerService's own unique-
    // violation handling (already tested there) — this service just calls
    // through, so a repeat call is exactly one MORE call to `schedule`,
    // not a duplicate write of its own.
    await service.scheduleFor(TENANT, 'appt-1');
    await service.scheduleFor(TENANT, 'appt-1');
    expect(scheduler.schedule).toHaveBeenCalledTimes(2);
    expect(scheduler.schedule.mock.calls[0][2]).toBe(
      scheduler.schedule.mock.calls[1][2],
    );
  });

  describe('gap 10 — quiet hours (09:00–21:00 clinic time)', () => {
    it('moves a reminder out of the night: 1 h before an 08:00 visit goes out at 20:59 the evening before', async () => {
      tenantSettings.findOne.mockResolvedValueOnce({
        reminders_enabled: true,
        reminder_lead_minutes: [60],
      });
      // 2026-12-03 08:00 Riyadh.
      appointments.findOne.mockResolvedValueOnce(
        appointment({ start_at: new Date('2026-12-03T05:00:00.000Z') }),
      );

      await service.scheduleFor(TENANT, 'appt-1');

      const [, dto] = scheduler.schedule.mock.calls[0];
      expect(dto.scheduledAt).toBe('2026-12-02T17:59:00.000Z');
    });

    it("uses the clinic's timezone from the tenant", async () => {
      tenants.findOne.mockResolvedValueOnce({
        id: TENANT,
        default_timezone: 'Europe/London',
      });
      tenantSettings.findOne.mockResolvedValueOnce({
        reminders_enabled: true,
        reminder_lead_minutes: [60],
      });
      // 05:00 London: 1 h before = 04:00 -> 20:59 London the evening before.
      appointments.findOne.mockResolvedValueOnce(
        appointment({ start_at: new Date('2026-12-03T05:00:00.000Z') }),
      );

      await service.scheduleFor(TENANT, 'appt-1');

      expect(tenants.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: TENANT } }),
      );
      const [, dto] = scheduler.schedule.mock.calls[0];
      expect(dto.scheduledAt).toBe('2026-12-02T20:59:00.000Z');
    });

    it('schedules one reminder, not two, when quiet hours push two lead times into the same slot', async () => {
      tenantSettings.findOne.mockResolvedValueOnce({
        reminders_enabled: true,
        reminder_lead_minutes: [180, 60],
      });
      appointments.findOne.mockResolvedValueOnce(
        appointment({ start_at: new Date('2026-12-03T05:00:00.000Z') }),
      );

      await service.scheduleFor(TENANT, 'appt-1');

      expect(scheduler.schedule).toHaveBeenCalledTimes(1);
      expect(scheduler.schedule.mock.calls[0][2]).toBe(
        'appointment-reminder:appt-1:60',
      );
    });

    it('planSendTimes plans the configured leads plus the given ones, with the same rule', async () => {
      tenantSettings.findOne.mockResolvedValueOnce({
        reminders_enabled: true,
        reminder_lead_minutes: [60],
      });

      const plan = await service.planSendTimes(
        TENANT,
        new Date('2026-12-03T05:00:00.000Z'),
        [180],
      );

      expect(plan.get(60)).toEqual(new Date('2026-12-02T17:59:00.000Z'));
      expect(plan.get(180)).toBeNull();
    });
  });

  it('no customer on the appointment: nothing is scheduled (no recipient to notify)', async () => {
    tenantSettings.findOne.mockResolvedValueOnce({
      reminders_enabled: true,
      reminder_lead_minutes: [1440],
    });
    appointments.findOne.mockResolvedValueOnce(
      appointment({ customer: undefined }),
    );

    await service.scheduleFor(TENANT, 'appt-1');
    expect(scheduler.schedule).not.toHaveBeenCalled();
  });
});
