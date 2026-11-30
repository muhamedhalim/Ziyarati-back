/**
 * Synthetic identifier generator and fixture lint (spec 020, task T195; V2.7 §6.2.2, R-19, quickstart Q36).
 *
 * Reserved synthetic range (documented here, the single source of truth):
 *  - National-id-like values: exactly 10 digits starting with `99`. Real Saudi national ids start with 1 and
 *    iqama numbers with 2, so `99xxxxxxxx` can never be a real person.
 *  - Member-id-like values: `SYN-M-` followed by 6 to 20 upper-case letters or digits.
 *
 * Everything the OBA environment sends or stores must be inside this range. The lint fails on any 10-digit
 * value starting with 1 or 2 (the real national id / iqama shape) that is not inside the reserved range.
 */

export const SYNTHETIC_NATIONAL_ID_PREFIX = '99';
export const SYNTHETIC_MEMBER_ID_PREFIX = 'SYN-M-';

/** Per-line opt-out for negative tests that must feed a real-shaped value to the guard. */
export const NEGATIVE_TEST_MARKER = 'lint-allow-nonsynthetic';

const NATIONAL_ID_RE = /^99\d{8}$/;
const MEMBER_ID_RE = /^SYN-M-[A-Z0-9]{6,20}$/;
/** The shape of a real national id (1…) or iqama (2…): ten digits, not part of a longer digit run. */
const REAL_ID_SHAPE_RE = /(?<![\w.-])[12]\d{9}(?![\d.])/g;

export function isSyntheticNationalId(value: string): boolean {
  return NATIONAL_ID_RE.test(value);
}

export function isSyntheticMemberId(value: string): boolean {
  return MEMBER_ID_RE.test(value);
}

/** Deterministic national-id-like value in the reserved range, from a non-negative integer sequence. */
export function syntheticNationalId(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0 || seq > 99_999_999) {
    throw new RangeError('sequence must be an integer in 0..99999999');
  }
  return `${SYNTHETIC_NATIONAL_ID_PREFIX}${String(seq).padStart(8, '0')}`;
}

/** Deterministic member-id-like value in the reserved range. */
export function syntheticMemberId(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0 || seq > 999_999_999) {
    throw new RangeError('sequence must be an integer in 0..999999999');
  }
  return `${SYNTHETIC_MEMBER_ID_PREFIX}${String(seq).padStart(9, '0')}`;
}

export interface IdentifierViolation {
  value: string;
  index: number;
}

/** Returns every real-id-shaped value found in `text`. An empty array means the text is clean. */
export function findNonSyntheticIdentifiers(
  text: string,
): IdentifierViolation[] {
  const out: IdentifierViolation[] = [];
  let offset = 0;
  for (const line of text.split(/\r?\n/)) {
    // A line that deliberately feeds a real-shaped value to a negative test carries this marker.
    if (!line.includes(NEGATIVE_TEST_MARKER)) {
      for (const m of line.matchAll(REAL_ID_SHAPE_RE)) {
        out.push({ value: m[0], index: offset + (m.index ?? 0) });
      }
    }
    offset += line.length + 1; // approximate for CRLF
  }
  return out;
}

/** Fixture lint: throws, naming the file, when `text` holds a non-synthetic identifier. */
export function lintFixtureText(name: string, text: string): void {
  const bad = findNonSyntheticIdentifiers(text);
  if (bad.length > 0) {
    // Values are not echoed: a real identifier must never land in a CI log.
    throw new Error(
      `${name}: ${bad.length} non-synthetic identifier(s) outside the reserved range ` +
        `(national ids must start with ${SYNTHETIC_NATIONAL_ID_PREFIX})`,
    );
  }
}

/** True when a patient/member identifier is acceptable for the `oba` environment. */
export function isObaSafeIdentifier(value: string): boolean {
  return isSyntheticNationalId(value) || isSyntheticMemberId(value);
}
