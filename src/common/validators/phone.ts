import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  registerDecorator,
  ValidateIf,
  ValidationOptions,
} from 'class-validator';
import {
  PHONE_INVALID_MESSAGE,
  WA_ID_INVALID_MESSAGE,
  isValidE164,
  isValidWaId,
  toE164,
  toWaId,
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

/**
 * WhatsApp id (`wa_id`): a valid international number as digits, no "+". Any
 * accepted spelling is normalised to that shape before validation; an
 * un-parseable value is left as typed so it is rejected, never repaired.
 */
export function ValidWaId(options?: ValidationOptions) {
  return applyDecorators(
    Transform(({ value }) => {
      if (typeof value !== 'string') return value;
      const trimmed = value.trim();
      return trimmed === '' ? trimmed : (toWaId(trimmed) ?? trimmed);
    }),
    function (object: object, propertyName: string) {
      registerDecorator({
        name: 'isWaId',
        target: object.constructor,
        propertyName,
        options: { message: `$property ${WA_ID_INVALID_MESSAGE}`, ...options },
        validator: { validate: (value: unknown) => isValidWaId(value) },
      });
    },
  );
}
