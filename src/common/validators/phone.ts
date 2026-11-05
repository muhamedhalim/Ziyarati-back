import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  registerDecorator,
  ValidateIf,
  ValidationOptions,
} from 'class-validator';
import {
  PHONE_INVALID_MESSAGE,
  isValidE164,
  toE164,
} from '../utils/phone.util';

/**
 * Normalise a submitted phone to E.164 before validation, so API callers that
 * send `+966 50 123 4567` or legacy national `0512345678` still land canonical.
 * An un-parseable value is passed through UNCHANGED so `@IsE164Phone()` rejects
 * it (never silently repaired or truncated).
 */
export function NormalizePhone() {
  return Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (trimmed === '') return trimmed;
    return toE164(trimmed) ?? trimmed;
  });
}

export function IsE164Phone(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isE164Phone',
      target: object.constructor,
      propertyName,
      options: { message: PHONE_INVALID_MESSAGE, ...options },
      validator: { validate: (value: unknown) => isValidE164(value) },
    });
  };
}

/** Normalise then validate — the one decorator pair a DTO phone field needs. */
export function ValidPhone(options?: ValidationOptions) {
  return applyDecorators(NormalizePhone(), IsE164Phone(options));
}

/**
 * Optional phone: absent, null or "" (the "clear this field" value the settings
 * forms send) skip validation; anything else must be a valid phone.
 */
export function ValidOptionalPhone(options?: ValidationOptions) {
  return applyDecorators(
    ValidateIf(
      (_o: unknown, v: unknown) => v !== undefined && v !== null && v !== '',
    ),
    ValidPhone(options),
  );
}
