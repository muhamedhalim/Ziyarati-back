import {
  Interval,
  mergeIntervals,
  subtractIntervals,
} from './scheduling.constants';
import {
  BranchHoursRow,
  MinuteWindow,
  branchOpenWindowsForWeekday,
  clipShiftToBranchHours,
  hhmmToMinutes,
  minutesToHhmm,
} from './branch-hours';

/**
 * THE meaning of a doctor's `staff_schedules` rows — "which shifts does this
 * person work, and which part of each can be booked?".
 *
 * Every reader (the booking engine, the dashboard's staff page, the assistant's
 * roster, Ziyara Booking's slot list) gets its shifts from here, so they cannot
 * disagree about how MANY shifts a day has:
 *
 *  - one `staff_schedules` row is ONE shift. A branch that closes for lunch
 *    trims the shift to two bookable `windows`; it never turns it into two
 *    shifts (the windows alone used to be all a reader got, so one 09:00–21:00
 *    shift looked like two in Ziyara Booking);
 *  - rows that OVERLAP (a duplicate stored before writes were serialized) are
 *    one shift. Rows that only touch (09–12, 12–17) were entered as two shifts
 *    and stay two.
 *
 * Pure functions over rows: no query, no clock, no time zone.
 */

/** The slice of a `staff_schedules` row the rule needs. Active rows only. */
export interface ShiftRow {
  day_of_week: number;
  start_time: string; // 'HH:MM[:SS]', branch-local
  end_time: string;
}

/** Local 'HH:MM' window. */
export interface HhmmWindow {
  start: string;
  end: string;
}

export interface EffectiveShift {
  /** The shift as the clinic entered it. */
  start: string;
  end: string;
  /** The part inside the branch's opening hours — never empty. */
  windows: HhmmWindow[];
}

const toHhmm = (w: MinuteWindow): HhmmWindow => ({
  start: minutesToHhmm(w.start),
  end: minutesToHhmm(w.end),
});

/**
 * One weekday's shifts, in time order, each clipped to the branch's open
 * windows (`branchOpenWindowsForWeekday`; `null` = hours not configured). A
 * shift wholly outside the branch's hours is not a working shift and is left
 * out, as is a degenerate row (end not after start).
 */
export function effectiveShifts(
  rows: readonly Pick<ShiftRow, 'start_time' | 'end_time'>[],
  branchWindows: readonly MinuteWindow[] | null,
): EffectiveShift[] {
  const sorted = rows
    .map((r) => ({
      start: hhmmToMinutes(r.start_time),
      end: hhmmToMinutes(r.end_time),
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const shifts: MinuteWindow[] = [];
  for (const s of sorted) {
    const last = shifts.at(-1);
    if (last && s.start < last.end) last.end = Math.max(last.end, s.end);
    else shifts.push(s);
  }

  return shifts.flatMap((s) => {
    const windows = clipShiftToBranchHours(s, branchWindows);
    return windows.length
      ? [{ ...toHhmm(s), windows: windows.map(toHhmm) }]
      : [];
  });
}

/** The recurring week: only the weekdays (0 = Sunday) with at least one shift. */
export function weeklyEffectiveShifts(
  rows: readonly ShiftRow[],
  branchHours: readonly BranchHoursRow[],
): { dayOfWeek: number; shifts: EffectiveShift[] }[] {
  return [0, 1, 2, 3, 4, 5, 6].flatMap((dayOfWeek) => {
    const shifts = effectiveShifts(
      rows.filter((r) => r.day_of_week === dayOfWeek),
      branchOpenWindowsForWeekday(branchHours, dayOfWeek),
    );
    return shifts.length ? [{ dayOfWeek, shifts }] : [];
  });
}

/** One shift on a concrete date: its bookable windows as absolute instants. */
export type ShiftIntervals = Interval[];

const touches = (a: Interval, b: Interval): boolean =>
  a.start.getTime() <= b.end.getTime() && b.start.getTime() <= a.end.getTime();

/**
 * Adds one-off openings (`calendar_slots`) to a day's shifts. The part already
 * inside a shift adds nothing; a part next to a shift extends it; only a
 * separate opening is a shift of its own.
 */
export function addExtraOpenings(
  shifts: readonly ShiftIntervals[],
  extra: readonly Interval[],
): ShiftIntervals[] {
  const out = shifts.map((windows) => mergeIntervals(windows));
  for (const opening of mergeIntervals([...extra])) {
    for (const part of subtractIntervals(opening, out.flat())) {
      const i = out.findIndex((windows) =>
        windows.some((w) => touches(w, part)),
      );
      if (i >= 0) out[i] = mergeIntervals([...out[i], part]);
      else out.push([part]);
    }
  }
  return sortShifts(out);
}

/**
 * Several people's shifts as one list ("any available doctor"): shifts whose
 * spans overlap or touch are one working period, so a time never sits in two.
 */
export function unionShifts(
  shifts: readonly ShiftIntervals[],
): ShiftIntervals[] {
  const out: ShiftIntervals[] = [];
  for (const windows of sortShifts(shifts.filter((s) => s.length > 0))) {
    const last = out.at(-1);
    const overlapsLast =
      last && windows[0].start.getTime() <= last[last.length - 1].end.getTime();
    if (overlapsLast)
      out[out.length - 1] = mergeIntervals([...last, ...windows]);
    else out.push(windows);
  }
  return out;
}

const sortShifts = (shifts: readonly ShiftIntervals[]): ShiftIntervals[] =>
  [...shifts].sort((a, b) => a[0].start.getTime() - b[0].start.getTime());
