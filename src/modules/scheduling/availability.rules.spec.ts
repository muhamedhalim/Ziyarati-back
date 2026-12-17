import { Test, TestingModule } from '@nestjs/testing';
import { rosterEntry } from '../../../test/utils/staff-roster';
import { getRepositoryToken } from '@nestjs/typeorm';

import {
  AvailabilityService,
  DAY_REASON,
  PUBLIC_AVAILABILITY_HORIZON_DAYS,
} from './availability.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { AppointmentStatus } from '../../entities/enums';
import { SchedulingRefService } from './scheduling-ref.service';
import { CalendarSlotService } from './calendar-slot.service';
import { BlockedSlotService } from './blocked-slot.service';
import { HolidayService } from './holiday.service';
import { StaffScheduleService } from '../staff/staff-schedule.service';
import { StaffTimeOffService } from '../staff/staff-time-off.service';
import {
  BookabilityReason,
  OCCUPYING_APPOINTMENT_STATUSES,
} from './scheduling.constants';
import {
  branchOpenWindowsForWeekday,
  clipShiftToBranchHours,
} from './branch-hours';
import { zonedYmd } from './timezone.util';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const BRANCH_A = 'branch-a';
const BRANCH_B = 'branch-b';
const STAFF = 's1';

/**
 * The availability RULES, one scenario each, at the layer that decides them
 * (`AvailabilityService`) — the single engine both chatbots and the booking
 * gate call. Facts are mocked at the repository/service seam; every rule that
 * turns them into slots is the real code.
 *
 * Fixed calendar dates are in 2027 and only used where nothing compares them
 * to "now"; anything that does (past slots, the booking horizon) is relative.
 */
