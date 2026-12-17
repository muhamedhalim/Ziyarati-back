import { Test, TestingModule } from '@nestjs/testing';
import { rosterEntry } from '../../../../test/utils/staff-roster';
import { getRepositoryToken } from '@nestjs/typeorm';

import { AiToolDispatchService } from './ai-tool-dispatch.service';
import { AI_TOOL } from './ai-tools.constants';
import {
  AvailabilityService,
  DAY_REASON,
  PUBLIC_AVAILABILITY_HORIZON_DAYS,
} from '../../scheduling/availability.service';
import { Appointment } from '../../../entities/Calendar&Appointments/Appointment';
import { TenantSetting } from '../../../entities/SaaS-Core/TenantSetting';
import { SchedulingRefService } from '../../scheduling/scheduling-ref.service';
import { CalendarSlotService } from '../../scheduling/calendar-slot.service';
import { BlockedSlotService } from '../../scheduling/blocked-slot.service';
import { HolidayService } from '../../scheduling/holiday.service';
import { StaffScheduleService } from '../../staff/staff-schedule.service';
import { StaffTimeOffService } from '../../staff/staff-time-off.service';
import { zonedYmd } from '../../scheduling/timezone.util';
import { createMockRepository } from '../../../../test/utils/mock-factories';

/**
 * PARITY: the WhatsApp assistant and the website booking assistant must give
 * the SAME answer to the same question.
 *
 * Both tools run here end to end through the real dispatcher and the real
 * availability engine — only the database facts underneath are mocked. The
 * website asks with its server-side booking session (clinic, branch, doctor,
 * service); WhatsApp asks with tool arguments naming the same ids. Everything
 * the patient could be told — days, slots, local times, the reason a day is
 * empty, the alternatives, the guidance — must be identical.
 *
 * Before the fix these diverged by construction: WhatsApp sent no service, so
 * it got whole open windows reduced to their start time while the website got
 * 30-minute slots; it searched past dates as "today"; and it could never say
 * "this doctor does not work at this branch".
 */

const CLINIC = '55555555-5555-4555-8555-555555555555';
const BRANCH = '22222222-2222-4222-8222-222222222222';
const DOCTOR = '33333333-3333-4333-8333-333333333333';
const SERVICE = '44444444-4444-4444-8444-444444444444';
const ZONE = 'Asia/Riyadh';

const GUEST_CTX = {
  tenantId: 'guest-discovery-tenant',
  aiConversationId: 'conv-web',
  actorUserId: 'guest-sub',
  principal: { id: 'guest-sub', guest: true, permissions: [] },
} as never;

const WHATSAPP_CTX = {
  tenantId: CLINIC,
  aiConversationId: 'conv-wa',
  actorUserId: 'bot-actor',
  customerId: 'cust-1',
  permissions: [],
  channel: 'WHATSAPP',
} as never;

const call = (name: string, args: Record<string, unknown> = {}) => ({
  id: 'c1',
  name,
  arguments: JSON.stringify(args),
});

