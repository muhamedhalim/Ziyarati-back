import { PUBLIC_AVAILABILITY_HORIZON_DAYS } from '../../src/modules/scheduling/availability.service';

/**
 * Dates for fixtures that book through the PUBLIC channel (source `PUBLIC_AI`: the anonymous booking flow, the
 * AI assistant's tools and the waitlist-offer acceptance).
 *
 * GAP-05 made that channel book only what it could have OFFERED, and it is only ever offered the next
 * `PUBLIC_AVAILABILITY_HORIZON_DAYS` days. A fixture that books a hard-coded far-future date (for example
 * `2027-03-15`) is therefore refused with "outside the staff member's working availability", and worse, it
 * would have started passing or failing purely with the calendar. Derive the date from "now" instead.
 *
 * Everything here is UTC, which is what these fixtures' branches use (or, for Asia/Riyadh branches, what their
 * hours are written against: a 12:00Z slot is 15:00 local, inside an 08:00-20:00 schedule).
 */
function assertInsideHorizon(daysAhead: number): void {
  // At least tomorrow, and a day short of the cap so a run that straddles midnight cannot fall outside it.
  if (!Number.isInteger(daysAhead) || daysAhead < 1 || daysAhead >= PUBLIC_AVAILABILITY_HORIZON_DAYS) {
    throw new Error(
      `daysAhead must be an integer in [1, ${PUBLIC_AVAILABILITY_HORIZON_DAYS - 1}] (the public booking horizon is ` +
        `${PUBLIC_AVAILABILITY_HORIZON_DAYS} days); got ${daysAhead}`,
    );
  }
}

/** `daysAhead` days from now at `hourUtc:minuteUtc` UTC, as a Date. */
export function publicBookingInstant(daysAhead: number, hourUtc: number, minuteUtc = 0): Date {
  assertInsideHorizon(daysAhead);
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysAhead, hourUtc, minuteUtc));
}

/** The same instant as the ISO string the booking endpoints take. */
export function publicBookingIso(daysAhead: number, hourUtc: number, minuteUtc = 0): string {
  return publicBookingInstant(daysAhead, hourUtc, minuteUtc).toISOString();
}

/** The UTC calendar date (YYYY-MM-DD) `daysAhead` days from now. */
export function publicBookingDate(daysAhead: number): string {
  return publicBookingInstant(daysAhead, 0).toISOString().slice(0, 10);
}

/**
 * The next UTC date that falls on `weekday` (0 = Sunday … 6 = Saturday), at least `minDaysAhead` days away,
 * for fixtures whose staff schedule covers only one weekday. Always inside the horizon (at most 6 days past
 * `minDaysAhead`).
 */
export function nextPublicBookingWeekday(weekday: number, minDaysAhead = 2): string {
  assertInsideHorizon(minDaysAhead);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new Error(`weekday must be 0-6; got ${weekday}`);
  }
  const first = publicBookingInstant(minDaysAhead, 0);
  const shift = (weekday - first.getUTCDay() + 7) % 7;
  return publicBookingDate(minDaysAhead + shift);
}