describe('AvailabilityService — availability rules', () => {
  let service: AvailabilityService;
  let appointments: MockRepository;
  let tenantSettings: MockRepository;
  let refs: { getBranch: jest.Mock; getStaff: jest.Mock };
  let slotService: { findAvailableForDay: jest.Mock };
  let blockedService: { findOverlapping: jest.Mock };
  let holidayService: { findForDate: jest.Mock; findCandidates: jest.Mock };
  let staffSchedule: {
    getAvailability: jest.Mock;
    hasAnySchedule: jest.Mock;
    branchOpenWindows: jest.Mock;
  };
  let staffTimeOff: { isOffOn: jest.Mock; findOverlappingRange: jest.Mock };

  /** branchId → timezone. */
  let zones: Record<string, string>;
  /** branchId → weekday (0=Sun…6) → local 'HH:MM' windows the roster reports. */
  let roster: Record<string, Record<number, { start: string; end: string }[]>>;

  const weekday = (ymd: string) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  };

  const appt = (startIso: string, endIso: string, id = startIso) => ({
    id,
    start_at: new Date(startIso),
    end_at: new Date(endIso),
  });

  beforeEach(async () => {
    zones = { [BRANCH_A]: 'Asia/Riyadh', [BRANCH_B]: 'Asia/Riyadh' };
    roster = {};
    appointments = createMockRepository();
    appointments.find.mockResolvedValue([]);
    tenantSettings = createMockRepository();
    tenantSettings.findOne.mockResolvedValue(null);
    refs = {
      getBranch: jest.fn(async (_t: string, id: string) => ({
        id,
        timezone: zones[id],
      })),
      getStaff: jest
        .fn()
        .mockResolvedValue({ id: STAFF, is_available_for_booking: true }),
    };
    slotService = { findAvailableForDay: jest.fn().mockResolvedValue([]) };
    blockedService = { findOverlapping: jest.fn().mockResolvedValue([]) };
    holidayService = {
      findForDate: jest.fn().mockResolvedValue([]),
      findCandidates: jest.fn().mockResolvedValue([]),
    };
    staffSchedule = {
      getAvailability: jest.fn(
        async (_t: string, branchId: string, dateStr: string) => {
          const windows = roster[branchId]?.[weekday(dateStr)] ?? [];
          return {
            open: true,
            staff: windows.length ? [rosterEntry(STAFF, windows)] : [],
          };
        },
      ),
      // Default: the doctor has schedules, at every branch asked about.
      hasAnySchedule: jest.fn().mockResolvedValue(true),
      branchOpenWindows: jest.fn().mockResolvedValue(null),
    };
    staffTimeOff = {
      isOffOn: jest.fn().mockResolvedValue(false),
      findOverlappingRange: jest.fn().mockResolvedValue([]),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AvailabilityService,
        { provide: getRepositoryToken(Appointment), useValue: appointments },
        {
          provide: getRepositoryToken(TenantSetting),
          useValue: tenantSettings,
        },
        { provide: SchedulingRefService, useValue: refs },
        { provide: CalendarSlotService, useValue: slotService },
        { provide: BlockedSlotService, useValue: blockedService },
        { provide: HolidayService, useValue: holidayService },
        { provide: StaffScheduleService, useValue: staffSchedule },
        { provide: StaffTimeOffService, useValue: staffTimeOff },
      ],
    }).compile();
    service = moduleRef.get(AvailabilityService);
  });

  afterEach(() => jest.clearAllMocks());

  const day = (
    date: string,
    slotMinutes?: number,
    branchId = BRANCH_A,
    notBefore?: Date,
  ) =>
    service.windows(
      TENANT,
      { branchId, staffId: STAFF, date, slotMinutes } as never,
      { notBefore },
    );

  /** Local 'HH:MM' of each window start, in the branch's zone. */
  const localStarts = (
    windows: { startTime: string }[],
    zone = 'Asia/Riyadh',
  ) =>
    windows.map((w) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(w.startTime)),
    );

  // 2027-01-04 is a Monday; 2027-01-05 a Tuesday.
  const MON = '2027-01-04';
  const TUE = '2027-01-05';

  it('a doctor available during working hours gets slots inside them only', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    const res = await day(MON, 30);

    expect(res.available).toBe(true);
    expect(localStarts(res.windows)).toEqual([
      '10:00',
      '10:30',
      '11:00',
      '11:30',
    ]);
    // Riyadh is UTC+3: 10:00 local is 07:00Z.
    expect(res.windows[0].startTime).toBe('2027-01-04T07:00:00.000Z');
    expect(res.windows.at(-1)!.endTime).toBe('2027-01-04T09:00:00.000Z');
  });

  it('a doctor not rostered that day is "not working", not "fully booked"', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    const res = await day(TUE, 30);

    expect(res.available).toBe(false);
    expect(res.reason).toBe(DAY_REASON.NOT_WORKING_THAT_DAY);
    expect(res.reasonCode).toBe(BookabilityReason.OUTSIDE_WORKING_HOURS);
  });

  it('a rostered day with every slot taken is "fully booked"', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };
    appointments.find.mockResolvedValue([
      appt('2027-01-04T07:00:00.000Z', '2027-01-04T09:00:00.000Z'),
    ]);

    const res = await day(MON, 30);

    expect(res.reason).toBe(DAY_REASON.FULLY_BOOKED);
    expect(res.reasonCode).toBe(BookabilityReason.OCCUPIED);
  });

  it('a break inside working hours (split shift, or a blocked period) is never offered', async () => {
    // Split shift 10–12 and 13–15 with a lunch break between.
    roster[BRANCH_A] = {
      1: [
        { start: '10:00', end: '12:00' },
        { start: '13:00', end: '15:00' },
      ],
    };
    // Plus a blocked 30 minutes at 14:00.
    blockedService.findOverlapping.mockResolvedValue([
      {
        start_time: new Date('2027-01-04T11:00:00.000Z'),
        end_time: new Date('2027-01-04T11:30:00.000Z'),
      },
    ]);

    const res = await day(MON, 60);

    expect(localStarts(res.windows)).toEqual(['10:00', '11:00', '13:00']);
  });

  it('a holiday and a leave day are named as such', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    holidayService.findForDate.mockResolvedValueOnce([{ id: 'h1' }]);
    expect((await day(MON, 30)).reason).toBe(DAY_REASON.HOLIDAY);

    staffTimeOff.isOffOn.mockResolvedValueOnce(true);
    expect((await day(MON, 30)).reason).toBe(DAY_REASON.TIME_OFF);
  });

  it("a doctor at two branches gets each branch's own hours, and a booking at one blocks the other", async () => {
    roster[BRANCH_A] = { 1: [{ start: '09:00', end: '12:00' }] };
    roster[BRANCH_B] = { 1: [{ start: '16:00', end: '19:00' }] };
    // Booked 17:00–18:00 (14:00Z) — the query is by DOCTOR, so it counts at both.
    appointments.find.mockResolvedValue([
      appt('2027-01-04T14:00:00.000Z', '2027-01-04T15:00:00.000Z'),
    ]);

    const a = await day(MON, 60, BRANCH_A);
    const b = await day(MON, 60, BRANCH_B);

    expect(localStarts(a.windows)).toEqual(['09:00', '10:00', '11:00']);
    expect(localStarts(b.windows)).toEqual(['16:00', '18:00']);
    // A person cannot be in two places at once: occupancy is staff-scoped,
    // never branch-filtered (matches the appointments_no_overlap constraint).
    for (const [args] of appointments.find.mock.calls) {
      expect(args.where.staff).toEqual({ id: STAFF });
      expect(args.where.branch).toBeUndefined();
    }
  });

  it('a doctor whose schedules are only at ANOTHER branch is "not at this branch"', async () => {
    roster[BRANCH_B] = { 1: [{ start: '16:00', end: '19:00' }] };
    staffSchedule.hasAnySchedule.mockImplementation(
      async (_t: string, _s: string, branchId?: string) =>
        branchId === undefined || branchId === BRANCH_B,
    );

    const res = await day(MON, 30, BRANCH_A);

    expect(res.reason).toBe(DAY_REASON.NOT_AT_BRANCH);
  });

  it('different service durations size the grid differently', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    expect(localStarts((await day(MON, 30)).windows)).toEqual([
      '10:00',
      '10:30',
      '11:00',
      '11:30',
    ]);
    expect(localStarts((await day(MON, 45)).windows)).toEqual([
      '10:00',
      '10:45',
    ]);
  });

  it('an appointment partially overlapping a service-length slot removes that slot', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };
    // 10:20–10:50 local.
    appointments.find.mockResolvedValue([
      appt('2027-01-04T07:20:00.000Z', '2027-01-04T07:50:00.000Z'),
    ]);

    const res = await day(MON, 45);

    // 10:00–10:20 is too short for 45 minutes; the grid resumes at 10:50.
    expect(localStarts(res.windows)).toEqual(['10:50']);
  });

  it('cancelled and no-show appointments never block a slot', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    await day(MON, 30);

    expect(OCCUPYING_APPOINTMENT_STATUSES).not.toContain(
      AppointmentStatus.CANCELLED,
    );
    expect(OCCUPYING_APPOINTMENT_STATUSES).not.toContain(
      AppointmentStatus.NO_SHOW,
    );
    // ...and that list is exactly what the occupancy query filters on.
    const where = appointments.find.mock.calls[0][0].where;
    expect(where.status.value).toEqual(OCCUPYING_APPOINTMENT_STATUSES);
  });

  it('converts local working hours to UTC per date, across daylight saving time', async () => {
    zones[BRANCH_A] = 'America/New_York';
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '11:00' }] };

    // Winter (EST, UTC-5) and summer (EDT, UTC-4) Mondays.
    const winter = await day('2027-01-04', 60);
    const summer = await day('2027-07-05', 60);

    expect(winter.windows[0].startTime).toBe('2027-01-04T15:00:00.000Z');
    expect(summer.windows[0].startTime).toBe('2027-07-05T14:00:00.000Z');
    expect(summer.timezone).toBe('America/New_York');
  });

  it('never offers a slot that has already started', async () => {
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    // "Now" is 10:40 local on that Monday: 10:00 and 10:30 are gone.
    const res = await day(
      MON,
      30,
      BRANCH_A,
      new Date('2027-01-04T07:40:00.000Z'),
    );
    expect(localStarts(res.windows)).toEqual(['11:00', '11:30']);

    // After the day's hours: the reason says so.
    const after = await day(
      MON,
      30,
      BRANCH_A,
      new Date('2027-01-04T10:00:00.000Z'),
    );
    expect(after.reason).toBe(DAY_REASON.DAY_ALREADY_PAST);
  });

  it('no working hours configured at all is "unknown", never a guessed day off', async () => {
    staffSchedule.hasAnySchedule.mockResolvedValue(false);

    const res = await day(MON, 30);

    expect(res.reason).toBe(DAY_REASON.SCHEDULE_UNKNOWN);
    expect(res.windows).toEqual([]);
  });

  it('a range reads the schedule footprint once, not once per empty day', async () => {
    // Works only Mondays: 13 of 14 days are empty.
    roster[BRANCH_A] = { 1: [{ start: '10:00', end: '12:00' }] };

    const res = await service.rangeWindows(TENANT, {
      branchId: BRANCH_A,
      staffId: STAFF,
      fromDate: '2027-01-05',
      toDate: '2027-01-18',
      slotMinutes: 30,
    });

    expect(res.days).toHaveLength(14);
    expect(res.days.filter((d) => d.available)).toHaveLength(2);
    // anywhere? + at this branch? — two reads for the whole range.
    expect(staffSchedule.hasAnySchedule).toHaveBeenCalledTimes(2);
  });

  // ── The selection-time verifier the website flow uses ─────────────────────

  describe('verifySlot — a time is accepted only if the engine would offer it', () => {
    /** A date in the bookable horizon, rostered 10:00–12:00 every day. */
    let date: string;
    const at = (hhmm: string) => new Date(`${date}T${hhmm}:00.000+03:00`);

    beforeEach(() => {
      const all = [{ start: '10:00', end: '12:00' }];
      roster[BRANCH_A] = Object.fromEntries(
        [0, 1, 2, 3, 4, 5, 6].map((d) => [d, all]),
      );
      date = zonedYmd(new Date(Date.now() + 2 * 86_400_000), 'Asia/Riyadh');
    });

    const verify = (start: Date, minutes = 30) =>
      service.verifySlot(TENANT, {
        branchId: BRANCH_A,
        staffId: STAFF,
        start,
        minutes,
      });

    it('accepts an offered slot', async () => {
      expect((await verify(at('10:30'))).bookable).toBe(true);
    });

    it('refuses a time the model invented outside working hours', async () => {
      const res = await verify(at('03:00'));
      expect(res.bookable).toBe(false);
      expect(res.reasonCodes).toContain(
        BookabilityReason.OUTSIDE_WORKING_HOURS,
      );
    });

    it('refuses a slot whose END runs past the shift (service longer than what is left)', async () => {
      expect((await verify(at('11:30'), 45)).bookable).toBe(false);
    });

    it('refuses a slot taken since it was listed', async () => {
      appointments.find.mockResolvedValue([
        appt(at('10:30').toISOString(), at('11:00').toISOString()),
      ]);
      const res = await verify(at('10:30'));
      expect(res.bookable).toBe(false);
      expect(res.reasonCodes).toContain(BookabilityReason.OCCUPIED);
    });

    it('refuses a past time without querying anything', async () => {
      const res = await verify(new Date(Date.now() - 60_000));
      expect(res.bookable).toBe(false);
      expect(appointments.find).not.toHaveBeenCalled();
    });

    it(`refuses a time beyond the ${PUBLIC_AVAILABILITY_HORIZON_DAYS}-day horizon`, async () => {
      const far = new Date(
        Date.now() + (PUBLIC_AVAILABILITY_HORIZON_DAYS + 2) * 86_400_000,
      );
      const res = await verify(far);
      expect(res.bookable).toBe(false);
    });
  });
});

