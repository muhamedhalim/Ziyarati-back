import type { RecurringFrequency } from '../../entities/Finance/RecurringExpenseRule';

/**
 * The calendar of a recurring expense rule (FR-014). Pure.
 *
 * A rule has an occurrence in a month when the month is one of its periods:
 * MONTHLY every month from the start month; QUARTERLY every third month and
 * YEARLY every twelfth, both ANCHORED to the start date's month. The occurrence
 * falls on `dayOfPeriod` (1–28, so it exists in every month). An occurrence is
 * generated only when its date is on or after `startOn`, on or before `endOn`,
 * and not in the future. The period key (`YYYY-MM`) is what makes generation
 * idempotent: `recurring:{rule}:{period}` on the expense `source_key`.
 */

const STEP: Record<RecurringFrequency, number> = {
  MONTHLY: 1,
  QUARTERLY: 3,
  YEARLY: 12,
};

export interface RuleSchedule {
  frequency: RecurringFrequency;
  dayOfPeriod: number;
  /** `YYYY-MM-DD` */
  startOn: string;
  /** `YYYY-MM-DD` or null */
  endOn: string | null;
}

export interface Occurrence {
  /** `YYYY-MM` */
  period: string;
  /** `YYYY-MM-DD` — the incurred date before any period-lock shift. */
  date: string;
}

const monthIndex = (period: string): number =>
  Number(period.slice(0, 4)) * 12 + (Number(period.slice(5, 7)) - 1);

const periodOfIndex = (index: number): string =>
  `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;

/** The most occurrences one run will create for a rule (a catch-up bound, not a business limit). */
export const MAX_CATCH_UP_OCCURRENCES = 36;

/**
 * Every occurrence of the rule up to and including `today` (clinic-local), oldest
 * first, skipping periods at or before `afterPeriod` (the rule's last generated
 * period — only a hint: the expense `source_key` is the real guard).
 */
export function dueOccurrences(
  rule: RuleSchedule,
  today: string,
  afterPeriod: string | null = null,
  limit: number = MAX_CATCH_UP_OCCURRENCES,
): Occurrence[] {
  const startIndex = monthIndex(rule.startOn.slice(0, 7));
  const endIndex = monthIndex(today.slice(0, 7));
  const skipThrough = afterPeriod ? monthIndex(afterPeriod) : -1;
  const out: Occurrence[] = [];
  for (let i = startIndex; i <= endIndex; i += STEP[rule.frequency]) {
    if (i <= skipThrough) continue;
    const period = periodOfIndex(i);
    const date = `${period}-${String(rule.dayOfPeriod).padStart(2, '0')}`;
    if (date < rule.startOn || date > today) continue;
    if (rule.endOn && date > rule.endOn) break;
    out.push({ period, date });
    if (out.length >= limit) break;
  }
  return out;
}

/** The source key that makes a rule-period idempotent. */
export const recurringSourceKey = (ruleId: string, period: string): string =>
  `recurring:${ruleId}:${period}`;
