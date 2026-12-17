import { Test, TestingModule } from '@nestjs/testing';
import { rosterEntry } from '../../../test/utils/staff-roster';
import { getRepositoryToken } from '@nestjs/typeorm';

import { AvailabilityService } from './availability.service';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { SchedulingRefService } from './scheduling-ref.service';
import { CalendarSlotService } from './calendar-slot.service';
import { BlockedSlotService } from './blocked-slot.service';
import { HolidayService } from './holiday.service';
import { StaffScheduleService } from '../staff/staff-schedule.service';
import { StaffTimeOffService } from '../staff/staff-time-off.service';
import { ErrorCode } from '../../common/errors';
import { BookabilityReason } from './scheduling.constants';
import {
  createMockRepository,
  MockRepository,
} from '../../../test/utils/mock-factories';

const TENANT = 't1';
const BRANCH = 'b1';
const STAFF = 's1';
const START = new Date('2026-07-01T10:00:00.000Z');
const END = new Date('2026-07-01T10:30:00.000Z');

describe('AvailabilityService.assertBookable', () => {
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

  /** A calendar slot covering the whole day → positive availability covers the booking. */
  const fullDaySlot = () =>
    slotService.findAvailableForDay.mockResolvedValue([
      {
        start_time: new Date('2000-01-01T00:00:00Z'),
        end_time: new Date('2100-01-01T00:00:00Z'),
      },
    ]);

  /** Turn the per-clinic strict working-hours rule on for this test. */
  const enforceWorkingHours = (on: boolean) =>
    tenantSettings.findOne.mockResolvedValue(
      on ? { id: 'ts1', enforce_staff_working_hours: true } : null,
    );

  beforeEach(async () => {
    appointments = createMockRepository();
    // No settings row by default → falls back to the migration-safe default
    // (working-hours gate skipped when nothing is configured).
    tenantSettings = createMockRepository();
    refs = {
      getBranch: jest.fn().mockResolvedValue({ id: BRANCH, timezone: 'UTC' }),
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
      getAvailability: jest.fn().mockResolvedValue(null),
      // No employee-specific working-days set by default — preserves the
      // pre-existing unrestricted default for staff nobody has configured.
      hasAnySchedule: jest.fn().mockResolvedValue(false),
      // Branch hours not configured: the branch imposes no constraint.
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

  const assert = (start = START, end = END) =>
    service.assertBookable(TENANT, BRANCH, STAFF, start, end, {});

  it('rejects an invalid window (end <= start) with 422', async () => {
    await expect(assert(END, START)).rejects.toMatchObject({
      code: ErrorCode.UNPROCESSABLE_ENTITY,
    });
  });

  it('passes when the window is clear and within positive availability', async () => {
    fullDaySlot();
    await expect(assert()).resolves.toBeUndefined();
  });

  // P2 (Phase 6) — `create()` already validated these exact rows a moment
  // earlier; skipping the re-fetch when the caller supplies them is the
  // measured 4-statement-per-booking reduction. Every OTHER test in this
  // file calls `assert()` with `{}` and so still exercises the original
  // unconditional `refs.getBranch`/`getStaff` path unchanged.
  describe('preloaded branch/staff (P2 / Phase 6)', () => {
    it('skips refs.getBranch/getStaff entirely when both are supplied, and still evaluates correctly', async () => {
      fullDaySlot();
      await expect(
        service.assertBookable(TENANT, BRANCH, STAFF, START, END, {
          preloadedBranch: { timezone: 'UTC' },
          preloadedStaff: { is_available_for_booking: true },
        }),
      ).resolves.toBeUndefined();
      expect(refs.getBranch).not.toHaveBeenCalled();
      expect(refs.getStaff).not.toHaveBeenCalled();
    });

    it('still rejects an inactive preloaded staff member — the field is actually read, not ignored', async () => {
      fullDaySlot();
      await expect(
        service.assertBookable(TENANT, BRANCH, STAFF, START, END, {
          preloadedStaff: { is_available_for_booking: false },
        }),
      ).rejects.toMatchObject({ code: ErrorCode.STAFF_NOT_AVAILABLE });
      // No `preloadedBranch` in this case — falls back to refs.getBranch,
      // proving the two preload fields are independent, not all-or-nothing.
      expect(refs.getBranch).toHaveBeenCalled();
      expect(refs.getStaff).not.toHaveBeenCalled();
    });

    it('falls back to refs.getBranch/getStaff exactly as before when neither is supplied', async () => {
      fullDaySlot();
      await expect(assert()).resolves.toBeUndefined();
      expect(refs.getBranch).toHaveBeenCalledWith(TENANT, BRANCH);
      expect(refs.getStaff).toHaveBeenCalledWith(TENANT, STAFF);
    });
  });

  it('rejects when the staff member is not bookable', async () => {
    fullDaySlot();
    refs.getStaff.mockResolvedValueOnce({
      id: STAFF,
      is_available_for_booking: false,
    });
    await expect(assert()).rejects.toMatchObject({
      code: ErrorCode.STAFF_NOT_AVAILABLE,
      publicContext: { reasonCodes: [BookabilityReason.STAFF_INACTIVE] },
    });
  });

  it('rejects on a holiday', async () => {
    fullDaySlot();
    holidayService.findForDate.mockResolvedValueOnce([
      { id: 'h1', name: 'Eid', date: '2026-07-01' },
    ]);
    await expect(assert()).rejects.toMatchObject({
      code: ErrorCode.STAFF_NOT_AVAILABLE,
      publicContext: { reasonCodes: [BookabilityReason.HOLIDAY] },
    });
  });

  it('rejects when the staff member is on time off', async () => {
    fullDaySlot();
    staffTimeOff.isOffOn.mockResolvedValueOnce(true);
    await expect(assert()).rejects.toMatchObject({
      code: ErrorCode.STAFF_NOT_AVAILABLE,
      publicContext: { reasonCodes: [BookabilityReason.TIME_OFF] },
    });
  });

  it('rejects when the window overlaps a blocked period', async () => {
    fullDaySlot();
    blockedService.findOverlapping.mockResolvedValueOnce([
      { start_time: START, end_time: END },
    ]);
    await expect(assert()).rejects.toMatchObject({
      code: ErrorCode.STAFF_NOT_AVAILABLE,
      publicContext: { reasonCodes: [BookabilityReason.BLOCKED] },
    });
  });

  it('rejects when an occupying appointment overlaps (double-booking)', async () => {
    fullDaySlot();
    appointments.find.mockResolvedValueOnce([
      { id: 'occ-1', start_at: START, end_at: END },
    ]);
    await expect(assert()).rejects.toMatchObject({
      code: ErrorCode.STAFF_NOT_AVAILABLE,
      publicContext: { reasonCodes: [BookabilityReason.OCCUPIED] },
    });
  });

  it('never leaks the occupying appointment ids to the client', async () => {
    fullDaySlot();
    appointments.find.mockResolvedValueOnce([
      { id: 'occ-1', start_at: START, end_at: END },
    ]);
    await expect(assert()).rejects.toMatchObject({
      publicContext: expect.not.objectContaining({
        occupyingAppointmentIds: expect.anything(),
      }),
    });
  });

  it('reports every failing rule at once, not just the first', async () => {
    fullDaySlot();
    staffTimeOff.isOffOn.mockResolvedValueOnce(true);
    appointments.find.mockResolvedValueOnce([
      { id: 'occ-1', start_at: START, end_at: END },
    ]);
    await expect(assert()).rejects.toMatchObject({
      publicContext: {
        reasonCodes: [BookabilityReason.TIME_OFF, BookabilityReason.OCCUPIED],
      },
    });
  });

  it('uses the transaction manager for the occupancy check when supplied', async () => {
    fullDaySlot();
    const txRepo = createMockRepository();
    txRepo.find.mockResolvedValue([]);
    txRepo.findOne.mockResolvedValue(null);
    const mgr = { getRepository: jest.fn().mockReturnValue(txRepo) };

    await service.assertBookable(TENANT, BRANCH, STAFF, START, END, {
      manager: mgr as any,
    });

    expect(mgr.getRepository).toHaveBeenCalledWith(Appointment);
    expect(txRepo.find).toHaveBeenCalled();
    expect(appointments.find).not.toHaveBeenCalled(); // not the non-tx repo
  });

  describe('occupancy scope', () => {
    it('does NOT filter by branch when checking one staff member — a person cannot be in two branches at once', async () => {
      fullDaySlot();
      await assert();
      const where = appointments.find.mock.calls[0][0].where;
      expect(where.staff).toEqual({ id: STAFF });
      expect(where.branch).toBeUndefined();
    });

    it('DOES filter by branch for the branch-level summary (no staff)', async () => {
      fullDaySlot();
      await service.summary(TENANT, {
        branchId: BRANCH,
        date: '2026-07-01',
      } as any);
      const where = appointments.find.mock.calls[0][0].where;
      expect(where.branch).toEqual({ id: BRANCH });
      expect(where.staff).toBeUndefined();
    });
  });

  describe('no per-staff buffer — spacing is the service duration', () => {
    // The per-staff `booking_buffer_minutes` was removed: the gap between two
    // appointments is exactly the duration of the booked service, so the
    // occupancy test is the plain half-open overlap that the
    // `appointments_no_overlap` DB constraint and the slot lists already use.

    it('queries occupancy with the exact [start, end) bounds — nothing widened', async () => {
      fullDaySlot();
      await assert();
      const where = appointments.find.mock.calls[0][0].where;
      expect(where.start_at.value).toEqual(END);
      expect(where.end_at.value).toEqual(START);
    });

    it('ignores a legacy non-zero buffer still stored on the staff row', async () => {
      fullDaySlot();
      refs.getStaff.mockResolvedValueOnce({
        id: STAFF,
        is_available_for_booking: true,
        booking_buffer_minutes: 30,
      });
      await assert();
      const where = appointments.find.mock.calls[0][0].where;
      expect(where.start_at.value).toEqual(END);
      expect(where.end_at.value).toEqual(START);
    });

    it('allows a booking that starts exactly when the previous one ends (back-to-back)', async () => {
      fullDaySlot();
      // A real DB excludes a row ending exactly at START (end_at > START is
      // false), so the scripted result is empty.
      appointments.find.mockResolvedValueOnce([]);
      await expect(assert()).resolves.toBeUndefined();
    });

    it('still rejects a genuine overlap', async () => {
      fullDaySlot();
      appointments.find.mockResolvedValueOnce([
        {
          id: 'occ-1',
          start_at: new Date(START.getTime() - 10 * 60_000),
          end_at: new Date(START.getTime() + 10 * 60_000),
        },
      ]);
      await expect(assert()).rejects.toMatchObject({
        code: ErrorCode.STAFF_NOT_AVAILABLE,
        publicContext: { reasonCodes: [BookabilityReason.OCCUPIED] },
      });
    });
  });

  describe('per-tenant working-hours enforcement', () => {
    // No positive availability at all: no calendar slot, no staff schedule.
    const nothingConfigured = () => {
      slotService.findAvailableForDay.mockResolvedValue([]);
      staffSchedule.getAvailability.mockResolvedValue(null);
    };

    it('allows an unconfigured day when the clinic has not opted in (default)', async () => {
      nothingConfigured();
      enforceWorkingHours(false);
      await expect(assert()).resolves.toBeUndefined();
    });

    it('rejects an unconfigured day when the clinic HAS opted in', async () => {
      nothingConfigured();
      enforceWorkingHours(true);
      await expect(assert()).rejects.toMatchObject({
        code: ErrorCode.STAFF_NOT_AVAILABLE,
        publicContext: {
          reasonCodes: [BookabilityReason.OUTSIDE_WORKING_HOURS],
        },
      });
    });

    it('still rejects a window outside a CONFIGURED schedule regardless of the flag', async () => {
      slotService.findAvailableForDay.mockResolvedValue([]);
      staffSchedule.getAvailability.mockResolvedValue({
        open: true,
        staff: [rosterEntry(STAFF, [{ start: '13:00', end: '17:00' }])],
      });
      enforceWorkingHours(false); // opted OUT — the gate still applies here
      await expect(assert()).rejects.toMatchObject({
        publicContext: {
          reasonCodes: [BookabilityReason.OUTSIDE_WORKING_HOURS],
        },
      });
    });

    it("rejects a day OUTSIDE the employee's own working-days set, even with the tenant flag off", async () => {
      // The staff member has an explicit weekly schedule (e.g. Mon/Wed/Fri),
      // but nothing at all for the requested day — no calendar slot either.
      nothingConfigured();
      staffSchedule.hasAnySchedule.mockResolvedValue(true);
      enforceWorkingHours(false);
      await expect(assert()).rejects.toMatchObject({
        code: ErrorCode.STAFF_NOT_AVAILABLE,
        publicContext: {
          reasonCodes: [BookabilityReason.OUTSIDE_WORKING_HOURS],
        },
      });
    });

    it('keeps a staff member with NO configured schedule unrestricted even if OTHER staff use the feature', async () => {
      nothingConfigured();
      staffSchedule.hasAnySchedule.mockResolvedValue(false);
      enforceWorkingHours(false);
      await expect(assert()).resolves.toBeUndefined();
    });

    // Settings audit 2026-12-11 (T-01): branch hours bound EVERY booking,
    // including a staff member with no schedule of their own. START is
    // Wednesday 2026-07-01 10:00 UTC (the branch zone in this spec).
    describe('branch opening hours bound a staff member with no schedule', () => {
      it('allows a window inside the branch hours', async () => {
        nothingConfigured();
        enforceWorkingHours(false);
        staffSchedule.branchOpenWindows.mockResolvedValue([
          { start: 9 * 60, end: 17 * 60 },
        ]);
        await expect(assert()).resolves.toBeUndefined();
      });

      it('rejects a window outside the branch hours, naming the branch', async () => {
        nothingConfigured();
        enforceWorkingHours(false);
        staffSchedule.branchOpenWindows.mockResolvedValue([
          { start: 13 * 60, end: 17 * 60 },
        ]);
        await expect(assert()).rejects.toMatchObject({
          code: ErrorCode.STAFF_NOT_AVAILABLE,
          publicContext: {
            reasonCodes: [BookabilityReason.OUTSIDE_WORKING_HOURS],
            reasons: ["the window is outside the branch's opening hours"],
          },
        });
      });

      it('rejects a day the branch is closed (unlisted weekday)', async () => {
        nothingConfigured();
        enforceWorkingHours(false);
        staffSchedule.branchOpenWindows.mockResolvedValue([]);
        await expect(assert()).rejects.toMatchObject({
          publicContext: {
            reasonCodes: [BookabilityReason.OUTSIDE_WORKING_HOURS],
          },
        });
      });

      it('asks for the branch-local weekday of the booking (Wednesday = 3)', async () => {
        nothingConfigured();
        await assert();
        expect(staffSchedule.branchOpenWindows).toHaveBeenCalledWith(
          TENANT,
          BRANCH,
          3,
        );
      });
    });

    // GAP-05 — the anonymous public channel is only ever offered configured slots.
    describe('requirePositiveAvailability (public channel)', () => {
      it('rejects a staff member with NO schedule even though the clinic default is permissive', async () => {
        nothingConfigured();
        staffSchedule.hasAnySchedule.mockResolvedValue(false);
        enforceWorkingHours(false);
        await expect(
          service.assertBookable(TENANT, BRANCH, STAFF, START, END, {
            requirePositiveAvailability: true,
          }),
        ).rejects.toMatchObject({
          code: ErrorCode.STAFF_NOT_AVAILABLE,
          publicContext: {
            reasonCodes: [BookabilityReason.OUTSIDE_WORKING_HOURS],
          },
        });
      });

      it('still allows a slot inside a configured window', async () => {
        fullDaySlot();
        await expect(
          service.assertBookable(TENANT, BRANCH, STAFF, START, END, {
            requirePositiveAvailability: true,
          }),
        ).resolves.toBeUndefined();
      });

      it('rejects a start beyond the 14-day public horizon', async () => {
        fullDaySlot();
        const far = new Date(Date.now() + 40 * 86_400_000);
        await expect(
          service.assertBookable(
            TENANT,
            BRANCH,
            STAFF,
            far,
            new Date(far.getTime() + 30 * 60_000),
            { requirePositiveAvailability: true },
          ),
        ).rejects.toMatchObject({ code: ErrorCode.STAFF_NOT_AVAILABLE });
      });
    });
  });

  describe('read endpoints', () => {
    const q = {
      branchId: BRANCH,
      staffId: STAFF,
      startTime: START.toISOString(),
      endTime: END.toISOString(),
    } as any;

    it('check() returns the evaluated window result', async () => {
      fullDaySlot();
      const res = await service.check(TENANT, q);
      expect(res.available).toBe(true);
      expect(res.window.startTime).toBe(START.toISOString());
    });

    it('validate() returns a boolean validity flag', async () => {
      fullDaySlot();
      const res = await service.validate(TENANT, q);
      expect(res.valid).toBe(true);
    });

    it('rejects missing required query params with VALIDATION_ERROR', async () => {
      await expect(
        service.check(TENANT, { branchId: BRANCH } as any),
      ).rejects.toMatchObject({
        code: ErrorCode.VALIDATION_ERROR,
      });
    });

    it('rejects an inverted time window with 422', async () => {
      await expect(
        service.check(TENANT, {
          ...q,
          startTime: END.toISOString(),
          endTime: START.toISOString(),
        }),
      ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ENTITY });
    });

    it('windows() returns free windows for a clear day', async () => {
      fullDaySlot();
      const res = await service.windows(TENANT, {
        branchId: BRANCH,
        staffId: STAFF,
        date: '2026-07-01',
      } as any);
      expect(res.available).toBe(true);
      expect(res.windows.length).toBeGreaterThan(0);
    });

    it('windows() short-circuits to unavailable on a holiday', async () => {
      holidayService.findForDate.mockResolvedValueOnce([
        { id: 'h1', name: 'Eid', date: '2026-07-01' },
      ]);
      const res = await service.windows(TENANT, {
        branchId: BRANCH,
        staffId: STAFF,
        date: '2026-07-01',
      } as any);
      expect(res.available).toBe(false);
      expect(res.reason).toBe('holiday');
    });

    it('summary() reports free/blocked/occupied minutes for a staff member', async () => {
      fullDaySlot();
      blockedService.findOverlapping.mockResolvedValueOnce([]);
      const res = await service.summary(TENANT, {
        branchId: BRANCH,
        staffId: STAFF,
        date: '2026-07-01',
      } as any);
      expect(res.holiday.isHoliday).toBe(false);
      expect(res.available.windows).toBeGreaterThan(0);
      expect(res.occupied.count).toBe(0);
    });

    it('summary() works at branch level (no staff) using calendar slots', async () => {
      fullDaySlot();
      const res = await service.summary(TENANT, {
        branchId: BRANCH,
        date: '2026-07-01',
      } as any);
      expect(res.staffId).toBeNull();
      expect(res.available.windows).toBeGreaterThan(0);
    });

    it('composes recurring working windows from the staff schedule', async () => {
      slotService.findAvailableForDay.mockResolvedValue([]); // no one-off slots
      staffSchedule.getAvailability.mockResolvedValue({
        open: true,
        staff: [rosterEntry(STAFF, [{ start: '09:00', end: '17:00' }])],
      });
      // 10:00–10:30 UTC falls inside the 09:00–17:00 recurring window.
      await expect(assert()).resolves.toBeUndefined();
    });

    // ── T018 (S8): anonymous-safe projection ──────────────────────────
    describe('publicWindows()', () => {
      it('returns ONLY startAt/endAt plus the branch timezone — a provable subset of windows()', async () => {
        fullDaySlot();
        const res = await service.publicWindows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
        });
        expect(res.timezone).toBe('UTC');
        expect(res.windows.length).toBeGreaterThan(0);
        for (const w of res.windows) {
          expect(Object.keys(w).sort()).toEqual(['endAt', 'startAt']);
        }
      });

      it('parity with the authenticated computation for the same inputs', async () => {
        fullDaySlot();
        const authenticated = await service.windows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          date: '2026-07-01',
        } as any);
        const pub = await service.publicWindows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
        });
        expect(pub.windows).toEqual(
          authenticated.windows.map((w: any) => ({
            startAt: w.startTime,
            endAt: w.endTime,
          })),
        );
      });

      it('drops windows before notBefore, and returns nothing for a day entirely in the past', async () => {
        fullDaySlot();
        const all = await service.publicWindows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
          slotMinutes: 30,
        });
        expect(all.windows.length).toBeGreaterThan(0);

        const floor = new Date(
          all.windows[Math.floor(all.windows.length / 2)].startAt,
        );
        const later = await service.publicWindows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
          slotMinutes: 30,
          notBefore: floor,
        });
        expect(later.windows.length).toBeGreaterThan(0);
        expect(later.windows.length).toBeLessThan(all.windows.length);
        for (const w of later.windows) {
          expect(new Date(w.startAt).getTime()).toBeGreaterThanOrEqual(
            floor.getTime(),
          );
        }

        const none = await service.publicWindows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
          slotMinutes: 30,
          notBefore: new Date('2026-07-02T00:00:00Z'),
        });
        expect(none.windows).toEqual([]);
      });

      it('caps the horizon at 14 days regardless of the requested range', async () => {
        fullDaySlot();
        const res = await service.publicWindows(TENANT, {
          branchId: BRANCH,
          staffId: STAFF,
          fromDate: '2026-07-01',
          toDate: '2026-12-31', // far beyond 14 days
        });
        // One or more free windows per day, for at most 14 distinct days.
        const days = new Set(res.windows.map((w) => w.startAt.slice(0, 10)));
        expect(days.size).toBeLessThanOrEqual(14);
        // P2-2: ONE range query now (was one per day). Its window is what the
        // cap bounds — 14 branch-local days, never the 6 months asked for.
        expect(slotService.findAvailableForDay).toHaveBeenCalledTimes(1);
        const [, , rangeStart, rangeEnd] =
          slotService.findAvailableForDay.mock.calls[0];
        const spanDays =
          (rangeEnd.getTime() - rangeStart.getTime()) / 86_400_000;
        expect(Math.round(spanDays)).toBe(14);
      });

      it('rejects a missing scope (branchId/staffId/dates all required)', async () => {
        await expect(
          service.publicWindows(TENANT, {
            branchId: BRANCH,
            staffId: '',
            fromDate: '2026-07-01',
            toDate: '2026-07-01',
          }),
        ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
      });

      it('rejects toDate before fromDate', async () => {
        await expect(
          service.publicWindows(TENANT, {
            branchId: BRANCH,
            staffId: STAFF,
            fromDate: '2026-07-05',
            toDate: '2026-07-01',
          }),
        ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
      });
    });
  });
});
