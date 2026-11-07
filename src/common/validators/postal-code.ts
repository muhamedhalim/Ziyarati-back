import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  registerDecorator,
  ValidateIf,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import { toAsciiDigits } from './digits';

/**
 * Country-aware postal-code rules (ISO 3166-1 alpha-2 → pattern). libphonenumber
 * carries no postal data, so this table is the single backend source; the
 * frontend mirror is `Ziyarati-font/app/lib/forms/postal-code.ts` and both must
 * list the same countries.
 *
 * Countries absent from the table use {@link POSTAL_FALLBACK_PATTERN}
 * (3–10 letters/digits, optional single space or hyphen between groups) rather
 * than a Saudi rule imposed on everyone.
 */
export const POSTAL_CODE_RULES: Readonly<Record<string, RegExp>> = {
  SA: /^\d{5}$/,
  EG: /^\d{5}$/,
  KW: /^\d{5}$/,
  JO: /^\d{5}$/,
  IQ: /^\d{5}$/,
  TR: /^\d{5}$/,
  DE: /^\d{5}$/,
  FR: /^\d{5}$/,
  IT: /^\d{5}$/,
  ES: /^\d{5}$/,
  PK: /^\d{5}$/,
  BH: /^\d{3,4}$/,
  OM: /^\d{3}$/,
  LB: /^\d{4}(?: ?\d{4})?$/,
  IN: /^\d{6}$/,
  US: /^\d{5}(?:-\d{4})?$/,
  CA: /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/,
  GB: /^[A-Za-z]{1,2}\d[A-Za-z\d]? ?\d[A-Za-z]{2}$/,
  NL: /^\d{4} ?[A-Za-z]{2}$/,
};

export const POSTAL_FALLBACK_PATTERN = /^[A-Za-z0-9]{1,5}(?:[ -]?[A-Za-z0-9]{1,5}){0,2}$/;
export const POSTAL_FALLBACK_MIN = 3;
export const POSTAL_MAX_LENGTH = 10;
/** Country assumed when a branch carries none (platform default market). */
export const DEFAULT_POSTAL_COUNTRY = 'SA';

export const POSTAL_CODE_MESSAGE =
  'postalCode is not valid for the branch country (Saudi Arabia: exactly 5 digits)';

/** Trim + ASCII digits; the form every rule below is written against. */
export function normalizePostalCode(value: string): string {
  return toAsciiDigits(value.trim());
}

export function isValidPostalCode(value: unknown, country?: string | null): boolean {
  if (typeof value !== 'string') return false;
  const v = normalizePostalCode(value);
  if (v.length === 0 || v.length > POSTAL_MAX_LENGTH + 2) return false;
  const rule = POSTAL_CODE_RULES[(country ?? DEFAULT_POSTAL_COUNTRY).toUpperCase()];
  if (rule) return rule.test(v);
  return v.length >= POSTAL_FALLBACK_MIN && v.length <= POSTAL_MAX_LENGTH && POSTAL_FALLBACK_PATTERN.test(v);
}

/** `null` ⇒ treat blank as "clear"; otherwise ASCII-digit-normalised string. */
export function NormalizePostalCode() {
  return Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const v = normalizePostalCode(value);
    return v === '' ? null : v;
  });
}

/**
 * Validates against the object's `countryCode` (or the platform default when
 * it is absent). Partial updates that send a postal code without a country are
 * re-checked in the service against the stored country.
 */
export function IsPostalCodeForCountry(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isPostalCodeForCountry',
      target: object.constructor,
      propertyName,
      options: { message: POSTAL_CODE_MESSAGE, ...options },
      validator: {
        validate: (value: unknown, args: ValidationArguments) => {
          const country = (args.object as { countryCode?: string | null }).countryCode;
          return isValidPostalCode(value, country);
        },
      },
    });
  };
}

/** Optional postal code: absent/null skip; anything else is normalised and checked. */
export function ValidOptionalPostalCode(options?: ValidationOptions) {
  return applyDecorators(
    NormalizePostalCode(),
    ValidateIf((_o: unknown, v: unknown) => v !== undefined && v !== null),
    IsPostalCodeForCountry(options),
  );
}
