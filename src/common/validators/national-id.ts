import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsString, Matches, ValidateIf, ValidationOptions } from 'class-validator';
import { toAsciiDigits } from './digits';

/**
 * Saudi national ID / iqama number: exactly 10 ASCII digits, always a STRING
 * (leading zeros are significant). This checks FORMAT only — whether the number
 * belongs to a real person is out of scope (no checksum is applied).
 */
export const NATIONAL_ID_LENGTH = 10;
export const NATIONAL_ID_PATTERN = /^\d{10}$/;
export const NATIONAL_ID_MESSAGE = 'national_id must be exactly 10 digits';

/**
 * Trim, map Arabic-Indic digits to ASCII. Reads the RAW request value: the
 * global pipe's implicit conversion would otherwise turn the JSON number
 * 1234567890 into the string "1234567890" (and silently drop leading zeros
 * the client already lost). A non-string is passed through to be rejected.
 */
export function NormalizeNationalId() {
  return Transform(({ obj, key }: { obj: unknown; key: string }) => {
    const raw = (obj as Record<string, unknown>)[key];
    return typeof raw === 'string' ? toAsciiDigits(raw.trim()) : raw;
  });
}

/** Required-when-present national ID (use with @IsOptional()). */
export function ValidNationalId(options?: ValidationOptions) {
  return applyDecorators(
    NormalizeNationalId(),
    IsString(),
    Matches(NATIONAL_ID_PATTERN, { message: NATIONAL_ID_MESSAGE, ...options }),
  );
}

/**
 * For UPDATE DTOs where `null`/"" means "clear": skip validation for those,
 * validate any other value.
 */
export function ValidClearableNationalId(options?: ValidationOptions) {
  return applyDecorators(
    ValidateIf((_o: unknown, v: unknown) => v !== undefined && v !== null && v !== ''),
    ValidNationalId(options),
  );
}
