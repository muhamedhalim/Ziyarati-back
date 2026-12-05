import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

import { toE164 } from '../../common/utils/phone.util';

export type SmsRecipientRefusal =
  | 'INVALID'
  | 'NOT_MOBILE'
  | 'COUNTRY_NOT_ALLOWED';

export type SmsRecipientCheck =
  | { ok: true; e164: string; country: string }
  | { ok: false; reason: SmsRecipientRefusal };

/**
 * Whether `raw` may receive an SMS: a valid number (any accepted spelling, default country SA),
 * of a mobile type, in one of `allowedCountries`. The destination allow-list is the first defence
 * against SMS pumping (premium-rate destinations).
 */
export function checkSmsRecipient(
  raw: unknown,
  allowedCountries: readonly string[],
): SmsRecipientCheck {
  const e164 = toE164(raw);
  if (!e164) return { ok: false, reason: 'INVALID' };
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed?.isValid()) return { ok: false, reason: 'INVALID' };
  const type = parsed.getType();
  if (type !== 'MOBILE' && type !== 'FIXED_LINE_OR_MOBILE') {
    return { ok: false, reason: 'NOT_MOBILE' };
  }
  const country = parsed.country ?? '';
  if (!allowedCountries.includes(country)) {
    return { ok: false, reason: 'COUNTRY_NOT_ALLOWED' };
  }
  return { ok: true, e164, country };
}

export function parseAllowedCountries(value: string | undefined): string[] {
  return String(value || 'SA')
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter((c) => /^[A-Z]{2}$/.test(c));
}
