import {
  parsePhoneNumberFromString,
  type CountryCode,
} from 'libphonenumber-js/max';

/**
 * One phone-number rule for every person-identifying phone the API accepts
 * (patients, staff, public bookings) — CRM-PHONE-01: these fields used to take
 * any string up to their length cap, so "not-a-phone" became a patient's phone.
 *
 * Deliberately format-tolerant rather than strict E.164, because the numbers
 * already stored are in three shapes and all three are legitimate:
 *   - national, as typed at a Saudi front desk:   0500000000
 *   - international:                               +966 50 000 0000 / 00966…
 *   - WhatsApp ids (digits only, no plus):          966500000000
 * Converting between them needs the country, which a raw national number does
 * not carry (see `normalizeE164` in whatsapp/template-components.util.ts), so
 * nothing is rewritten here: the value is stored as given (trimmed).
 *
 * The rule: an optional leading `+`, then 7–15 digits (E.164's ceiling is 15),
 * which may be grouped by spaces, dashes, dots or parentheses. Letters, a `+`
 * anywhere but the start, and too few/too many digits are refused.
 */
export const PHONE_PATTERN = /^\+?(?:[\s().-]*\d){7,15}[\s().-]*$/;

export const PHONE_MESSAGE =
  'phone must be a phone number: 7–15 digits, optionally starting with + (spaces, dashes, dots and brackets allowed)';

/**
 * ── Country-aware validation / E.164 normalisation ─────────────────────────
 * Uses libphonenumber-js `max` metadata (the `min` build wrongly accepts e.g.
 * Egyptian `0101234567`). The frontend uses the same build so both sides agree.
 */
export const DEFAULT_PHONE_COUNTRY: CountryCode = 'SA';

/** E.164 ceiling: "+" and at most 15 digits. */
export const E164_MAX_LENGTH = 16;

export const PHONE_INVALID_MESSAGE =
  'phone must be a valid phone number for its country, in international format (e.g. +966512345678)';

/**
 * Parse any accepted spelling to canonical E.164 (`+966512345678`), or `null`
 * when it is not a valid number. Numbers with `+`/`00` carry their own country;
 * national spellings (`0512345678`, `512345678`) use `defaultCountry`.
 * Letters and stray symbols are rejected (not stripped).
 */
export function toE164(
  raw: unknown,
  defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY,
): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || !/^\+?[\d\s().-]+$/.test(value)) return null;
  const international = value.startsWith('00') ? `+${value.slice(2)}` : value;
  const parsed = parsePhoneNumberFromString(international, defaultCountry);
  return parsed && parsed.isValid() ? parsed.number : null;
}

/** Strictly E.164 and valid for its country — what the API accepts on write. */
export function isValidE164(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length <= E164_MAX_LENGTH &&
    /^\+[1-9]\d{6,14}$/.test(value) &&
    toE164(value) === value
  );
}

export const WA_ID_INVALID_MESSAGE =
  'must be a valid international phone number (digits, e.g. 966512345678)';

/**
 * WhatsApp ids are a valid E.164 number WITHOUT the "+" (`966512345678`) — the
 * shape Meta webhooks deliver and `whatsapp_contacts.wa_id` stores. Accepts any
 * spelling `toE164` accepts and returns the digits, or `null` when invalid.
 */
export function toWaId(
  raw: unknown,
  defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY,
): string | null {
  const e164 = toE164(raw, defaultCountry);
  return e164 ? e164.slice(1) : null;
}

export function isValidWaId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^[1-9]\d{6,14}$/.test(value) &&
    toWaId(`+${value}`) === value
  );
}

/**
 * The digits of a phone number, for comparing two spellings of the same number
 * ("050 000 0000" vs "0500000000"). Never stored — only compared.
 */
export function phoneDigits(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\D/g, '');
}

/** Two spellings of one valid number. Blank or unreadable numbers are never "the same". */
export function isSamePhone(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = toE164(a ?? '');
  return !!left && left === toE164(b ?? '');
}

/**
 * The digits a phone SEARCH should look for inside stored numbers, or `null`
 * when the term is not phone-shaped (letters, or fewer than 3 digits).
 *
 * Patients are stored in E.164 (`+966501234567`) but a front desk types the
 * national spelling (`0501234567`, `050 123`) or the international one with
 * `00`. Dropping the `00` / single trunk `0` prefix leaves digits that are a
 * substring of the stored number's digits in every one of those spellings,
 * including partial input while the user is still typing.
 */
export function phoneSearchDigits(term: string): string | null {
  const value = term.trim();
  if (!/^\+?[\d\s().-]+$/.test(value)) return null;
  let digits = phoneDigits(value);
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  return digits.length >= 3 ? digits : null;
}

/**
 * Spec 022 (T025) — every digit spelling under which a clinic may have STORED this exact number,
 * for an exact match against `regexp_replace(customers.phone, '\D', '', 'g')`
 * (index `IDX_customers_phone_digits`). Never a prefix or substring match.
 *
 *   +966501234567 → 966501234567 (international / WhatsApp id), 00966501234567,
 *                   0501234567 (national, trunk prefix), 501234567 (national significant number)
 *
 * The national spellings carry no country, so they are only produced for numbers of the
 * default country (where a clinic's front desk types them): `0501234567` read as SA can only
 * be this number. For any other country only the international spellings match, so a number
 * is never linked to a different one. Returns `[]` for anything that is not valid E.164.
 */
export function phoneMatchDigits(
  e164: string,
  defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY,
): string[] {
  if (!isValidE164(e164)) return [];
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return [];
  const international = e164.slice(1);
  const variants = new Set([international, `00${international}`]);
  if (parsed.country === defaultCountry) {
    const nsn = String(parsed.nationalNumber);
    for (const national of [nsn, `0${nsn}`]) {
      if (toE164(national, defaultCountry) === e164) variants.add(national);
    }
  }
  return Array.from(variants);
}
