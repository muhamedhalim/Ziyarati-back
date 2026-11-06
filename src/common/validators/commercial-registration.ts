import {
  registerDecorator,
  ValidationOptions,
  ValidateIf,
} from 'class-validator';

/**
 * Commercial Registration number (رقم السجل التجاري): exactly 10 ASCII digits.
 * Always a STRING — leading zeros are significant. No trimming, no silent
 * truncation: " 1234567890" and "12345 67890" are rejected, not repaired.
 */
export const CR_NUMBER_REGEX = /^[0-9]{10}$/;

export const CR_NUMBER_MESSAGE =
  'commercialRegistrationNumber must be exactly 10 digits (0-9)';

export function isCommercialRegistrationNumber(value: unknown): boolean {
  return typeof value === 'string' && CR_NUMBER_REGEX.test(value);
}

export function IsCommercialRegistrationNumber(options?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isCommercialRegistrationNumber',
      target: object.constructor,
      propertyName,
      options: { message: CR_NUMBER_MESSAGE, ...options },
      validator: {
        validate: (value: unknown) => isCommercialRegistrationNumber(value),
      },
    });
  };
}

/**
 * For UPDATE DTOs: legacy clinics store values like "CR-1234" or nothing, and
 * must still be able to save other settings. Skip the format check when the
 * field is absent/blank; validate it only when a non-blank value is sent.
 */
export function ValidateIfCrProvided() {
  return ValidateIf(
    (_obj: unknown, value: unknown) =>
      !(value === undefined || value === null || value === ''),
  );
}
