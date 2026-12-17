import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  EntityManager,
  FindOptionsWhere,
  In,
  LessThan,
  MoreThan,
  Not,
  Repository,
} from 'typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { TenantSetting } from '../../entities/SaaS-Core/TenantSetting';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { StaffTimeOff } from '../../entities/Staff/StaffTimeOff';
import { Holiday } from '../../entities/Calendar&Appointments/Holiday';
import { BlockedSlot } from '../../entities/Calendar&Appointments/BlockedSlot';
import { CalendarSlot } from '../../entities/Calendar&Appointments/CalendarSlot';
import { AppError, ErrorCode } from '../../common/errors';

import { SchedulingRefService } from './scheduling-ref.service';
import { CalendarSlotService } from './calendar-slot.service';
import { BlockedSlotService } from './blocked-slot.service';
import { HolidayService, holidayAppliesOn } from './holiday.service';
import { StaffScheduleService } from '../staff/staff-schedule.service';
import {
  StaffTimeOffService,
  timeOffCovers,
} from '../staff/staff-time-off.service';
import { AvailabilityQueryDto } from './dto/availability-query.dto';
import {
  BookabilityReason,
  ENFORCE_AVAILABILITY_WHEN_UNDEFINED,
  Interval,
  OCCUPYING_APPOINTMENT_STATUSES,
  chunkIntervals,
  maxDate,
  mergeIntervals,
  minDate,
  subtractIntervals,
  totalMinutes,
} from './scheduling.constants';
import {
  PLATFORM_TIME_ZONE,
  isZonelessIso,
  parseInstantInZone,
  resolveZone,
  safeZone,
  zonedDayBoundsUtc,
  zonedHhmmToUtc,
  zonedYmd,
} from './timezone.util';
import { MINUTES_PER_DAY, weekdayOfYmd } from './branch-hours';
import {
  EffectiveShift,
  ShiftIntervals,
  addExtraOpenings,
  unionShifts,
} from './staff-shifts';

/** S8 abuse control — see {@link AvailabilityService.publicWindows}. */
export const PUBLIC_AVAILABILITY_HORIZON_DAYS = 14;

/**
 * Every `DayWindows.reason` the engine can produce — the vocabulary both AI
 * channels (and any client) branch on. Kept in one place so a consumer can
 * never test for a spelling the engine does not emit.
 */
export const DAY_REASON = {
  STAFF_INACTIVE: 'staff_inactive',
  HOLIDAY: 'holiday',
  TIME_OFF: 'time_off',
  /** No active schedule anywhere and no calendar slot: hours are UNKNOWN. */
  SCHEDULE_UNKNOWN: 'schedule_unknown',
  /** Has a schedule — but only at OTHER branches, never at this one. */
  NOT_AT_BRANCH: 'not_at_branch',
  /** Works at this branch, just not on this weekday (or the branch is closed). */
  NOT_WORKING_THAT_DAY: 'not_working_that_day',
  FULLY_BOOKED: 'fully_booked',
  NO_GAP_LONG_ENOUGH: 'no_gap_long_enough',
  DAY_ALREADY_PAST: 'day_already_past',
} as const;

/** The ENTIRE anonymous-safe shape — nothing else may ever be added here. */
export interface PublicAvailabilityWindow {
  startAt: string;
  endAt: string;
}

/**
 * A shift with at least one offered time, for a patient-facing slot list to
 * group its times by. Public like the roster the website assistant already
 * answers with (`doctorSchedule`); it names no person and no booking.
 */
export interface PublicShift {
  startAt: string;
  endAt: string;
  /** The shift's working windows: two when the branch closes in between. */
  windows: PublicAvailabilityWindow[];
}

/** A working shift on one date. `windows` excludes the branch's closed hours. */
export interface DayShift {
  startTime: string;
  endTime: string;
  windows: { startTime: string; endTime: string }[];
}

/**
 * One branch-local day's availability result.
 *
 * `reason` is present on EVERY unavailable day, not only the two cases that
 * used to carry one. It is the difference between an assistant that can say
 * "Dr. Halim does not work Tuesdays, but he is free Wednesday at 14:00" and one
 * that can only ever say "unavailable" — see `windows()`'s own note.
 */
export interface DayWindows {
  date: string;
  branchId: string;
  staffId?: string;
  /** The BRANCH's IANA zone — the zone `date` and every window is expressed in. */
  timezone: string;
  available: boolean;
  reason?: string;
  reasonCode?: BookabilityReason;
  /**
   * The day's working shifts, exactly one per configured shift (see
   * `staff-shifts.ts`), bookings NOT subtracted. `windows` below is what is
   * still free inside them. A client shows these; it never infers shifts from
   * gaps between free times. Empty when the person does not work that day.
   */
  shifts: DayShift[];
  windows: { startTime: string; endTime: string }[];
}

export interface BookabilityConflicts {
  staffInactive: boolean;
  holiday: boolean;
  timeOff: boolean;
  blocked: boolean;
  occupied: boolean;
  outsideAvailability: boolean;
}

export interface BookabilityResult {
  available: boolean;
  /** Human-readable prose — for logs and for the AI assistant to relay. */
  reasons: string[];
  /** Stable machine codes — what a client (and a translation) branches on. */
  reasonCodes: BookabilityReason[];
  conflicts: BookabilityConflicts;
  occupyingAppointmentIds: string[];
}

export interface AssertBookableOptions {
  /** Exclude this appointment from the occupancy check (reschedule / reassign). */
  excludeAppointmentId?: string;
  /** Run the occupancy (double-booking) check inside the caller's transaction. */
  manager?: EntityManager;
  /**
   * P2 (Phase 6) — skip `SchedulingRefService.getBranch`/`getStaff` when the
   * caller already loaded these exact tenant-owned rows a moment ago
   * (`AppointmentsService.create`'s own `assertBranch`/`assertStaffAtBranch`
   * validate the SAME ids against the SAME tenant immediately before calling
   * here). Optional and additive: a caller that doesn't pass these keeps
   * today's behaviour exactly — `evaluate` loads them itself, as before.
   * Only `branch.timezone` / `staff.is_available_for_booking` are read from
   * these, so any fetch shape that includes those two fields is sufficient.
   */
  preloadedBranch?: Pick<Branch, 'timezone'>;
  preloadedStaff?: Pick<StaffProfile, 'is_available_for_booking'>;
  /**
   * GAP-05 — "nothing is configured for this day" means NOT bookable, regardless
   * of the clinic's `enforce_staff_working_hours`. Set for the anonymous public
   * channel, whose slot list (`publicWindows`) already offers nothing for a
   * person without hours ("schedule_unknown"); without this the write accepted a
   * time that the display path would never have offered (03:00, a closed day).
   * Staff booking keeps the permissive default.
   */
  requirePositiveAvailability?: boolean;
  /**
   * Refuse a start beyond `PUBLIC_AVAILABILITY_HORIZON_DAYS` from now — the
   * furthest any patient-facing slot list ever offers. Defaults to
   * `requirePositiveAvailability` (its historical coupling); a caller whose
   * slot list is not anchored at "today" (patient self-reschedule) passes
   * `false` explicitly.
   */
  enforceBookingHorizon?: boolean;
}

