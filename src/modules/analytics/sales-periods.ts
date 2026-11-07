import { ReportDate, dayRangeUtc } from './analytics.constants';

/** A to-date period and the same span one period earlier — what a sales card compares against. */
export interface SalesPeriod {
  from: ReportDate;
  to: ReportDate;
  priorFrom: ReportDate;
  priorTo: ReportDate;
}

export interface SalesPeriods {
  today: SalesPeriod;
  week: SalesPeriod;
  month: SalesPeriod;
}

const shiftDays = (date: ReportDate, n: number): ReportDate =>
  new Date(dayRangeUtc(date).start.getTime() + n * 86_400_000)
    .toISOString()
    .slice(0, 10);

const daysInMonth = (year: number, month1: number): number =>
  new Date(Date.UTC(year, month1, 0)).getUTCDate();

/**
 * The three to-date periods the dashboard shows for a clinic-local `today`
 * (`YYYY-MM-DD`). Pure calendar arithmetic — `today` is already in the
 * clinic's zone, so no timezone is involved.
 *
 *  - today  : today                         vs yesterday
 *  - week   : Monday..today (ISO week)      vs the same weekdays of last week
 *  - month  : the 1st..today                vs the same days of last month
 *             (clamped to the shorter month: 31 Mar compares with 1..28/29 Feb)
 *
 * Comparing like with like (a part-week against a part-week) is what makes the
 * change % meaningful mid-period.
 */
export function salesPeriods(today: ReportDate): SalesPeriods {
  const d = new Date(`${today}T00:00:00Z`);
  const monday = shiftDays(today, -((d.getUTCDay() + 6) % 7));

  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const pad = (n: number) => String(n).padStart(2, '0');
  const priorDay = Math.min(d.getUTCDate(), daysInMonth(prevY, prevM));

  return {
    today: {
      from: today,
      to: today,
      priorFrom: shiftDays(today, -1),
      priorTo: shiftDays(today, -1),
    },
    week: {
      from: monday,
      to: today,
      priorFrom: shiftDays(monday, -7),
      priorTo: shiftDays(today, -7),
    },
    month: {
      from: `${y}-${pad(m)}-01`,
      to: today,
      priorFrom: `${prevY}-${pad(prevM)}-01`,
      priorTo: `${prevY}-${pad(prevM)}-${pad(priorDay)}`,
    },
  };
}
