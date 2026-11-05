import { isValidE164, toE164 } from './phone.util';

/**
 * Rules the E.164 backfill migration (1730150000000-NormalizePhonesToE164)
 * applies to ONE stored phone value. Pure and side-effect free so the rules can
 * be unit-tested and reused for the dry-run report.
 *
 *  - already canonical E.164 .................... `unchanged`
 *  - `+…` / `00…` international, any separators .. `converted` (own country)
 *  - national `05xxxxxxxx` / `5xxxxxxxx` ......... `converted` as Saudi (default)
 *  - bare WhatsApp-style `966…` (11–15 digits) ... `converted` ("+" added)
 *  - anything else (letters, wrong length, not a
 *    real number for its country) ................ `unparsed` — LEFT AS IS
 *  - null / blank ................................ `empty` — skipped
 *
 * Nothing is ever truncated, guessed at beyond the Saudi default the product has
 * always assumed for national numbers, or deleted.
 */
export type PhoneBackfillOutcome =
  | 'converted'
  | 'unchanged'
  | 'unparsed'
  | 'empty';

export interface PhoneBackfillResult {
  outcome: PhoneBackfillOutcome;
  /** The E.164 value for `converted`/`unchanged`; absent otherwise. */
  value?: string;
}

/** Every column that stores a person/clinic phone typed by a user. */
export const PHONE_BACKFILL_TARGETS: ReadonlyArray<{
  table: string;
  column: string;
}> = [
  { table: 'customers', column: 'phone' },
  { table: 'users', column: 'phone' },
  { table: 'patients', column: 'phone' },
  { table: 'branches', column: 'phone' },
  { table: 'branches', column: 'whatsapp_phone' },
  { table: 'tenants', column: 'contact_phone' },
  { table: 'customer_profiles', column: 'emergency_contact_phone' },
  { table: 'contact_leads', column: 'phone' },
];

export function classifyLegacyPhone(raw: unknown): PhoneBackfillResult {
  if (typeof raw !== 'string' || raw.trim() === '') return { outcome: 'empty' };
  const value = raw.trim();

  // `unchanged` only when the STORED text is already canonical; padding around a
  // canonical number still has to be rewritten.
  if (isValidE164(value)) {
    return { outcome: value === raw ? 'unchanged' : 'converted', value };
  }

  const direct = toE164(value);
  if (direct) return { outcome: 'converted', value: direct };

  // Bare international digits ("966500000000", the shape WhatsApp ids use):
  // a national number of that length cannot exist, so read it as "+<digits>".
  if (/^[\d\s().-]+$/.test(value)) {
    const digits = value.replace(/\D/g, '');
    if (/^[1-9]\d{10,14}$/.test(digits)) {
      const bare = toE164(`+${digits}`);
      if (bare) return { outcome: 'converted', value: bare };
    }
  }
  return { outcome: 'unparsed' };
}

/** A value safe to print in logs: a phone number is personal data. */
export function maskPhone(value: string | null | undefined): string {
  const v = String(value ?? '');
  if (v.length <= 6) return '***';
  return `${v.slice(0, 4)}…${v.slice(-2)}`;
}
