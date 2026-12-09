import { Transform, type TransformFnParams } from 'class-transformer';
import { ValidOptionalPhone } from '../../../common/validators/phone';
import { IsPlatformTimeZone } from '../../../common/validators/platform-time-zone';
import {
  POSTAL_MAX_LENGTH,
  ValidOptionalPostalCode,
} from '../../../common/validators/postal-code';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Keeps the value exactly as the client sent it. The global pipe runs with
 * implicit conversion, which would turn `""` into `0` and `"12"` into `12` for a
 * `number` property; a coordinate must be a real JSON number, so anything else
 * is left as-is for `@IsNumber` to reject.
 */
const rawValue = ({ obj, key }: TransformFnParams): unknown =>
  (obj as Record<string, unknown>)[key];

/** Trims a string; an empty result means "clear" and becomes `null`. */
const blankToNull = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const v = value.trim().replace(/\s+/g, ' ');
  return v === '' ? null : v;
};

/**
 * A saved point is a PAIR: latitude and longitude are both set or both
 * absent/null (the database CHECK says the same). Attached to both properties
 * because class-validator skips a property whose value is null/undefined, so
 * whichever one is present reports the mismatch.
 */
@ValidatorConstraint({ name: 'coordinatePair', async: false })
export class CoordinatePairConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const o = args.object as { latitude?: unknown; longitude?: unknown };
    return (o.latitude == null) === (o.longitude == null);
  }

  defaultMessage(): string {
    return 'latitude and longitude must be provided together';
  }
}

export class CreateBranchDto {
  @ApiProperty({
    description: 'Display name for this branch location.',
    example: 'Riyadh - Olaya Branch',
    maxLength: 100,
  })
  @IsString()
  @MaxLength(100)
  name!: string;

  @ApiPropertyOptional({
    description: 'Full street address of the branch.',
    example: 'King Fahad Rd, Olaya District, Riyadh 12211',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional({
    description:
      'Human-readable city / area of the branch, in any language (e.g. "Riyadh", "الرياض", "Nasr City"). Resolved against the shared `cities` lookup — an existing city is reused, an unknown one is created — and persisted as the branch `city_id`, which the public booking site reads. Cannot be combined with `cityId`.',
    example: 'Riyadh',
    maxLength: 100,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city?: string;

  @ApiPropertyOptional({
    description:
      'City reference UUID (FK to cities lookup table). Prefer `city` unless you already hold the id.',
    example: 'c1d2e3f4-0000-0000-0000-000000000050',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({
    description:
      'Latitude (WGS84, -90..90, up to 7 decimals) of the point picked on the map. Must be sent together with `longitude`. Send `null` (with `longitude: null`) to clear the saved location; omit both to leave it unchanged.',
    example: 24.7136,
    minimum: -90,
    maximum: 90,
    nullable: true,
  })
  @IsOptional()
  @Transform(rawValue)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 7 })
  @Min(-90)
  @Max(90)
  @Validate(CoordinatePairConstraint)
  latitude?: number | null;

  @ApiPropertyOptional({
    description:
      'Longitude (WGS84, -180..180, up to 7 decimals) of the point picked on the map. Must be sent together with `latitude`.',
    example: 46.6753,
    minimum: -180,
    maximum: 180,
    nullable: true,
  })
  @IsOptional()
  @Transform(rawValue)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 7 })
  @Min(-180)
  @Max(180)
  @Validate(CoordinatePairConstraint)
  longitude?: number | null;

  @ApiPropertyOptional({
    description:
      'District / neighbourhood of the branch, in any language. Detected from the map and editable. Send `null` or an empty string to clear.',
    example: 'Olaya',
    maxLength: 150,
    nullable: true,
  })
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(150)
  district?: string | null;

  @ApiPropertyOptional({
    description:
      'Postal / ZIP code, validated against `countryCode` (Saudi Arabia, also the default when no country is set: exactly 5 digits; Arabic-Indic digits are converted). Send `null` or an empty string to clear.',
    example: '12211',
    maxLength: POSTAL_MAX_LENGTH,
    nullable: true,
  })
  @IsOptional()
  @ValidOptionalPostalCode()
  postalCode?: string | null;

  @ApiPropertyOptional({
    description:
      'ISO 3166-1 alpha-2 country code of the branch (stored upper-case). Send `null` to clear.',
    example: 'SA',
    maxLength: 2,
    nullable: true,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const v = value.trim().toUpperCase();
    return v === '' ? null : v;
  })
  @Matches(/^[A-Z]{2}$/, {
    message: 'countryCode must be a 2-letter ISO 3166-1 alpha-2 code',
  })
  countryCode?: string | null;

  @ApiPropertyOptional({
    description: 'Branch landline or main phone number.',
    example: '+966112345678',
    maxLength: 20,
  })
  @IsOptional()
  @ValidOptionalPhone()
  phone?: string;

  @ApiPropertyOptional({
    description:
      'Branch-specific WhatsApp number. When set, this branch runs its own independent WhatsApp AI chatbot instance for appointment bookings. Leave empty to use the clinic-level configuration.',
    example: '+966501234567',
    maxLength: 20,
  })
  /** Branch-level WhatsApp number — each branch runs its own WhatsApp system. */
  @IsOptional()
  @ValidOptionalPhone()
  whatsappPhone?: string;

  @ApiPropertyOptional({
    description:
      'Branch timezone. The platform runs on Saudi time, so the only accepted value is `Asia/Riyadh` (also the default).',
    example: 'Asia/Riyadh',
    enum: ['Asia/Riyadh'],
  })
  @IsOptional()
  @IsString()
  @IsPlatformTimeZone()
  timezone?: string;
}
