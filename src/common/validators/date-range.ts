import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import {
  PLATFORM_TIME_ZONE,
  platformToday,
  zonedDayBoundsUtc,
} from '../../modules/scheduling/timezone.util';

const TIME_OF_DAY = /^\d{2}:\d{2}(?::\d{2})?$/;

/** Comparable number for an ISO date/datetime string, or `null` when it is not one. */
function instant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Cross-field: this value must not come BEFORE `startField` of the same
 * object (`strict: true` ⇒ must be strictly after). Works for ISO dates /
 * datetimes and for "HH:mm" times of day. It only judges the ORDER when both
 * sides are present and parseable — type/format is each field's own validator,
 * so a missing or malformed other side never produces a second, misleading error.
 */
export function IsNotBefore(
  startField: string,
  options?: ValidationOptions & { strict?: boolean },
) {
  const { strict = false, ...validationOptions } = options ?? {};
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isNotBefore',
      target: object.constructor,
      propertyName,
      constraints: [startField, strict],
      options: {
        message: `${propertyName} must be ${strict ? 'after' : 'on or after'} ${startField}`,
        ...validationOptions,
      },
      validator: {
        validate: (value: unknown, args: ValidationArguments) => {
          const start = (args.object as Record<string, unknown>)[startField];
          if (value == null || start == null) return true;
          if (typeof value === 'string' && typeof start === 'string' && TIME_OF_DAY.test(value) && TIME_OF_DAY.test(start)) {
            return strict ? value > start : value >= start;
          }
          const a = instant(start);
          const b = instant(value);
          if (a === null || b === null) return true;
          return strict ? b > a : b >= a;
        },
      },
    });
  };
}

/**
 * A calendar date (ISO) that is not in the future and not before `minYear`
 * (default 1900): birth dates. Time-zone safe — compares whole UTC days.
 */
export function IsPastOrTodayDate(
  options?: ValidationOptions & { minYear?: number },
) {
  const { minYear = 1900, ...validationOptions } = options ?? {};
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isPastOrTodayDate',
      target: object.constructor,
      propertyName,
      options: {
        message: `${propertyName} must not be in the future or before ${minYear}`,
        ...validationOptions,
      },
      validator: {
        validate: (value: unknown) => {
          const ms = instant(value);
          if (ms === null) return true; // format is IsISO8601's job
          // "Today" is the Saudi calendar day, not the UTC one: between 00:00 and
          // 03:00 Riyadh time a UTC "today" is still yesterday.
          const endOfToday = zonedDayBoundsUtc(
            platformToday(),
            PLATFORM_TIME_ZONE,
          ).dayEnd.getTime();
          return ms < endOfToday && new Date(ms).getUTCFullYear() >= minYear;
        },
      },
    });
  };
}
