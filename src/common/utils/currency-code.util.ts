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

/**
 * FIN-007 — currencies a payment / settlement may be denominated in (ISO 4217,
 * upper-case). Free text used to reach the gateway and the settlement sums.
 *
 * FIN-X6: KWD, BHD, OMR and JOD are deliberately NOT here. They have three decimal
 * places, while every money column is numeric(14,2) and amounts are compared in
 * x100 cents: a payment in one of them would be silently rounded to two places.
 * (Tap's own formatting helpers still understand them, so a webhook for one is read
 * correctly.) Add them back only together with three-decimal storage.
 */
export const SUPPORTED_PAYMENT_CURRENCIES = [
  'SAR',
  'AED',
  'QAR',
  'EGP',
  'USD',
  'EUR',
  'GBP',
] as const;
