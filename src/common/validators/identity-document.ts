import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  IsIn,
  ValidateIf,
  ValidationArguments,
  ValidationOptions,
  registerDecorator,
} from 'class-validator';
import { toAsciiDigits } from './digits';

/**
 * Identity document of an employee. The number is only meaningful together
 * with its type, so format is always judged per type:
 *  - NATIONAL_ID  Saudi national ID: 10 digits, first digit 1.
 *  - IQAMA        Saudi resident ID: 10 digits, first digit 2.
 *  - PASSPORT     foreign passport: 5–20 letters/digits (ICAO 9303 allows up to
 *                 9 but national schemes differ; no numeric-only shape is forced).
 * This checks FORMAT only — never that the number belongs to a real person.
 * Numbers are strings (leading zeros are significant for passports).
 */
export const IDENTITY_DOCUMENT_TYPES = ['NATIONAL_ID', 'IQAMA', 'PASSPORT'] as const;
export type IdentityDocumentType = (typeof IDENTITY_DOCUMENT_TYPES)[number];

export const IDENTITY_NUMBER_PATTERNS: Readonly<Record<IdentityDocumentType, RegExp>> = {
  NATIONAL_ID: /^1\d{9}$/,
  IQAMA: /^2\d{9}$/,
  PASSPORT: /^[A-Z0-9]{5,20}$/,
};

export const IDENTITY_NUMBER_MESSAGES: Readonly<Record<IdentityDocumentType, string>> = {
  NATIONAL_ID: 'nationalId must be a Saudi national ID: exactly 10 digits starting with 1',
  IQAMA: 'nationalId must be an iqama number: exactly 10 digits starting with 2',
  PASSPORT: 'nationalId must be a passport number: 5–20 letters or digits, no spaces or symbols',
};

/** Trim, Arabic-Indic → ASCII digits, upper-case. Non-strings are returned untouched. */
export function normalizeIdentityNumber<T>(raw: T): T | string {
  return typeof raw === 'string' ? toAsciiDigits(raw.trim()).toUpperCase() : raw;
}

/** `null` when valid, otherwise the message for that document type. */
export function identityNumberError(type: IdentityDocumentType, number: string): string | null {
  return IDENTITY_NUMBER_PATTERNS[type].test(number) ? null : IDENTITY_NUMBER_MESSAGES[type];
}

/**
 * Type for a number sent without one: 10 digits starting 1 / 2 are unambiguous
 * Saudi documents; anything else is NOT guessed (null ⇒ caller must ask for a type).
 */
export function inferIdentityDocumentType(number: string): IdentityDocumentType | null {
  if (IDENTITY_NUMBER_PATTERNS.NATIONAL_ID.test(number)) return 'NATIONAL_ID';
  if (IDENTITY_NUMBER_PATTERNS.IQAMA.test(number)) return 'IQAMA';
  return null;
}

/** Raw request value, so the pipe's implicit string conversion cannot turn a JSON number into a document number. */
export function NormalizeIdentityNumber() {
  return Transform(({ obj, key }: { obj: unknown; key: string }) =>
    normalizeIdentityNumber((obj as Record<string, unknown>)[key]),
  );
}

/**
 * Validates the number against the type sent in the SAME request
 * (`typeField`); with no type in the request it must be valid as at least one
 * type — the service then pairs it with the stored/inferred type. Blank or null
 * means "clear" and is skipped.
 */
export function IsIdentityNumber(typeField: string, options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isIdentityNumber',
      target: object.constructor,
      propertyName,
      options,
      validator: {
        validate: (value: unknown, args: ValidationArguments) => {
          if (typeof value !== 'string') return false;
          const type = (args.object as Record<string, unknown>)[typeField];
          if (typeof type === 'string' && (IDENTITY_DOCUMENT_TYPES as readonly string[]).includes(type)) {
            return identityNumberError(type as IdentityDocumentType, value) === null;
          }
          return IDENTITY_DOCUMENT_TYPES.some((t) => identityNumberError(t, value) === null);
        },
        defaultMessage: (args?: ValidationArguments) => {
          const type = args && (args.object as Record<string, unknown>)[typeField];
          return typeof type === 'string' && type in IDENTITY_NUMBER_MESSAGES
            ? IDENTITY_NUMBER_MESSAGES[type as IdentityDocumentType]
            : 'nationalId must be a valid national ID, iqama (10 digits) or passport number (5–20 letters/digits)';
        },
      },
    });
  };
}

export function ValidIdentityNumber(typeField = 'nationalIdType', options?: ValidationOptions) {
  return applyDecorators(
    NormalizeIdentityNumber(),
    ValidateIf((_o: unknown, v: unknown) => v !== undefined && v !== null && v !== ''),
    IsIdentityNumber(typeField, options),
  );
}

/** Optional/clearable document type; `null` clears together with the number. */
export function ValidIdentityDocumentType() {
  return applyDecorators(
    ValidateIf((_o: unknown, v: unknown) => v !== undefined && v !== null),
    IsIn(IDENTITY_DOCUMENT_TYPES as unknown as string[]),
  );
}

export interface IdentityDocumentState {
  number: string | null;
  type: IdentityDocumentType | null;
}

export interface IdentityDocumentInput {
  /** undefined = not sent (keep); null/"" = clear. */
  number?: string | null;
  /** undefined = not sent (keep); null = clear. */
  type?: IdentityDocumentType | null;
}

/**
 * The (number, type) pair to persist after a create/update, or `{ error }`.
 * Enforces the pair TOGETHER regardless of which half the request carried, so
 * a partial update cannot bypass the per-type rule:
 *  - nothing sent → unchanged, and a stored legacy value is never re-judged;
 *  - the same number re-sent with no type change → unchanged (legacy preserved);
 *  - number sent without a type → stored type, else inferred (Saudi 10-digit), else refused;
 *  - only a type sent → the STORED number must satisfy the new type;
 *  - clearing the number clears the type; a type with no number is refused.
 */
export function resolveIdentityDocument(
  current: IdentityDocumentState,
  input: IdentityDocumentInput,
): { value: IdentityDocumentState } | { error: string } {
  const numberSent = input.number !== undefined;
  const typeSent = input.type !== undefined;
  if (!numberSent && !typeSent) return { value: current };

  const sentNumber = numberSent ? (normalizeIdentityNumber(input.number) as string | null) : undefined;
  const nextNumber = numberSent ? (sentNumber === '' ? null : (sentNumber ?? null)) : current.number;

  if (nextNumber === null) {
    if (typeSent && input.type !== null) return { error: 'nationalIdType requires nationalId' };
    return { value: { number: null, type: null } };
  }
  if (numberSent && !typeSent && nextNumber === current.number) return { value: current };

  let nextType: IdentityDocumentType | null;
  if (typeSent) nextType = input.type ?? null;
  else nextType = current.type ?? inferIdentityDocumentType(nextNumber);
  if (nextType === null) {
    return {
      error: typeSent
        ? 'nationalIdType cannot be cleared while nationalId is set'
        : 'nationalIdType is required for this nationalId (only a 10-digit Saudi ID or iqama can be inferred)',
    };
  }
  const bad = identityNumberError(nextType, nextNumber);
  return bad ? { error: bad } : { value: { number: nextNumber, type: nextType } };
}
