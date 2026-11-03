/**
 * Locale-aware copy for a countdown ("3 days", "ends 3 April 2026") in the two
 * locales the product speaks. Shared by the trial email and the in-app
 * notification catalog so the two channels word a countdown the same way; both
 * render at a different moment, in the reader's own locale, so neither can hand
 * the other a pre-built string.
 *
 * Every function takes the raw template variable and PASSES ANYTHING IT CANNOT
 * INTERPRET THROUGH UNCHANGED (the catalog's `—` placeholder for a missing
 * value, a test sentinel), so a missing producer value degrades to a visible
 * placeholder instead of "0 days".
 *
 * Digits are always Western (0–9), matching the rest of the product's Arabic
 * copy. Arabic number agreement follows the usual rules: 1 and 2 use the
 * singular/dual forms, 3–10 take the plural, 11 and above the accusative
 * singular.
 */

const WHOLE = /^\d+$/;

function asDays(raw: number | string): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  }
  return WHOLE.test(raw.trim()) ? Number(raw.trim()) : null;
}

/** "1 day", "3 days" / "يوم واحد", "يومان", "5 أيام", "14 يومًا". */
export function formatDaysPhrase(
  locale: string,
  days: number | string,
): string {
  const n = asDays(days);
  if (n === null) return String(days);
  if (locale === 'ar') {
    if (n === 1) return 'يوم واحد';
    if (n === 2) return 'يومان';
    if (n >= 3 && n <= 10) return `${n} أيام`;
    return `${n} يومًا`;
  }
  return n === 1 ? '1 day' : `${n} days`;
}

/** The caption under a big day count: "days left" / "أيام متبقية". The count itself is shown separately. */
export function formatDaysLeftCaption(
  locale: string,
  days: number | string,
): string {
  const n = asDays(days);
  if (locale === 'ar') {
    if (n === 1) return 'يوم متبقٍ';
    if (n === 2) return 'يومان متبقيان';
    if (n !== null && n >= 3 && n <= 10) return 'أيام متبقية';
    return 'يومًا متبقيًا';
  }
  return n === 1 ? 'day left' : 'days left';
}

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A calendar date written `YYYY-MM-DD` — already resolved in the clinic's own
 * time zone by the producer — as "3 April 2026" / "3 أبريل 2026" (Gregorian
 * calendar, Western digits). Anything that is not such a date passes through.
 * The date is formatted as a plain calendar day (no time zone applied here), so
 * it can never shift by one across a zone boundary.
 */
export function formatCalendarDate(locale: string, isoDate: string): string {
  const m = CALENDAR_DATE.exec(isoDate.trim());
  if (!m) return isoDate;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return isoDate; // e.g. 2026-02-31
  }
  return new Intl.DateTimeFormat(
    locale === 'ar' ? 'ar-SA-u-nu-latn-ca-gregory' : 'en-GB',
    { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' },
  ).format(date);
}
