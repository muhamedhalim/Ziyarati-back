import { ValidateBy, type ValidationOptions } from 'class-validator';
import {
  PLATFORM_TIME_ZONE,
  isPlatformTimeZone,
} from '../../modules/scheduling/timezone.util';

/**
 * A clinic or branch zone may only be the platform zone (Asia/Riyadh). Any
 * other value would make one appointment read at different times on different
 * screens, so it is refused at the door rather than stored and "corrected" later.
 */
export function IsPlatformTimeZone(
  options?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isPlatformTimeZone',
      validator: {
        validate: (value: unknown) => isPlatformTimeZone(value),
        defaultMessage: () =>
          `$property must be "${PLATFORM_TIME_ZONE}": all clinics and branches run on Saudi time`,
      },
    },
    options,
  );
}
