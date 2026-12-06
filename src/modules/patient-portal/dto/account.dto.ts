import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsISO31661Alpha2,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import {
  ValidIdentityDocumentType,
  ValidIdentityNumber,
} from '../../../common/validators/identity-document';
import type { IdentityDocumentType } from '../../../common/validators/identity-document';
import { FAVORITE_TARGET_TYPES } from '../../../entities/Patients/PatientFavorite';
import type { FavoriteTargetType } from '../../../entities/Patients/PatientFavorite';
import { PATIENT_CHANNELS } from '../../../entities/Patients/PatientCommunicationPreferences';
import type { PatientChannel } from '../../../entities/Patients/PatientCommunicationPreferences';
import { IsPastOrTodayDate } from '../../../common/validators/date-range';
import { DEPENDENT_GENDERS, DOB_SHAPE } from './dependents.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

/**
 * A public slug as the marketplace URL carries it (`tenants.slug`, `staff_profiles.public_slug`).
 * Shape only — it is looked up as a bound parameter, never interpolated.
 */
const SLUG = /^[^\s/?#%\\]{1,160}$/u;

/** Spec 022 (T053) — `PUT` / `DELETE /patient/favorites`. */
export class FavoriteTargetDto {
  @IsIn(FAVORITE_TARGET_TYPES)
  type!: FavoriteTargetType;

  @Transform(trim)
  @IsString()
  @Matches(SLUG)
  slug!: string;
}

export class MarketingChoiceDto {
  @Transform(trim)
  @IsString()
  @Matches(SLUG)
  clinicSlug!: string;

  @IsBoolean()
  optedIn!: boolean;
}

/** Spec 022 (T054) — `PUT /patient/preferences` (partial). */
export class UpdatePreferencesDto {
  @IsOptional()
  @IsBoolean()
  appointmentReminders?: boolean;

  @IsOptional()
  @IsBoolean()
  serviceRecalls?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(PATIENT_CHANNELS, { each: true })
  channels?: PatientChannel[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MarketingChoiceDto)
  marketing?: MarketingChoiceDto[];
}

/**
 * Spec 022 (T056) — `PATCH /patient/account`. Every field optional; `null` clears an optional one.
 * The phone is changed only through the two-code phone-change flow, never here.
 */
export class UpdateAccountDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  fullName?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() || null : value,
  )
  @IsEmail()
  @MaxLength(254)
  email?: string | null;

  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DOB_SHAPE, { message: 'dateOfBirth must be a date after 1900' })
  @IsPastOrTodayDate()
  dateOfBirth?: string | null;

  @IsOptional()
  @IsIn(DEPENDENT_GENDERS)
  gender?: string | null;

  @IsOptional()
  @Transform(upper)
  @IsISO31661Alpha2()
  nationalityCode?: string | null;

  @IsOptional()
  @ValidIdentityDocumentType()
  documentType?: IdentityDocumentType;

  @IsOptional()
  @Transform(trim)
  @ValidIdentityNumber('documentType')
  documentNumber?: string | null;

  @IsOptional()
  @IsIn(['ar', 'en'])
  preferredLocale?: 'ar' | 'en' | null;
}
