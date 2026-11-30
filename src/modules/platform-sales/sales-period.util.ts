import { AppError, ErrorCode } from '../../common/errors';
import {
  PLATFORM_TIME_ZONE,
  platformMonth,
  zonedWallToUtc,
} from '../scheduling/timezone.util';

/**
 * Sales periods are SAUDI CALENDAR MONTHS (Asia/Riyadh), addressed as `YYYY-MM`.
 *
 * Boundaries are the Riyadh month start expressed as a UTC instant and handed
 * to SQL as ISO instants — never derived from the host's local time. A payment
 * made at 01:00 on the 1st in Riyadh (22:00 UTC the day before) belongs to the
 * NEW month, the one the sales team sees on their calendar.
 */
export interface SalesPeriod {
  /** 'YYYY-MM' */
  period: string;
  /** 'YYYY-MM-01' — the value stored in `sales_targets.period_month`. */
  periodMonth: string;
  /** Inclusive lower bound. */
  start: Date;
  /** EXCLUSIVE upper bound (first instant of the next month). */
  end: Date;
  daysInMonth: number;
}

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function parseSalesPeriod(period: string): SalesPeriod {
  const m = PERIOD_RE.exec(period);
  if (!m) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'period must be a month in the form YYYY-MM',
      publicContext: { field: 'period' },
    });
  }
  const year = Number(m[1]);
  const month = Number(m[2]); // 1..12
  const start = zonedWallToUtc(year, month, 1, 0, 0, PLATFORM_TIME_ZONE);
  const end =
    month === 12
      ? zonedWallToUtc(year + 1, 1, 1, 0, 0, PLATFORM_TIME_ZONE)
      : zonedWallToUtc(year, month + 1, 1, 0, 0, PLATFORM_TIME_ZONE);
  return {
    period,
    periodMonth: `${m[1]}-${m[2]}-01`,
    start,
    end,
    daysInMonth: new Date(Date.UTC(year, month, 0)).getUTCDate(),
  };
}

/** `YYYY-MM` of an instant, on the Saudi calendar. */
export function salesPeriodOf(instant: Date): string {
  return platformMonth(instant);
}

/** The period containing `now` (injectable for tests). */
export function currentSalesPeriod(now: Date = new Date()): SalesPeriod {
  return parseSalesPeriod(salesPeriodOf(now));
}

/** The period is strictly before the one containing `now` — i.e. fully closed. */
export function isPastSalesPeriod(
  period: SalesPeriod,
  now: Date = new Date(),
): boolean {
  return period.end.getTime() <= currentSalesPeriod(now).start.getTime();
}