/** Which schedules a staff member has — the three "no hours today" cases. */
interface ScheduleFootprint {
  anywhere: boolean;
  atBranch: boolean;
}

/** Everything {@link AvailabilityService.rangeWindows} reads once per range. */
interface RangePreload {
  holidays: Holiday[];
  timeOff: StaffTimeOff[];
  blocked: BlockedSlot[];
  calendarSlots: CalendarSlot[];
  occupying: Appointment[];
  /** weekday (0=Sun…6) → that weekday's roster, memoised as a promise. */
  rosterByWeekday: Map<number, Promise<EffectiveShift[]>>;
  /**
   * Read at most once per range, and only if some day has no hours — it used
   * to be re-queried for EVERY empty day (up to 14 identical reads for a
   * doctor who works one day a week).
   */
  footprint?: Promise<ScheduleFootprint>;
}

/** A range of free times, and the shifts they belong to. */
export interface PublicAvailability {
  timezone: string;
  windows: PublicAvailabilityWindow[];
  shifts: PublicShift[];
}

/** Does a time starting at `startTime` (ISO) belong to `shift`? */
const startsIn = (startTime: string, shift: DayShift): boolean =>
  shift.windows.some((w) => startTime >= w.startTime && startTime < w.endTime);

interface OccupancyOptions {
  staffId?: string;
  excludeAppointmentId?: string;
  manager?: EntityManager;
}

/**
 * THE unified availability engine — the single source of truth for "can an
 * appointment exist at this time?".
 *
 * It does NOT own a parallel model; it COMPOSES every existing source:
 *  - recurring working availability  → reused from Staff: `StaffSchedule` ∩
 *    branch `WorkingHour` (via StaffScheduleService.getAvailability);
 *  - one-off availability windows    → Scheduling `CalendarSlot` (is_available);
 *  - blocked periods                 → Scheduling `BlockedSlot`;
 *  - holidays                        → Scheduling `Holiday`;
 *  - staff time off                  → reused from Staff: `StaffTimeOff`;
 *  - staff bookable flag             → `StaffProfile.is_available_for_booking`;
 *  - existing appointment conflicts  → tenant+branch+staff overlap (active rows).
 *
 * Availability model (per staff, for a window [start,end)):
 *   bookable ⇔ staff is active AND not a holiday AND not on time off AND not
 *   inside a blocked period AND not overlapping an occupying appointment AND
 *   (the window is covered by the POSITIVE availability set — recurring windows
 *   ∪ calendar slots — when that set is defined).
 *
 * Positive-availability gating for a day with NO schedule/calendar-slot
 * coverage is skipped (day is treated as unrestricted) UNLESS either (a) the
 * clinic opted into tenant-wide strict enforcement
 * (`tenant_settings.enforce_staff_working_hours`, default false — see
 * `enforceWorkingHours`), or (b) this specific staff member has an explicit
 * working-days schedule configured at all (`StaffScheduleService.hasAnySchedule`)
 * — in which case a day outside that set is always a violation, so a
 * per-employee working-days assignment is enforced from the moment it exists,
 * independent of the tenant toggle. Every HARD exclusion above is always
 * enforced.
 *
 * Tenant isolation: branch + staff are tenant-validated; every composed query is
 * tenant-scoped.
 *
 * Concurrency: the occupancy check is transaction-aware, but a SELECT-then-INSERT
 * can never be race-safe under READ COMMITTED. The real guarantee is the
 * `appointments_no_overlap` EXCLUSION constraint — two concurrent bookings that
 * both pass this check collide at INSERT and exactly one survives; the loser's
 * 23P01 becomes `SLOT_ALREADY_BOOKED`.
 */
@Injectable()
export class AvailabilityService {
  constructor(
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    /** Read-only: the per-clinic working-hours enforcement decision. */
    @InjectRepository(TenantSetting)
    private readonly tenantSettings: Repository<TenantSetting>,
    private readonly refs: SchedulingRefService,
    private readonly slotService: CalendarSlotService,
    private readonly blockedService: BlockedSlotService,
    private readonly holidayService: HolidayService,
    private readonly staffSchedule: StaffScheduleService,
    private readonly staffTimeOff: StaffTimeOffService,
  ) {}

  // ───────────────── Booking gate (called by the Appointment module) ─────── //

