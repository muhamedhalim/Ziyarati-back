import { safeZone, zonedDayBoundsUtc, zonedYmd } from './timezone.util';

/**
 * THE meaning of a branch's `working_hours` rows — "when is this branch open?".
 *
 * Booking (`StaffScheduleService.getAvailability` → `AvailabilityService`) and
 * the WhatsApp AI schedule (`WhatsappAiHoursService`) both read the same rows,
 * and until this module existed they read them differently: booking treated a
 * weekday with no row as "the branch imposes no constraint", the AI treated it
 * as "closed". One rule now, in one place:
 *
 *  - NO rows at all for the branch → hours are NOT CONFIGURED (`null`): the
 *    branch imposes no constraint and nothing can be judged from its hours.
 *  - Rows exist → only the listed windows are open. A weekday with no open row
 *    is CLOSED, and an explicit `is_closed` row closes its whole day.
 *
 * Holidays are a separate, harder rule (a holiday closes the day whatever the
 * hours say); callers apply them with `holidayAppliesOn`.
 */

/** The slice of a `working_hours` row the rule needs. */
export interface BranchHoursRow {
  day_of_week: number; // 0 = Sunday … 6 = Saturday, in the branch's local calendar
  start_time: string; // 'HH:MM[:SS]'
  end_time: string;
  is_closed: boolean;
}

/** A local open window, in minutes since the branch's local midnight. */
export interface MinuteWindow {
  start: number;
  end: number;
}

export const MINUTES_PER_DAY = 24 * 60;

export const hhmmToMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.slice(0, 5).split(':').map(Number);
  return h * 60 + m;
};

/** A window whose end is not after its start crosses midnight (legacy rows). */
const crossesMidnight = (r: BranchHoursRow): boolean =>
  hhmmToMinutes(r.end_time) <= hhmmToMinutes(r.start_time);

/**
 * The open windows of `weekday` (local minutes), or `null` when the branch has
 * no hours configured at all. `[]` = closed that day.
 *
 * An overnight window (22:00–02:00) contributes its own day's part here
 * (22:00–24:00) and its tail to the next weekday (00:00–02:00).
 */
export function branchOpenWindowsForWeekday(
  rows: readonly BranchHoursRow[],
  weekday: number,
): MinuteWindow[] | null {
  if (rows.length === 0) return null;
  if (rows.some((r) => r.day_of_week === weekday && r.is_closed)) return [];

  const previous = (weekday + 6) % 7;
  const windows: MinuteWindow[] = [];
  for (const r of rows) {
    if (r.is_closed) continue;
    const start = hhmmToMinutes(r.start_time);
    const end = hhmmToMinutes(r.end_time);
    if (r.day_of_week === weekday) {
      windows.push({ start, end: crossesMidnight(r) ? MINUTES_PER_DAY : end });
    } else if (
      r.day_of_week === previous &&
      crossesMidnight(r) &&
      end > 0 &&
      // An explicit closed row on the previous day closes its overnight tail too.
      !rows.some((x) => x.day_of_week === previous && x.is_closed)
    ) {
      windows.push({ start: 0, end });
    }
  }
  return mergeWindows(windows);
}

/**
 * Overlapping or touching windows as one: 09:00–13:00 + 13:00–17:00 is a branch
 * open 09:00–17:00 without a break, so it must not cut a shift in two.
 */
function mergeWindows(windows: MinuteWindow[]): MinuteWindow[] {
  const out: MinuteWindow[] = [];
  for (const w of [...windows].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else out.push({ ...w });
  }
  return out;
}

/**
 * The status of one weekday, as every reader must report it (owner decision
 * D1, 2026-12-16): the same answer booking acts on.
 *
 *  - `NOT_CONFIGURED` — the branch has no hours at all; nothing can be said.
 *  - `CLOSED` — hours exist and this weekday has no open window (unlisted, or
 *    an explicit `is_closed` row).
 *  - `OPEN` — with the windows booking uses, overnight tails included.
 *
 * Before D1 the assistant's `branchInfo` reported an unlisted weekday as "not
 * published" while booking offered no slot on it.
 */