describe('branch-hours — the ONE schedule ∩ branch-hours rule', () => {
  const rows = [
    // Branch open Sun–Thu 09:00–17:00; Friday explicitly closed; Saturday unlisted.
    ...[0, 1, 2, 3, 4].map((d) => ({
      day_of_week: d,
      start_time: '09:00',
      end_time: '17:00',
      is_closed: false,
    })),
    { day_of_week: 5, start_time: '00:00', end_time: '00:00', is_closed: true },
  ];
  const shift = { start: 8 * 60, end: 18 * 60 };

  it('clips a shift to the branch window', () => {
    expect(
      clipShiftToBranchHours(shift, branchOpenWindowsForWeekday(rows, 1)),
    ).toEqual([{ start: 9 * 60, end: 17 * 60 }]);
  });

  it('a closed day and an UNLISTED day of a configured branch are both closed', () => {
    expect(
      clipShiftToBranchHours(shift, branchOpenWindowsForWeekday(rows, 5)),
    ).toEqual([]);
    // The roster SQL this replaced showed Saturday as a working day here.
    expect(
      clipShiftToBranchHours(shift, branchOpenWindowsForWeekday(rows, 6)),
    ).toEqual([]);
  });

  it('a branch with no hours configured imposes nothing', () => {
    expect(
      clipShiftToBranchHours(shift, branchOpenWindowsForWeekday([], 6)),
    ).toEqual([shift]);
  });
});
