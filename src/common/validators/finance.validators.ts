import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsString,
  MaxLength,
  MinLength,
  registerDecorator,
  ValidationOptions,
} from 'class-validator';

import { SUPPORTED_PAYMENT_CURRENCIES } from '../../modules/payments/payments.constants';
import { MONEY_MAX } from './limits';
import { platformToday } from '../../modules/scheduling/timezone.util';

/**
 * Shared DTO validators for every financial write (spec 018, data-model §5).
 *
 * They are used together with the global whitelist + `forbidNonWhitelisted`
 * validation pipe, so a DTO that uses them also refuses unknown fields. They
 * wrap the existing money ceiling (`MONEY_MAX`) rather than redefine it.
 */

const DECIMAL_2 = /^-?\d+(\.\d{1,2})?$/;

export interface FinanceAmountOptions {
  /** Signed amounts (adjustments): any non-zero value. Default: strictly positive. */
  signed?: boolean;
}

/** Positive (or, signed, non-zero) money with at most 2 decimals, ≤ MONEY_MAX. */
export function isFinanceAmount(
  value: unknown,
  options: FinanceAmountOptions = {},
): boolean {
  let n: number;
  if (typeof value === 'string') {
    if (!DECIMAL_2.test(value)) return false;
    n = Number(value);
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false;
    // ≤ 2 decimals, tolerating binary float noise.
    if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) return false;
    n = value;
  } else {
    return false;
  }
  if (n === 0) return false;
  if (!options.signed && n < 0) return false;
  return Math.abs(n) <= MONEY_MAX;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FinanceDateOptions {
  /** Allow dates far in the future (a due date). Default: at most 1 day ahead (clock skew). */
  allowFuture?: boolean;
  /** Injectable clock for tests. */
  now?: Date;
}

/** A real calendar date `YYYY-MM-DD`, not more than 1 day in the future. */
export function isFinanceDate(
  value: unknown,
  options: FinanceDateOptions = {},
): boolean {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d
  ) {
    return false;
  }
  if (options.allowFuture) return true;
  // The Saudi calendar date, compared date-to-date (both as UTC midnights).
  const [ty, tm, td] = platformToday(options.now ?? new Date())
    .split('-')
    .map(Number);
  return date.getTime() <= Date.UTC(ty, tm - 1, td) + DAY_MS;
}

export function IsFinanceAmount(
  options: FinanceAmountOptions = {},
  validationOptions?: ValidationOptions,
) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isFinanceAmount',
      target: object.constructor,
      propertyName,
      options: {
        message: options.signed
          ? `${propertyName} must be a non-zero amount with at most 2 decimals`
          : `${propertyName} must be a positive amount with at most 2 decimals`,
        ...validationOptions,
      },
      validator: {
        validate: (value: unknown) => isFinanceAmount(value, options),
      },
    });
  };
}

export function IsFinanceDate(
  options: FinanceDateOptions = {},
  validationOptions?: ValidationOptions,
) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isFinanceDate',
      target: object.constructor,
      propertyName,
      options: {
        message: options.allowFuture
          ? `${propertyName} must be a valid date (YYYY-MM-DD)`
          : `${propertyName} must be a valid date (YYYY-MM-DD) that is not in the future`,
        ...validationOptions,
      },
      validator: {
        validate: (value: unknown) => isFinanceDate(value, options),
      },
    });
  };
}

/** A currency in `SUPPORTED_PAYMENT_CURRENCIES` (trimmed, upper-cased first). */
export function IsSupportedCurrency() {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? value.trim().toUpperCase() : value,
    ),
    IsIn([...SUPPORTED_PAYMENT_CURRENCIES]),
  );
}

export const REASON_MIN = 3;
export const REASON_MAX = 500;

/** A written reason: trimmed, 3–500 characters. */
export function IsReasonText() {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'string' ? value.trim() : value,
    ),
    IsString(),
    MinLength(REASON_MIN),
    MaxLength(REASON_MAX),
  );
}