export type BranchDayStatus =
  | { status: 'NOT_CONFIGURED'; windows: [] }
  | { status: 'CLOSED'; windows: [] }
  | { status: 'OPEN'; windows: MinuteWindow[] };

export function branchDayStatus(
  rows: readonly BranchHoursRow[],
  weekday: number,
): BranchDayStatus {
  const windows = branchOpenWindowsForWeekday(rows, weekday);
  if (windows === null) return { status: 'NOT_CONFIGURED', windows: [] };
  return windows.length
    ? { status: 'OPEN', windows }
    : { status: 'CLOSED', windows: [] };
}

/** One weekday of a branch's published week, in local 'HH:MM'. */
export interface BranchWeekday {
  dayOfWeek: number;
  status: BranchDayStatus['status'];
  hours: { start: string; end: string }[];
}

/**
 * The whole week (Sunday first) as every screen shows it: the dashboard's
 * opening-hours card, the marketplace clinic page and the assistant.
 */
export function branchWeek(rows: readonly BranchHoursRow[]): BranchWeekday[] {
  return [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => {
    const { status, windows } = branchDayStatus(rows, dayOfWeek);
    return {
      dayOfWeek,
      status,
      hours: windows.map((w) => ({
        start: minutesToHhmm(w.start),
        end: minutesToHhmm(w.end),
      })),
    };
  });
}

/**
 * A staff member's shift on one weekday, clipped to the branch's open windows
 * for that weekday — THE "schedule ∩ branch hours" rule.
 *
 * `branchWindows` is what {@link branchOpenWindowsForWeekday} returned:
 *  - `null` (branch hours not configured) → the shift passes through untouched;
 *  - `[]` (closed that day) → nothing;
 *  - otherwise → each overlap of the shift with an open window.
 *
 * Called only by `effectiveShifts` (`staff-shifts.ts`), which booking, the
 * dashboard and the assistant's roster all read, so "the doctor
 * works Friday 09:00–17:00" can never be said about a day booking treats as
 * closed. Before, the roster re-implemented the intersection in SQL and treated
 * an unlisted weekday of a CONFIGURED branch as open.
 */
export function clipShiftToBranchHours(
  shift: MinuteWindow,
  branchWindows: readonly MinuteWindow[] | null,
): MinuteWindow[] {
  const open = branchWindows ?? [{ start: 0, end: MINUTES_PER_DAY }];
  const out: MinuteWindow[] = [];
  for (const w of open) {
    const start = Math.max(shift.start, w.start);
    const end = Math.min(shift.end, w.end);
    if (start < end) out.push({ start, end });
  }
  return out;
}

/** Minutes since midnight → 'HH:MM' (24:00 for an end-of-day boundary). */
export const minutesToHhmm = (m: number): string =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/**
 * Weekday (0=Sun … 6=Sat) of a 'YYYY-MM-DD' LOCAL calendar date, computed from
 * the date parts alone (no instant, so no zone can shift it).
 */
export function weekdayOfYmd(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Is a branch open at `at`, judged in the BRANCH's own timezone?
 *
 *  - `null` — no hours configured, so open/closed cannot be judged.
 *  - `true` / `false` — per {@link branchOpenWindowsForWeekday}.
 */
export function isOpenAt(
  rows: readonly BranchHoursRow[],
  timezone: string | null | undefined,
  at: Date,
): boolean | null {
  if (rows.length === 0) return null;
  const tz = safeZone(timezone);
  const ymd = zonedYmd(at, tz);
  const minute = Math.floor(
    (at.getTime() - zonedDayBoundsUtc(ymd, tz).dayStart.getTime()) / 60_000,
  );
  const windows = branchOpenWindowsForWeekday(rows, weekdayOfYmd(ymd)) ?? [];
  return windows.some((w) => minute >= w.start && minute < w.end);
}