/** YYYY-MM-DD, `n` days from today in the branch's zone. */
const ymd = (n: number) => {
  const today = zonedYmd(new Date(), ZONE);
  const d = new Date(`${today}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekdayOf = (date: string) =>
  new Date(`${date}T00:00:00.000Z`).getUTCDay();

/** Everything a patient could be told. */
const visible = (r: Record<string, unknown>) => {
  const {
    success,
    errorCode,
    error,
    guidance,
    timezone,
    requestedDate,
    appointmentMinutes,
    days,
    nextAvailable,
    slotCount,
    requestedDayReason,
    requestedDayExplanation,
  } = r;
  return {
    success,
    errorCode,
    error,
    guidance,
    timezone,
    requestedDate,
    appointmentMinutes,
    days,
    nextAvailable,
    slotCount,
    requestedDayReason,
    requestedDayExplanation,
  };
};

describe('availability parity — WhatsApp bot vs website booking bot', () => {
  let availability: AvailabilityService;
  let dispatcher: AiToolDispatchService;
  let appointments: ReturnType<typeof createMockRepository>;
  let holidayService: { findForDate: jest.Mock; findCandidates: jest.Mock };
  let staffSchedule: {
    getAvailability: jest.Mock;
    hasAnySchedule: jest.Mock;
    branchOpenWindows: jest.Mock;
  };
  let serviceSelection: jest.Mock;
  /** Weekdays (0=Sun…6) the doctor is rostered 10:00–13:00 at BRANCH. */
  let workdays: number[];

  beforeEach(async () => {
    workdays = [0, 1, 2, 3, 4, 5, 6];
    appointments = createMockRepository();
    appointments.find.mockResolvedValue([]);
    const tenantSettings = createMockRepository();
    tenantSettings.findOne.mockResolvedValue(null);
    holidayService = {
      findForDate: jest.fn().mockResolvedValue([]),
      findCandidates: jest.fn().mockResolvedValue([]),
    };
    staffSchedule = {
      getAvailability: jest.fn(
        async (_t: string, _b: string, dateStr: string) => ({
          open: true,
          staff: workdays.includes(weekdayOf(dateStr))
            ? [rosterEntry(DOCTOR, [{ start: '10:00', end: '13:00' }])]
            : [],
        }),
      ),
      hasAnySchedule: jest.fn().mockResolvedValue(true),
      branchOpenWindows: jest.fn().mockResolvedValue(null),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AvailabilityService,
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        {
          provide: getRepositoryToken(TenantSetting),
          useValue: tenantSettings,
        },
        {
          provide: SchedulingRefService,
          useValue: {
            // Tenant-scoped, like the real one: another clinic's ids 404.
            getBranch: jest.fn(async (tenantId: string) => {
              if (tenantId !== CLINIC) throw new Error('unexpected tenant');
              return { id: BRANCH, timezone: ZONE };
            }),
            getStaff: jest.fn().mockResolvedValue({
              id: DOCTOR,
              is_available_for_booking: true,
            }),
          },
        },
        {
          provide: CalendarSlotService,
          useValue: { findAvailableForDay: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: BlockedSlotService,
          useValue: { findOverlapping: jest.fn().mockResolvedValue([]) },
        },
        { provide: HolidayService, useValue: holidayService },
        { provide: StaffScheduleService, useValue: staffSchedule },
        {
          provide: StaffTimeOffService,
          useValue: {
            isOffOn: jest.fn().mockResolvedValue(false),
            findOverlappingRange: jest.fn().mockResolvedValue([]),
          },
        },
      ],
    }).compile();
    availability = moduleRef.get(AvailabilityService);

    serviceSelection = jest.fn().mockResolvedValue({
      minutes: 30,
      notOfferedAtBranch: [],
      notOfferedByDoctor: [],
    });
    const dataSource = {
      query: jest.fn(async (sql: string) => {
        if (/INSERT INTO ai_tool_calls[\s\S]*RETURNING id/.test(sql)) {
          return [{ id: 'claim-1' }];
        }
        if (/SELECT timezone FROM branches/.test(sql)) {
          return [{ timezone: ZONE }];
        }
        return [];
      }),
    };
    dispatcher = new AiToolDispatchService(
      {} as never, // appointments
      availability,
      { serviceSelection } as never, // discovery
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      dataSource as never,
      {} as never,
      {} as never,
      {} as never,
      {
        // The website's server-side booking session: same clinic, branch,
        // doctor and service the WhatsApp call names explicitly.
        requireContext: jest.fn().mockResolvedValue({
          tenantId: CLINIC,
          branchId: BRANCH,
          staffId: DOCTOR,
          serviceIds: [SERVICE],
          aiConversationId: 'conv-web',
        }),
        patchSelection: jest.fn().mockResolvedValue({}),
      } as never,
      {} as never,
      { getCorrelationId: () => null } as never,
      { get: jest.fn().mockResolvedValue({}) } as never,
      {} as never,
    );
  });

  afterEach(() => jest.clearAllMocks());

  /** The same question, asked through both assistants. */
  const askBoth = async (extra: Record<string, unknown> = {}) => {
    const web = (await dispatcher.execute(
      GUEST_CTX,
      call(AI_TOOL.SEARCH_PUBLIC_AVAILABILITY, extra),
    )) as Record<string, unknown>;
    const wa = (await dispatcher.execute(
      WHATSAPP_CTX,
      call(AI_TOOL.CHECK_AVAILABILITY, {
        branchId: BRANCH,
        staffId: DOCTOR,
        serviceIds: [SERVICE],
        ...extra,
      }),
    )) as Record<string, unknown>;
    return { web, wa };
  };

  const localTimes = (r: Record<string, unknown>, key = 'days') =>
    (r[key] as { slots: { localTime: string }[] }[]).flatMap((d) =>
      d.slots.map((s) => s.localTime),
    );

  it('a bookable day: identical slots, sized by the service, minus existing bookings', async () => {
    const date = ymd(3);
    // 11:00–11:30 local is booked.
    appointments.find.mockResolvedValue([
      {
        id: 'a1',
        start_at: new Date(`${date}T08:00:00.000Z`),
        end_at: new Date(`${date}T08:30:00.000Z`),
      },
    ]);

    const { web, wa } = await askBoth({ date });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.success).toBe(true);
    expect(web.appointmentMinutes).toBe(30);
    expect(localTimes(web)).toEqual([
      '10:00',
      '10:30',
      '11:30',
      '12:00',
      '12:30',
    ]);
  });

  it("every displayed slot passes the booking gate's own check", async () => {
    const date = ymd(2);
    const { web } = await askBoth({ date });

    const slots = (web.days as { slots: { startAt: string }[] }[]).flatMap(
      (d) => d.slots,
    );
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) {
      const v = await availability.verifySlot(CLINIC, {
        branchId: BRANCH,
        staffId: DOCTOR,
        start: new Date(s.startAt),
        minutes: 30,
      });
      expect(v.bookable).toBe(true);
    }
  });

  it('a day the doctor does not work: same reason, same alternatives', async () => {
    const date = ymd(3);
    workdays = workdays.filter((d) => d !== weekdayOf(date));

    const { web, wa } = await askBoth({ date });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.requestedDayReason).toBe(DAY_REASON.NOT_WORKING_THAT_DAY);
    expect((web.nextAvailable as unknown[]).length).toBeGreaterThan(0);
  });

  it('a holiday: same reason on both', async () => {
    const date = ymd(4);
    holidayService.findForDate.mockImplementation(
      async (_t: string, _b: string, d: string) =>
        d === date ? [{ id: 'h' }] : [],
    );
    holidayService.findCandidates.mockResolvedValue([
      { id: 'h', date, is_recurring: false, branch: null },
    ]);

    const { web, wa } = await askBoth({ date });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.requestedDayReason).toBe(DAY_REASON.HOLIDAY);
  });

  it("a past date is named as past on both — never answered with today's times", async () => {
    const { web, wa } = await askBoth({ date: ymd(-5) });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.requestedDayReason).toBe('date_in_past');
    expect(web.days).toEqual([]);
  });

  it(`a date beyond the ${PUBLIC_AVAILABILITY_HORIZON_DAYS}-day booking horizon is refused on both`, async () => {
    const { web, wa } = await askBoth({
      date: ymd(PUBLIC_AVAILABILITY_HORIZON_DAYS + 5),
    });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.requestedDayReason).toBe('beyond_booking_horizon');
    // Nothing offered is outside the horizon.
    const last = ymd(PUBLIC_AVAILABILITY_HORIZON_DAYS - 1);
    for (const d of web.nextAvailable as { date: string }[]) {
      expect(d.date <= last).toBe(true);
    }
  });

  it('the open-ended "when is the doctor free?" is identical', async () => {
    const { web, wa } = await askBoth();

    expect(visible(wa)).toEqual(visible(web));
    expect(web.slotCount).toBeGreaterThan(0);
  });

  it('a doctor who only works at another branch: same explanation, no day-by-day search', async () => {
    staffSchedule.hasAnySchedule.mockImplementation(
      async (_t: string, _s: string, branchId?: string) =>
        branchId === undefined,
    );
    workdays = [];

    const { web, wa } = await askBoth({ date: ymd(3) });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.requestedDayReason).toBe(DAY_REASON.NOT_AT_BRANCH);
    expect(web.nextAvailable).toEqual([]);
  });

  it('a lookup FAILURE is reported as a failure on both — never as "unavailable"', async () => {
    staffSchedule.getAvailability.mockRejectedValue(
      new Error('connection terminated unexpectedly'),
    );

    const { web, wa } = await askBoth({ date: ymd(3) });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.success).toBe(false);
    expect(web.errorCode).toBe('AVAILABILITY_LOOKUP_FAILED');
    expect(web.guidance).toContain(
      'never tell the patient the doctor is unavailable',
    );
    expect(web).not.toHaveProperty('requestedDayReason');
  });

  it('a service the doctor does not perform is refused identically, before any time is computed', async () => {
    serviceSelection.mockResolvedValue({
      minutes: 30,
      notOfferedAtBranch: [],
      notOfferedByDoctor: [SERVICE],
    });
    const spy = jest.spyOn(availability, 'rangeWindows');

    const { web, wa } = await askBoth({ date: ymd(3) });

    expect(visible(wa)).toEqual(visible(web));
    expect(web.errorCode).toBe('SERVICE_NOT_OFFERED_BY_DOCTOR');
    expect(spy).not.toHaveBeenCalled();
    // Both resolved the duration with the doctor, in the doctor's own clinic.
    expect(serviceSelection).toHaveBeenCalledTimes(2);
    for (const args of serviceSelection.mock.calls) {
      expect(args).toEqual([CLINIC, BRANCH, [SERVICE], { staffId: DOCTOR }]);
    }
  });

  it('both call the ONE engine with the same arguments', async () => {
    const spy = jest.spyOn(availability, 'rangeWindows');

    await askBoth({ date: ymd(3) });

    expect(spy).toHaveBeenCalledTimes(2);
    const [[t1, p1], [t2, p2]] = spy.mock.calls;
    expect(t1).toBe(CLINIC);
    expect(t2).toBe(CLINIC);
    const { notBefore: _n1, ...rest1 } = p1;
    const { notBefore: _n2, ...rest2 } = p2;
    expect(rest2).toEqual(rest1);
  });

  it('no stale answer: a booking made between two questions is reflected immediately', async () => {
    const date = ymd(3);
    const before = await askBoth({ date });
    expect(localTimes(before.web)).toContain('10:00');

    appointments.find.mockResolvedValue([
      {
        id: 'new',
        start_at: new Date(`${date}T07:00:00.000Z`),
        end_at: new Date(`${date}T07:30:00.000Z`),
      },
    ]);
    const after = await askBoth({ date });

    expect(localTimes(after.web)).not.toContain('10:00');
    expect(visible(after.wa)).toEqual(visible(after.web));
  });
});