  /**
   * Throws `AppError(STAFF_NOT_AVAILABLE)` unless [start,end) is truly bookable
   * for (branch, staff). Designed to be called from inside the Appointment
   * booking transaction: pass `manager` so every check reads the transaction's
   * snapshot, and `excludeAppointmentId` when re-validating an existing
   * appointment so it never conflicts with itself.
   *
   * This is the gate EVERY booking source passes through — reception, admin,
   * the WhatsApp bot, the public AI assistant, the integration platform — so a
   * new booking path gets the rule for free by calling `AppointmentsService`.
   */
  async assertBookable(
    tenantId: string,
    branchId: string,
    staffId: string,
    start: Date,
    end: Date,
    opts: AssertBookableOptions = {},
  ): Promise<void> {
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      end <= start
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Appointment end time must be after the start time',
      });
    }

    const result = await this.evaluate(
      tenantId,
      branchId,
      staffId,
      start,
      end,
      opts,
    );
    if (!result.available) {
      // A DEDICATED code, not the generic CONFLICT: a client has to be able to
      // tell "this staff member cannot take this window" apart from every other
      // 409, and `reasonCodes` tells it exactly which rule refused. The prose
      // message stays in `message` for logs and for the AI assistant to relay.
      //
      // `occupyingAppointmentIds` is deliberately NOT surfaced — the caller has
      // no need for other appointments' ids to re-pick a time.
      throw new AppError(ErrorCode.STAFF_NOT_AVAILABLE, {
        message: `The selected time is not available (${result.reasons.join('; ')})`,
        publicContext: {
          conflicts: result.conflicts,
          reasons: result.reasons,
          reasonCodes: result.reasonCodes,
        },
      });
    }
  }

  // ──────────────────────── Read endpoints (controller) ──────────────────── //

  async check(tenantId: string, q: AvailabilityQueryDto) {
    this.requireFields(q, ['staffId', 'startTime', 'endTime']);
    const { start, end } = this.window(q, await this.inputZone(tenantId, q));
    const result = await this.evaluate(
      tenantId,
      q.branchId,
      q.staffId!,
      start,
      end,
    );
    return {
      window: { startTime: start.toISOString(), endTime: end.toISOString() },
      ...result,
    };
  }

  async validate(tenantId: string, q: AvailabilityQueryDto) {
    this.requireFields(q, ['staffId', 'startTime', 'endTime']);
    const { start, end } = this.window(q, await this.inputZone(tenantId, q));
    const result = await this.evaluate(
      tenantId,
      q.branchId,
      q.staffId!,
      start,
      end,
    );
    return {
      valid: result.available,
      window: { startTime: start.toISOString(), endTime: end.toISOString() },
      reasons: result.reasons,
      reasonCodes: result.reasonCodes,
      conflicts: result.conflicts,
    };
  }

  /**
   * Free windows for one staff member on one branch-local calendar day.
   *
   * `opts.notBefore` is an OPT-IN floor: free time entirely before that instant
   * is dropped. Nothing passes it today except the AI/public callers, so every
   * pre-existing caller (the dashboard grid, which legitimately renders a whole
   * past day) keeps its exact current output. Without it, "do you have anything
   * today?" at 15:00 answers with this morning's 10:00.
   */
  async windows(
    tenantId: string,
    q: AvailabilityQueryDto,
    opts: { notBefore?: Date } = {},
  ): Promise<DayWindows> {
    this.requireFields(q, ['staffId', 'date']);
    const branch = await this.refs.getBranch(tenantId, q.branchId);
    const zone = safeZone(branch.timezone);
    const staff = await this.refs.getStaff(tenantId, q.staffId!);
    return this.computeDay(tenantId, q, opts, zone, staff);
  }

  /**
   * The ONE per-day computation behind both {@link windows} and
   * {@link rangeWindows}. `pre` is supplied only by the range path, which has
   * already read everything that does not depend on a single day; without it
   * every lookup is the original per-day query, so single-day callers are
   * unchanged. Either way the same rules run on the same facts.
   */
  private async computeDay(
    tenantId: string,
    q: AvailabilityQueryDto,
    opts: { notBefore?: Date },
    zone: string,
    staff: Pick<StaffProfile, 'is_available_for_booking'>,
    pre?: RangePreload,
  ): Promise<DayWindows> {
    const dateStr = q.date!; // interpreted as the branch's LOCAL calendar date
    const { dayStart, dayEnd } = zonedDayBoundsUtc(dateStr, zone);

    let shifts: DayShift[] = [];
    const empty = (
      reason: string,
      reasonCode?: BookabilityReason,
    ): DayWindows => ({
      date: dateStr,
      branchId: q.branchId,
      staffId: q.staffId,
      timezone: zone,
      available: false,
      reason,
      ...(reasonCode ? { reasonCode } : {}),
      shifts,
      windows: [],
    });

    // A staff member who is not bookable at all is not "fully booked" — say so,
    // or the caller reports a permanent state as a scheduling accident.
    if (!staff.is_available_for_booking) {
      return empty(DAY_REASON.STAFF_INACTIVE, BookabilityReason.STAFF_INACTIVE);
    }

    const [holidays, offToday] = pre
      ? [
          pre.holidays.filter((h) => holidayAppliesOn(h, dateStr)),
          pre.timeOff.some((t) => timeOffCovers(t, dateStr)),
        ]
      : await Promise.all([
          this.holidayService.findForDate(tenantId, q.branchId, dateStr),
          this.staffTimeOff.isOffOn(tenantId, q.staffId!, dateStr),
        ]);
    if (holidays.length > 0 || offToday) {
      // `reason` is the pre-existing lowercase string, kept for back-compat;
      // `reasonCode` is the stable enum a client should branch on.
      return holidays.length > 0
        ? empty(DAY_REASON.HOLIDAY, BookabilityReason.HOLIDAY)
        : empty(DAY_REASON.TIME_OFF, BookabilityReason.TIME_OFF);
    }

    const [working, busy] = pre
      ? [
          await this.shiftsFromPreload(
            tenantId,
            q.branchId,
            q.staffId!,
            dateStr,
            dayStart,
            dayEnd,
            zone,
            pre,
          ),
          this.busyFromPreload(dayStart, dayEnd, pre),
        ]
      : await Promise.all([
          this.workingShifts(
            tenantId,
            q.branchId,
            q.staffId!,
            dateStr,
            dayStart,
            dayEnd,
            zone,
          ),
          this.busyIntervals(
            tenantId,
            q.branchId,
            q.staffId!,
            dayStart,
            dayEnd,
          ),
        ]);

    const positive = mergeIntervals(working.flat());
    shifts = working.map((windows) => ({
      startTime: windows[0].start.toISOString(),
      endTime: windows[windows.length - 1].end.toISOString(),
      windows: windows.map((w) => ({
        startTime: w.start.toISOString(),
        endTime: w.end.toISOString(),
      })),
    }));

    // WHY THE OUTCOMES ARE NAMED. Until now every one of the cases below
    // returned an identical `windows: []`, so a caller — the AI assistant most
    // of all — could not tell "the doctor does not work Tuesdays" from "the
    // doctor is fully booked" from "your 45-minute service does not fit in the
    // 20 minutes that are still free". It said "unavailable" to all three and
    // had nothing else to offer, which is exactly how the same sentence gets
    // repeated at a patient turn after turn.
    if (positive.length === 0) {
      // Three different facts, three different answers:
      //  - no schedule rows AT ALL (nor calendar slots): working hours are
      //    UNKNOWN, which is not "off today" — nobody may invent hours;
      //  - schedules exist, but only at OTHER branches: the doctor does not
      //    work HERE at all. This used to be reported as "not working that
      //    day" for every single date, which reads as a temporary gap and sent
      //    the assistant searching day after day for a doctor who never comes;
      //  - schedules at this branch, none this weekday: a day off.
      const footprint = await this.scheduleFootprint(
        tenantId,
        q.branchId,
        q.staffId!,
        pre,
      );
      if (!footprint.anywhere) {
        return empty(
          DAY_REASON.SCHEDULE_UNKNOWN,
          BookabilityReason.OUTSIDE_WORKING_HOURS,
        );
      }
      if (!footprint.atBranch) {
        return empty(
          DAY_REASON.NOT_AT_BRANCH,
          BookabilityReason.OUTSIDE_WORKING_HOURS,
        );
      }
      return empty(
        DAY_REASON.NOT_WORKING_THAT_DAY,
        BookabilityReason.OUTSIDE_WORKING_HOURS,
      );
    }

    let free = mergeIntervals(
      positive.flatMap((p) => subtractIntervals(p, busy)),
    );
    if (free.length === 0)
      return empty(DAY_REASON.FULLY_BOOKED, BookabilityReason.OCCUPIED);

    if (q.slotMinutes) {
      // CHUNK FIRST, THEN drop the past ones. Clamping the raw window to `now`
      // before chunking would slide the whole grid onto whatever second the
      // request happened to arrive on — a request at 17:15:49 produced slots at
      // 17:15:49, 18:00:49, … which is both an odd thing to offer a patient and
      // an odd instant to write into `appointments.start_at`. Chunking from the
      // window's own start keeps every slot on the clinic's natural grid
      // (10:00, 10:45, 11:30 …); the filter then simply removes the ones that
      // have already begun.
      const chunked = chunkIntervals(free, q.slotMinutes);
      // Free time existed but no CONTIGUOUS block was long enough for the
      // requested duration. A distinct outcome from "fully booked": a shorter
      // service would still fit, and saying so is actionable.
      if (chunked.length === 0) return empty(DAY_REASON.NO_GAP_LONG_ENOUGH);

      const upcoming = opts.notBefore
        ? chunked.filter((w) => w.start >= opts.notBefore!)
        : chunked;
      if (upcoming.length === 0) return empty(DAY_REASON.DAY_ALREADY_PAST);
      free = upcoming;
    } else if (opts.notBefore) {
      // No fixed slot size: report the remainder of each window, starting at
      // the next whole minute rather than at a stray second.
      const floor = new Date(
        Math.ceil(opts.notBefore.getTime() / 60_000) * 60_000,
      );
      free = free
        .map((w) => ({ start: maxDate(w.start, floor), end: w.end }))
        .filter((w) => w.end > w.start);
      if (free.length === 0) return empty(DAY_REASON.DAY_ALREADY_PAST);
    }

    return {
      date: dateStr,
      branchId: q.branchId,
      staffId: q.staffId,
      timezone: zone,
      available: true,
      shifts,
      windows: free.map((w) => ({
        startTime: w.start.toISOString(),
        endTime: w.end.toISOString(),
      })),
    };
  }

  /**
   * The SAME per-day computation as {@link windows}, run across a bounded range
   * of branch-local dates and grouped by day — the shape a caller needs to
   * answer "when is this doctor next free?" rather than only "is he free on
   * this one date?".
   *
   * There is no second availability implementation here: this loops over the
   * same `computeDay()` that `windows()` uses, so every rule (schedule ∩ branch
   * hours, holidays, time off, blocked periods, occupancy, service duration) applies identically and cannot drift. The only
   * difference is WHERE the facts come from: one read per source for the whole
   * range (see `preloadRange`) instead of one per day.
   *
   * COST IS BOUNDED TWICE. The range is capped at
   * `PUBLIC_AVAILABILITY_HORIZON_DAYS` (the pre-existing abuse control), and
   * `maxDaysWithSlots` stops the scan as soon as enough days have been found —
   * so the common case ("is Tuesday free?" → yes) costs exactly one day's
   * queries, and only a genuinely booked-out doctor pays for the full horizon.
   */
  async rangeWindows(
    tenantId: string,
    params: {
      branchId: string;
      staffId: string;
      fromDate: string;
      toDate: string;
      slotMinutes?: number;
      /** Stop once this many days have at least one slot. Omit to scan all. */
      maxDaysWithSlots?: number;
      /** Drop free time before this instant (typically "now"). */
      notBefore?: Date;
    },
  ): Promise<{ timezone: string; days: DayWindows[] }> {
    if (
      !params.branchId ||
      !params.staffId ||
      !params.fromDate ||
      !params.toDate
    ) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'branchId, staffId, fromDate and toDate are all required',
      });
    }
    const branch = await this.refs.getBranch(tenantId, params.branchId);
    const zone = safeZone(branch.timezone);
    const staff = await this.refs.getStaff(tenantId, params.staffId);

    const dates = this.cappedDateRange(params.fromDate, params.toDate);

    // P2-2 — read everything that does not depend on a single day ONCE for the
    // whole range instead of once per day (≈ 11 statements × up to 14 days).
    // An inactive doctor is answered per day without touching the database, so
    // nothing is preloaded for one.
    const pre = staff.is_available_for_booking
      ? await this.preloadRange(
          tenantId,
          params.branchId,
          params.staffId,
          dates[0],
          dates[dates.length - 1],
          zone,
        )
      : undefined;

    const days: DayWindows[] = [];
    let found = 0;
    for (const dateStr of dates) {
      const day = await this.computeDay(
        tenantId,
        {
          branchId: params.branchId,
          staffId: params.staffId,
          date: dateStr,
          slotMinutes: params.slotMinutes,
        } as AvailabilityQueryDto,
        { notBefore: params.notBefore },
        zone,
        staff,
        pre,
      );
      days.push(day);
      if (day.available) {
        found += 1;
        if (params.maxDaysWithSlots && found >= params.maxDaysWithSlots) break;
      }
    }
    return { timezone: zone, days };
  }

  /**
   * Spec 014 (Clinic Platform Completion) — S8. Anonymous-safe projection:
   * an unauthenticated caller (the public booking widget) may read WHEN a
   * staff member is free, and NOTHING else. Returns only `{ startAt, endAt }`
   * plus the branch timezone — no appointment ids, customer data, staff
   * contact details, or blocked-slot reasons ever reach this return shape.
   *
   * Delegates entirely to {@link windows} (day-by-day) — the SAME
   * availability computation the authenticated surface uses — so this is
   * provably a subset of its output, never a second implementation of any
   * rule. The horizon cap (`PUBLIC_AVAILABILITY_HORIZON_DAYS`) is an abuse
   * control (bounds how much compute an anonymous request can trigger), not
   * a UX choice — a caller wanting a wider search must ask again.
   */
  async publicWindows(
    tenantId: string,
    params: {
      branchId: string;
      staffId: string;
      fromDate: string;
      toDate: string;
      slotMinutes?: number;
      /**
       * Drop free time before this instant. Both callers are patient-facing
       * (public booking, patient self-reschedule) and pass "now": a slot that
       * has already started can never be booked (`AppointmentsService.create`
       * rejects a past start), so offering one only fails the patient later.
       */
      notBefore?: Date;
    },
  ): Promise<PublicAvailability> {
    if (
      !params.branchId ||
      !params.staffId ||
      !params.fromDate ||
      !params.toDate
    ) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'branchId, staffId, fromDate and toDate are all required',
      });
    }

    // Delegates to `rangeWindows` (which owns the day loop and the horizon cap)
    // and flattens — so the two range-shaped callers share ONE loop and cannot
    // drift apart. `notBefore` is the caller's choice (see the param above).
    const { timezone, days } = await this.rangeWindows(tenantId, params);
    return {
      timezone,
      windows: days.flatMap((d) =>
        d.windows.map((w) => ({ startAt: w.startTime, endAt: w.endTime })),
      ),
      shifts: days.flatMap((d) =>
        d.shifts
          .filter((s) => d.windows.some((w) => startsIn(w.startTime, s)))
          .map((s) => ({
            startAt: s.startTime,
            endAt: s.endTime,
            windows: s.windows.map((w) => ({
              startAt: w.startTime,
              endAt: w.endTime,
            })),
          })),
      ),
    };
  }

  /**
   * Spec 022 (T040) — "any available doctor": the union of {@link publicWindows} over the given
   * doctors, so it inherits every rule a single doctor's list obeys (working hours ∩ schedule,
   * holidays, time off, blocked periods, existing appointments, durations, the horizon cap).
   * The shape is the same anonymous-safe `{ startAt, endAt }` with no staff identity — which
   * doctor gets a time is decided only when it is chosen ({@link pickStaffForWindow}).
   *
   * Doctors are read one after another, not in parallel: a public request must not fan out
   * into N concurrent range scans. Callers pass only doctors already eligible for the selection.
   */
  async publicWindowsAnyStaff(
    tenantId: string,
    params: {
      branchId: string;
      staffIds: string[];
      fromDate: string;
      toDate: string;
      slotMinutes?: number;
      notBefore?: Date;
    },
  ): Promise<PublicAvailability> {
    const { staffIds, ...rest } = params;
    if (staffIds.length === 0) {
      const branch = await this.refs.getBranch(tenantId, params.branchId);
      return { timezone: safeZone(branch.timezone), windows: [], shifts: [] };
    }

    let timezone = PLATFORM_TIME_ZONE;
    const byStart = new Map<string, PublicAvailabilityWindow>();
    const working: ShiftIntervals[] = [];
    for (const staffId of staffIds) {
      const one = await this.publicWindows(tenantId, { ...rest, staffId });
      timezone = one.timezone;
      for (const s of one.shifts) {
        working.push(
          s.windows.map((w) => ({
            start: new Date(w.startAt),
            end: new Date(w.endAt),
          })),
        );
      }
      for (const w of one.windows) {
        const key = `${new Date(w.startAt).getTime()}|${new Date(w.endAt).getTime()}`;
        if (!byStart.has(key)) byStart.set(key, w);
      }
    }
    const windows = [...byStart.values()].sort(
      (a, b) =>
        new Date(a.startAt).getTime() - new Date(b.startAt).getTime() ||
        new Date(a.endAt).getTime() - new Date(b.endAt).getTime(),
    );
    const shifts = unionShifts(working).map((s) => ({
      startAt: s[0].start.toISOString(),
      endAt: s[s.length - 1].end.toISOString(),
      windows: s.map((w) => ({
        startAt: w.start.toISOString(),
        endAt: w.end.toISOString(),
      })),
    }));
    return { timezone, windows, shifts };
  }

  /**
   * The recurring week a staff member works at a branch, for a caller that
   * TALKS about working days rather than bookable times (the assistant). Owned
   * by the Staff module; exposed here so availability has one entry point.
   */
  weeklyShifts(tenantId: string, branchId: string, staffId: string) {
    return this.staffSchedule.weeklyShifts(tenantId, branchId, staffId);
  }

  /**
   * Spec 022 (T040) — which doctor takes [start,end) under "any available doctor".
   *
   * Deterministic: the doctors with the fewest occupying appointments that branch-local day come
   * first, then by id; the first one {@link assertBookable} accepts (with the public channel's
   * `requirePositiveAvailability`) wins. `null` when none is free. This is a pre-check only — the
   * booking transaction re-validates the chosen doctor and the `appointments_no_overlap`
   * constraint stays the final guard.
   */
  async pickStaffForWindow(
    tenantId: string,
    branchId: string,
    staffIds: string[],
    start: Date,
    end: Date,
  ): Promise<string | null> {
    if (staffIds.length === 0) return null;
    const branch = await this.refs.getBranch(tenantId, branchId);
    const zone = safeZone(branch.timezone);
    const { dayStart, dayEnd } = zonedDayBoundsUtc(zonedYmd(start, zone), zone);

    const rows: { staff_id: string; n: string }[] =
      await this.appointments.query(
        `SELECT a."staffId" AS staff_id, count(*) AS n
           FROM appointments a
          WHERE a."tenantId" = $1
            AND a."staffId" = ANY($2::uuid[])
            AND a.status::text = ANY($3::text[])
            AND a.deleted_at IS NULL
            AND a.start_at < $5
            AND a.end_at > $4
          GROUP BY a."staffId"`,
        [tenantId, staffIds, OCCUPYING_APPOINTMENT_STATUSES, dayStart, dayEnd],
      );
    const load = new Map(rows.map((r) => [r.staff_id, Number(r.n)]));
    const ordered = [...new Set(staffIds)].sort(
      (a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0) || a.localeCompare(b),
    );

    for (const staffId of ordered) {
      try {
        await this.assertBookable(tenantId, branchId, staffId, start, end, {
          requirePositiveAvailability: true,
        });
        return staffId;
      } catch (err) {
        if (
          err instanceof AppError &&
          err.code === ErrorCode.STAFF_NOT_AVAILABLE
        ) {
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  /**
   * Is [start, start + minutes) a time a PATIENT-FACING slot list would offer
   * right now? The same `evaluate` the booking gate runs, under the rules the
   * AI channels book with (positive availability required, inside the public
   * horizon, not in the past) — so a time is accepted at SELECTION exactly when
   * it would be accepted at booking, and a time the model made up is refused
   * before the patient is asked for their details.
   *
   * A pre-check only: the booking transaction re-runs `assertBookable` and the
   * `appointments_no_overlap` constraint stays the final word.
   */
  async verifySlot(
    tenantId: string,
    params: {
      branchId: string;
      staffId: string;
      start: Date;
      minutes: number;
    },
  ): Promise<{
    bookable: boolean;
    reasonCodes: BookabilityReason[];
    reasons: string[];
  }> {
    const { branchId, staffId, start, minutes } = params;
    if (Number.isNaN(start.getTime()) || start.getTime() <= Date.now()) {
      return {
        bookable: false,
        reasonCodes: [],
        reasons: ['the time has already passed'],
      };
    }
    const end = new Date(start.getTime() + Math.max(minutes, 1) * 60_000);
    const result = await this.evaluate(
      tenantId,
      branchId,
      staffId,
      start,
      end,
      {
        requirePositiveAvailability: true,
      },
    );
    return {
      bookable: result.available,
      reasonCodes: result.reasonCodes,
      reasons: result.reasons,
    };
  }

  /** Inclusive YYYY-MM-DD date strings from `from`, capped at
   *  `PUBLIC_AVAILABILITY_HORIZON_DAYS` days — never `to` alone, which an
   *  anonymous caller fully controls. */
  private cappedDateRange(from: string, to: string): string[] {
    const start = new Date(`${from}T00:00:00.000Z`);
    const requestedEnd = new Date(`${to}T00:00:00.000Z`);
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(requestedEnd.getTime()) ||
      requestedEnd < start
    ) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'toDate must be a valid date on or after fromDate',
      });
    }
    const maxEnd = new Date(start);
    maxEnd.setUTCDate(
      maxEnd.getUTCDate() + PUBLIC_AVAILABILITY_HORIZON_DAYS - 1,
    );
    const end = requestedEnd < maxEnd ? requestedEnd : maxEnd;

    const dates: string[] = [];
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      dates.push(d.toISOString().slice(0, 10));
    }
    return dates;
  }

  async summary(tenantId: string, q: AvailabilityQueryDto) {
    this.requireFields(q, ['date']);
    const branch = await this.refs.getBranch(tenantId, q.branchId);
    const zone = safeZone(branch.timezone);
    // Kept for its tenant-scoped 404 on an unknown staff id.
    if (q.staffId) await this.refs.getStaff(tenantId, q.staffId);

    const dateStr = q.date!; // branch LOCAL calendar date
    const { dayStart, dayEnd } = zonedDayBoundsUtc(dateStr, zone);

    const [holidays, blocked, occupying] = await Promise.all([
      this.holidayService.findForDate(tenantId, q.branchId, dateStr),
      this.blockedService.findOverlapping(
        tenantId,
        q.branchId,
        dayStart,
        dayEnd,
        q.staffId,
      ),
      this.findOccupying(tenantId, q.branchId, dayStart, dayEnd, {
        staffId: q.staffId,
      }),
    ]);

    let positive: Interval[] = [];
    let timeOff = false;
    if (q.staffId) {
      timeOff = await this.staffTimeOff.isOffOn(tenantId, q.staffId, dateStr);
      positive = timeOff
        ? []
        : await this.computePositiveWindows(
            tenantId,
            q.branchId,
            q.staffId,
            dateStr,
            dayStart,
            dayEnd,
            zone,
          );
    } else {
      // Branch-level: recurring availability is per-staff, so use calendar slots.
      const slots = await this.slotService.findAvailableForDay(
        tenantId,
        q.branchId,
        dayStart,
        dayEnd,
      );
      positive = slots.map((s) => ({
        start: maxDate(s.start_time, dayStart),
        end: minDate(s.end_time, dayEnd),
      }));
    }

    const busy = [
      ...blocked.map((b) => ({ start: b.start_time, end: b.end_time })),
      ...occupying.map((a) => ({ start: a.start_at, end: a.end_at })),
    ];
    const free =
      holidays.length > 0
        ? []
        : mergeIntervals(positive.flatMap((p) => subtractIntervals(p, busy)));

    return {
      date: dateStr,
      branchId: q.branchId,
      staffId: q.staffId ?? null,
      holiday: {
        isHoliday: holidays.length > 0,
        items: holidays.map((h) => ({ id: h.id, name: h.name, date: h.date })),
      },
      timeOff,
      available: { windows: free.length, minutes: totalMinutes(free) },
      blocked: {
        count: blocked.length,
        minutes: totalMinutes(
          blocked.map((b) => ({ start: b.start_time, end: b.end_time })),
        ),
      },
      occupied: {
        count: occupying.length,
        minutes: totalMinutes(
          occupying.map((a) => ({ start: a.start_at, end: a.end_at })),
        ),
      },
    };
  }

  // ─────────────────────────── Core evaluation ───────────────────────────── //

  private async evaluate(
    tenantId: string,
    branchId: string,
    staffId: string,
    start: Date,
    end: Date,
    opts: AssertBookableOptions = {},
  ): Promise<BookabilityResult> {
    // P2 (Phase 6) — `create()`'s own Phase-1 validation already loaded these
    // exact tenant-owned rows moments ago; re-fetching them here (as this
    // used to, unconditionally) was measured as 4 duplicate SQL statements
    // per booking (2 DISTINCT-then-hydrate pairs). Every other caller
    // (reschedule, the availability-check/validate read endpoints) doesn't
    // pass these and gets the exact original behaviour.
    const [branch, staff] = await Promise.all([
      opts.preloadedBranch
        ? Promise.resolve(opts.preloadedBranch)
        : this.refs.getBranch(tenantId, branchId),
      opts.preloadedStaff
        ? Promise.resolve(opts.preloadedStaff)
        : this.refs.getStaff(tenantId, staffId),
    ]);
    const zone = safeZone(branch.timezone);
    const staffInactive = !staff.is_available_for_booking;

    // The LOCAL calendar day of the booking instant (in the branch's timezone)
    // drives holiday/time-off matching and the working-hours window.
    const dateStr = zonedYmd(start, zone);
    const { dayStart, dayEnd } = zonedDayBoundsUtc(dateStr, zone);

    const [
      holidays,
      blocked,
      timeOff,
      occupying,
      positive,
      enforceWhenUndefined,
      staffHasSchedule,
      branchBound,
    ] = await Promise.all([
      this.holidayService.findForDate(tenantId, branchId, dateStr),
      this.blockedService.findOverlapping(
        tenantId,
        branchId,
        start,
        end,
        staffId,
      ),
      this.staffTimeOff.isOffOn(tenantId, staffId, dateStr),
      this.findOccupying(tenantId, branchId, start, end, {
        staffId,
        excludeAppointmentId: opts.excludeAppointmentId,
        manager: opts.manager,
      }),
      this.computePositiveWindows(
        tenantId,
        branchId,
        staffId,
        dateStr,
        dayStart,
        dayEnd,
        zone,
      ),
      this.enforceWorkingHours(tenantId, opts.manager),
      this.staffSchedule.hasAnySchedule(tenantId, staffId),
      this.branchOpenIntervals(tenantId, branchId, dateStr, zone, dayEnd),
    ]);

    const holiday = holidays.length > 0;
    const isBlocked = blocked.length > 0;
    const occupied = occupying.length > 0;

    let outsideAvailability = false;
    let outsideBranchHours = false;
    if (positive.length > 0) {
      outsideAvailability =
        subtractIntervals({ start, end }, positive).length > 0;
    } else if (
      enforceWhenUndefined ||
      staffHasSchedule ||
      opts.requirePositiveAvailability
    ) {
      // Nothing configured for THIS day. If the clinic enforces working hours
      // tenant-wide, or if this specific staff member has an explicit
      // working-days schedule configured (on other days), an uncovered day is
      // a working-days violation, not an unconfigured/unrestricted staff
      // member — see `hasAnySchedule`. A staff member with no schedule at all
      // keeps the original unrestricted default.
      outsideAvailability = true;
    } else if (branchBound !== null) {
      // A staff member with no schedule at all, at a clinic that does not
      // enforce working hours: no PERSONAL constraint — but the BRANCH's own
      // published hours still bound every booking (settings audit 2026-12-11,
      // T-01). Before, such a person could be booked at 03:00 on a day the
      // branch is closed. A branch with no hours configured (`null`) still
      // imposes nothing.
      outsideBranchHours =
        subtractIntervals({ start, end }, branchBound).length > 0;
      outsideAvailability = outsideBranchHours;
    }
    // GAP-05: the public channel is only ever OFFERED the next
    // PUBLIC_AVAILABILITY_HORIZON_DAYS days; a hand-crafted start beyond that is
    // not a slot it was shown.
    if (
      (opts.enforceBookingHorizon ?? opts.requirePositiveAvailability) &&
      start.getTime() >
        Date.now() + PUBLIC_AVAILABILITY_HORIZON_DAYS * 86_400_000
    ) {
      outsideAvailability = true;
    }

    // Prose and codes are built together so they can never drift apart: the
    // prose is what a human (or the AI assistant) reads, the code is what a
    // client branches on and translates.
    const reasons: string[] = [];
    const reasonCodes: BookabilityReason[] = [];
    const add = (code: BookabilityReason, prose: string): void => {
      reasonCodes.push(code);
      reasons.push(prose);
    };

    if (staffInactive) {
      add(
        BookabilityReason.STAFF_INACTIVE,
        'staff member is not available for booking',
      );
    }
    if (holiday) add(BookabilityReason.HOLIDAY, 'the date is a holiday');
    if (timeOff)
      add(BookabilityReason.TIME_OFF, 'the staff member is on time off');
    if (isBlocked)
      add(BookabilityReason.BLOCKED, 'the window overlaps a blocked period');
    if (occupied) {
      add(
        BookabilityReason.OCCUPIED,
        'the staff member already has an appointment in this window',
      );
    }
    if (outsideAvailability) {
      add(
        BookabilityReason.OUTSIDE_WORKING_HOURS,
        outsideBranchHours
          ? "the window is outside the branch's opening hours"
          : "the window is outside the staff member's working availability",
      );
    }

    return {
      available: reasons.length === 0,
      reasons,
      reasonCodes,
      conflicts: {
        staffInactive,
        holiday,
        timeOff,
        blocked: isBlocked,
        occupied,
        outsideAvailability,
      },
      occupyingAppointmentIds: occupying.map((a) => a.id),
    };
  }

  /**
   * Does THIS clinic require an explicitly configured working window before a
   * staff member can be booked?
   *
   * `tenant_settings.enforce_staff_working_hours` — default `false`, so every
   * existing clinic keeps booking exactly as it did. A clinic that maintains
   * `StaffSchedule` / `WorkingHour` rows turns it on and "no schedule that day"
   * starts meaning "not bookable that day" instead of "no constraint".
   *
   * Read through the caller's `manager` when there is one, so the booking
   * transaction decides on the same snapshot as the rest of its validation. A
   * missing settings row falls back to ENFORCE_AVAILABILITY_WHEN_UNDEFINED
   * rather than inventing an answer.
   */
  private async enforceWorkingHours(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const repo = manager
      ? manager.getRepository(TenantSetting)
      : this.tenantSettings;
    const row = await repo.findOne({
      where: { tenant: { id: tenantId } },
      select: { id: true, enforce_staff_working_hours: true },
    });
    return (
      row?.enforce_staff_working_hours ?? ENFORCE_AVAILABILITY_WHEN_UNDEFINED
    );
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * Does this person have schedules anywhere, and at this branch? Asked only
   * when a day has no hours at all; the branch question only if the first is
   * yes. Within a range it is read once and shared by every empty day.
   */
  private scheduleFootprint(
    tenantId: string,
    branchId: string,
    staffId: string,
    pre?: RangePreload,
  ): Promise<ScheduleFootprint> {
    const read = async (): Promise<ScheduleFootprint> => {
      const anywhere = await this.staffSchedule.hasAnySchedule(
        tenantId,
        staffId,
      );
      if (!anywhere) return { anywhere: false, atBranch: false };
      const atBranch = await this.staffSchedule.hasAnySchedule(
        tenantId,
        staffId,
        branchId,
      );
      return { anywhere: true, atBranch };
    };
    if (!pre) return read();
    pre.footprint ??= read();
    return pre.footprint;
  }

  /**
   * The branch's open windows on the local `dateStr` as absolute intervals, or
   * `null` when the branch has no working hours configured at all — the shared
   * rule in `branch-hours.ts` (an unlisted or closed day is `[]`).
   */
  private async branchOpenIntervals(
    tenantId: string,
    branchId: string,
    dateStr: string,
    zone: string,
    dayEnd: Date,
  ): Promise<Interval[] | null> {
    const windows = await this.staffSchedule.branchOpenWindows(
      tenantId,
      branchId,
      weekdayOfYmd(dateStr),
    );
    if (windows === null) return null;
    const hhmm = (m: number) =>
      `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    return windows.map((w) => ({
      start: zonedHhmmToUtc(dateStr, hhmm(w.start), zone),
      end:
        w.end >= MINUTES_PER_DAY
          ? dayEnd
          : zonedHhmmToUtc(dateStr, hhmm(w.end), zone),
    }));
  }

  /** POSITIVE availability as one merged set — {@link workingShifts} without the shift boundaries. */
  private async computePositiveWindows(
    ...args: Parameters<AvailabilityService['workingShifts']>
  ): Promise<Interval[]> {
    return mergeIntervals((await this.workingShifts(...args)).flat());
  }

  /** The day's shifts = recurring (StaffSchedule ∩ WorkingHour) + CalendarSlots. */
  private async workingShifts(
    tenantId: string,
    branchId: string,
    staffId: string,
    dateStr: string,
    dayStart: Date,
    dayEnd: Date,
    zone: string,
  ): Promise<ShiftIntervals[]> {
    const [roster, slots] = await Promise.all([
      this.rosterShifts(tenantId, branchId, staffId, dateStr),
      this.slotService.findAvailableForDay(
        tenantId,
        branchId,
        dayStart,
        dayEnd,
        staffId,
      ),
    ]);
    return this.composeShifts(roster, slots, dateStr, dayStart, dayEnd, zone);
  }

  /**
   * The staff member's recurring shifts on `dateStr`, as the Staff module
   * reports them (schedule ∩ branch hours). No re-implementation here.
   */
  private async rosterShifts(
    tenantId: string,
    branchId: string,
    staffId: string,
    dateStr: string,
  ): Promise<EffectiveShift[]> {
    const day = await this.staffSchedule.getAvailability(
      tenantId,
      branchId,
      dateStr,
    );
    return day?.staff.find((s) => s.staffId === staffId)?.shifts ?? [];
  }

  /**
   * Roster times are LOCAL wall-clock for the branch; each becomes an absolute
   * instant on the local date (DST-correct), then the one-off openings are added.
   */
  private composeShifts(
    roster: EffectiveShift[],
    slots: CalendarSlot[],
    dateStr: string,
    dayStart: Date,
    dayEnd: Date,
    zone: string,
  ): ShiftIntervals[] {
    return addExtraOpenings(
      roster.map((shift) =>
        shift.windows.map((w) => ({
          start: zonedHhmmToUtc(dateStr, w.start, zone),
          end: zonedHhmmToUtc(dateStr, w.end, zone),
        })),
      ),
      slots.map((s) => ({
        start: maxDate(s.start_time, dayStart),
        end: minDate(s.end_time, dayEnd),
      })),
    );
  }

  // ─────────────── Range preload (P2-2) — same rules, fewer reads ─────────── //

  /**
   * One read of each source for a whole date range. The per-day filters below
   * reproduce each source query's own predicate exactly, so a day computed
   * from this data equals the day computed from per-day queries.
   */
  private async preloadRange(
    tenantId: string,
    branchId: string,
    staffId: string,
    fromYmd: string,
    toYmd: string,
    zone: string,
  ): Promise<RangePreload> {
    const rangeStart = zonedDayBoundsUtc(fromYmd, zone).dayStart;
    const rangeEnd = zonedDayBoundsUtc(toYmd, zone).dayEnd;
    const [holidays, timeOff, blocked, calendarSlots, occupying] =
      await Promise.all([
        this.holidayService.findCandidates(tenantId, branchId),
        this.staffTimeOff.findOverlappingRange(
          tenantId,
          staffId,
          fromYmd,
          toYmd,
        ),
        this.blockedService.findOverlapping(
          tenantId,
          branchId,
          rangeStart,
          rangeEnd,
          staffId,
        ),
        this.slotService.findAvailableForDay(
          tenantId,
          branchId,
          rangeStart,
          rangeEnd,
          staffId,
        ),
        this.findOccupying(tenantId, branchId, rangeStart, rangeEnd, {
          staffId,
        }),
      ]);
    return {
      holidays,
      timeOff,
      blocked,
      calendarSlots,
      occupying,
      rosterByWeekday: new Map(),
    };
  }

  /** Same result as {@link workingShifts}, from the preloaded range. */
  private async shiftsFromPreload(
    tenantId: string,
    branchId: string,
    staffId: string,
    dateStr: string,
    dayStart: Date,
    dayEnd: Date,
    zone: string,
    pre: RangePreload,
  ): Promise<ShiftIntervals[]> {
    // The roster depends on the weekday only (a day this staff member is on
    // leave never reaches here), so one lookup serves every date sharing it.
    const weekday = new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
    let roster = pre.rosterByWeekday.get(weekday);
    if (!roster) {
      roster = this.rosterShifts(tenantId, branchId, staffId, dateStr);
      pre.rosterByWeekday.set(weekday, roster);
    }
    return this.composeShifts(
      await roster,
      pre.calendarSlots.filter(
        (s) => s.start_time < dayEnd && s.end_time > dayStart,
      ),
      dateStr,
      dayStart,
      dayEnd,
      zone,
    );
  }

  /** Same result as {@link busyIntervals}, from the preloaded range. */
  private busyFromPreload(
    dayStart: Date,
    dayEnd: Date,
    pre: RangePreload,
  ): Interval[] {
    return [
      ...pre.blocked
        .filter((b) => b.start_time < dayEnd && b.end_time > dayStart)
        .map((b) => ({ start: b.start_time, end: b.end_time })),
      ...pre.occupying
        .filter(
          (a) =>
            a.start_at.getTime() < dayEnd.getTime() &&
            a.end_at.getTime() > dayStart.getTime(),
        )
        .map((a) => ({ start: a.start_at, end: a.end_at })),
    ];
  }

  private async busyIntervals(
    tenantId: string,
    branchId: string,
    staffId: string,
    dayStart: Date,
    dayEnd: Date,
  ): Promise<Interval[]> {
    const [blocked, occupying] = await Promise.all([
      this.blockedService.findOverlapping(
        tenantId,
        branchId,
        dayStart,
        dayEnd,
        staffId,
      ),
      this.findOccupying(tenantId, branchId, dayStart, dayEnd, {
        staffId,
      }),
    ]);
    return [
      ...blocked.map((b) => ({ start: b.start_time, end: b.end_time })),
      ...occupying.map((a) => ({ start: a.start_at, end: a.end_at })),
    ];
  }

  /**
   * Occupying appointments overlapping [start,end). Excludes CANCELLED/NO_SHOW +
   * soft-deleted (via OCCUPYING_APPOINTMENT_STATUSES + the default soft-delete
   * filter), matching the Appointment module's conflict rule exactly.
   *
   * SCOPE — deliberately asymmetric, and it matters:
   *  - with a `staffId`, the query is NOT branch-filtered. A person cannot be in
   *    two places at once, so "busy at branch A" must also mean "busy at branch
   *    B". This is exactly what the `appointments_no_overlap` exclusion
   *    constraint enforces (`"staffId" WITH =`, no branch in the key). Filtering
   *    by branch here made the app-level check LOOSER than the database, so a
   *    cross-branch double-booking got past this check and was then rejected by
   *    the constraint with a generic message instead of a specific reason.
   *  - without a `staffId` (the branch-level `summary()` facet), the branch
   *    filter is the whole point — it answers "how busy is this branch today?".
   *
   * Runs inside the caller's transaction when a `manager` is supplied. Note that
   * this alone is NOT race-safe under READ COMMITTED (no gap locks): the actual
   * guarantee against concurrent double-booking is the exclusion constraint,
   * which turns the loser of a race into SQLSTATE 23P01 → SLOT_ALREADY_BOOKED.
   */
  private findOccupying(
    tenantId: string,
    branchId: string,
    start: Date,
    end: Date,
    opts: OccupancyOptions = {},
  ): Promise<Appointment[]> {
    const repo = opts.manager
      ? opts.manager.getRepository(Appointment)
      : this.appointments;
    // Plain half-open overlap [start_at, end_at) ∩ [start, end): the gap between
    // appointments is exactly the service duration (a back-to-back booking is
    // legal), identical to the `appointments_no_overlap` DB constraint and to
    // the slot lists.
    const where: FindOptionsWhere<Appointment> = {
      tenant: { id: tenantId },
      status: In(OCCUPYING_APPOINTMENT_STATUSES),
      start_at: LessThan(end),
      end_at: MoreThan(start),
    };
    if (opts.staffId) where.staff = { id: opts.staffId };
    else where.branch = { id: branchId };
    if (opts.excludeAppointmentId) where.id = Not(opts.excludeAppointmentId);
    return repo.find({ where });
  }

  /**
   * The branch's IANA zone, looked up only when a bound is zone-less (the
   * common offset-bearing call pays nothing). Unknown branch → platform zone;
   * `evaluate` then 404s on its own.
   */
  private async inputZone(
    tenantId: string,
    q: AvailabilityQueryDto,
  ): Promise<string> {
    if (!isZonelessIso(q.startTime ?? '') && !isZonelessIso(q.endTime ?? '')) {
      return PLATFORM_TIME_ZONE;
    }
    try {
      const branch = await this.refs.getBranch(tenantId, q.branchId);
      return resolveZone(branch.timezone);
    } catch {
      return PLATFORM_TIME_ZONE;
    }
  }

  private window(
    q: AvailabilityQueryDto,
    zone: string = PLATFORM_TIME_ZONE,
  ): { start: Date; end: Date } {
    const start = parseInstantInZone(q.startTime!, zone);
    const end = parseInstantInZone(q.endTime!, zone);
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      end <= start
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'endTime must be after startTime',
      });
    }
    return { start, end };
  }

  private requireFields(q: AvailabilityQueryDto, fields: string[]): void {
    const missing = fields.filter((f) => {
      const v = (q as any)[f];
      return v === undefined || v === null || v === '';
    });
    if (missing.length > 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: `Missing required query params: ${missing.join(', ')}`,
      });
    }
  }
}
