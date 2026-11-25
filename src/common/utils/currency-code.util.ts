/**
 * ISO-4217 alphabetic currency codes are exactly three letters.
 *
 * `appointments.currency` (and every other stored amount's currency) is
 * `varchar(3)`, whereas `tenant_settings.currency` is an unbounded `varchar`.
 * A clinic setting that is not a 3-letter code therefore passes validation and
 * storage and only blows up later, at the INSERT of a booking (SQLSTATE 22001),
 * where it used to surface as an opaque 500 DATABASE_ERROR. This is the single
 * definition both the settings DTO (reject at the source) and the booking path
 * (refuse clearly if legacy data is already malformed) use.
 */
export const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

/** Trimmed, upper-cased code, or `null` when it is not a 3-letter code. */
export function normalizeCurrencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return CURRENCY_CODE_PATTERN.test(code) ? code : null;
}
