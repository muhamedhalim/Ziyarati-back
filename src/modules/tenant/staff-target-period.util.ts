import { StaffTargetPeriod } from '../../entities/Staff/StaffTarget';
import {
  dayRangeInZone,
  monthDateBounds,
} from '../analytics/analytics.constants';

/**
 * Day of week a clinic week starts on (0 = Sunday). Saudi Arabia's work week
 * runs Sunday–Thursday, so weekly goals are Sunday–Saturday. A business
 * decision, kept in ONE constant.
 */
export const WEEK_STARTS_ON = 0;

export interface StaffTargetPeriodRange {
  type: StaffTargetPeriod;
  /** Local calendar dates, inclusive. */
  periodStart: string;
  periodEnd: string;
  /** The instants those local days cover in the clinic's timezone. */
  start: Date;
  end: Date;
}

const DAY_MS = 86_400_000;

/** Pure calendar arithmetic on 'YYYY-MM-DD' (UTC-anchored, no tz drift). */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * The period of `type` that contains local calendar date `anchor`.
 * Daily = that day; weekly = the clinic week; monthly = the calendar month.
 */
export function resolveStaffTargetPeriod(
  type: StaffTargetPeriod,
  anchor: string,
  tz: string,
): StaffTargetPeriodRange {
  let periodStart: string;
  let periodEnd: string;
  if (type === StaffTargetPeriod.DAILY) {
    periodStart = periodEnd = anchor;
  } else if (type === StaffTargetPeriod.WEEKLY) {
    const [y, m, d] = anchor.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    periodStart = addDays(anchor, -((dow - WEEK_STARTS_ON + 7) % 7));
    periodEnd = addDays(periodStart, 6);
  } else {
    const { firstDay, lastDay } = monthDateBounds(anchor.slice(0, 7));
    periodStart = firstDay;
    periodEnd = lastDay;
  }
  return {
    type,
    periodStart,
    periodEnd,
    start: dayRangeInZone(periodStart, tz).start,
    end: dayRangeInZone(periodEnd, tz).end,
  };
}
