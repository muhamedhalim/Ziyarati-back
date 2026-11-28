/**
 * FHIR serialization rules of V2.7 (spec 020, task T073). Pure functions, no I/O.
 *
 * Only rules V2.7 states are enforced. A maximum length V2.7 gives for a datatype but that is not
 * recorded here is `UNKNOWN`: `MAX_LENGTHS` holds `null` and the check is skipped, never guessed.
 */

export class SerializationError extends Error {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(`${rule}: ${message}`);
    this.name = 'SerializationError';
  }
}

/** Time tolerance when comparing a message time with another (V2.7 §3.5). */
export const TIME_TOLERANCE_MS = 15 * 60 * 1000;

/** Maximum lengths per datatype (§3.1, §3.3.1-3.3.2, §3.4). `null` = UNKNOWN, not enforced. */
export const MAX_LENGTHS: Record<string, number | null> = {
  identifierValue: null,
  string: null,
  codeableConceptText: null,
  attachmentTitle: null,
};

export function assertMaxLength(
  kind: keyof typeof MAX_LENGTHS,
  value: string,
): void {
  const max = MAX_LENGTHS[kind];
  if (max !== null && value.length > max) {
    throw new SerializationError(
      'maxLength',
      `${kind} is ${value.length} characters, the limit is ${max}`,
    );
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Removes null, undefined, empty strings, empty objects and empty arrays, recursively. An array whose
 * cardinality is reduced to one element stays an array (V2.7 §3.1). `0` and `false` are values and stay.
 */
export function stripEmpty<T>(input: T): T | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === 'string') return input.length === 0 ? undefined : input;
  if (Array.isArray(input)) {
    const kept = input.map((v) => stripEmpty(v)).filter((v) => v !== undefined);
    return (kept.length === 0 ? undefined : kept) as T | undefined;
  }
  if (isPlainObject(input)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      const cleaned = stripEmpty(v);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return (Object.keys(out).length === 0 ? undefined : out) as T | undefined;
  }
  return input;
}

export interface FhirIdentifier {
  system: string;
  value: string;
}

/** An identifier needs both a system and a value (§3.3.1). */
export function identifier(system: string, value: string): FhirIdentifier {
  if (!system || !system.trim()) {
    throw new SerializationError('identifier', 'system is required');
  }
  if (!value || !value.trim()) {
    throw new SerializationError('identifier', 'value is required');
  }
  assertMaxLength('identifierValue', value);
  return { system, value };
}

export interface FhirMoney {
  value: number;
  currency: string;
}

/** Money needs a finite value and a currency code (§3.3.2). */
export function money(value: number, currency: string): FhirMoney {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new SerializationError('money', 'value must be a finite number');
  }
  if (!currency || !/^[A-Z]{3}$/.test(currency)) {
    throw new SerializationError(
      'money',
      'currency must be a three-letter ISO 4217 code',
    );
  }
  return { value, currency };
}

const FULL_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DATE_TIME_WITH_ZONE =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/** A date must be complete: year, month and day (§3.4). */
export function completeDate(value: string): string {
  if (!FULL_DATE.test(value)) {
    throw new SerializationError(
      'date',
      'a complete YYYY-MM-DD date is required',
    );
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new SerializationError('date', 'not a real calendar date');
  }
  return value;
}

/** A timestamp must carry a time zone (§6.2.11 row 3). */
export function dateTimeWithZone(value: string): string {
  if (!DATE_TIME_WITH_ZONE.test(value)) {
    throw new SerializationError(
      'dateTime',
      'a date-time to the second with a time zone is required',
    );
  }
  if (Number.isNaN(Date.parse(value))) {
    throw new SerializationError('dateTime', 'not a real instant');
  }
  return value;
}

/** Formats an instant with an explicit zone (UTC, `Z`), to the second. */
export function toInstant(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export interface FhirCoding {
  system?: string;
  code?: string;
  display?: string;
}

/** A CodeableConcept carries at most two codings (§3.5). */
export function codeableConcept(
  codings: FhirCoding[],
  text?: string,
): { coding: FhirCoding[]; text?: string } {
  if (codings.length > 2) {
    throw new SerializationError(
      'codeableConcept',
      `at most two codings are allowed, got ${codings.length}`,
    );
  }
  if (text) assertMaxLength('codeableConceptText', text);
  return { coding: codings, ...(text ? { text } : {}) };
}

/** True when two instants differ by no more than the ±15 minute tolerance (§3.5). */
export function withinTolerance(
  a: string | Date,
  b: string | Date,
  toleranceMs: number = TIME_TOLERANCE_MS,
): boolean {
  const ta = (a instanceof Date ? a : new Date(a)).getTime();
  const tb = (b instanceof Date ? b : new Date(b)).getTime();
  if (Number.isNaN(ta) || Number.isNaN(tb)) return false;
  return Math.abs(ta - tb) <= toleranceMs;
}

/** Serializes to the exact bytes that will be stored, hashed and sent (UTF-8, no pretty printing). */
export function toBytes(resource: unknown): Buffer {
  const cleaned = stripEmpty(resource);
  if (cleaned === undefined) {
    throw new SerializationError('serialize', 'the resource is empty');
  }
  return Buffer.from(JSON.stringify(cleaned), 'utf8');
}
