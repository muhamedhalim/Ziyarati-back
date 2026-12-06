import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsISO31661Alpha2,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

import { IsPastOrTodayDate } from '../../../common/validators/date-range';
import {
  ValidIdentityDocumentType,
  ValidIdentityNumber,
  type IdentityDocumentType,
} from '../../../common/validators/identity-document';
import {
  DEPENDENT_RELATIONSHIPS,
  type DependentRelationship,
} from '../../../entities/Patients/PatientDependent';

export const DEPENDENT_GENDERS = ['male', 'female'] as const;
export type DependentGender = (typeof DEPENDENT_GENDERS)[number];

/** A date of birth this century or the last, never in the future. */
export const DOB_SHAPE = /^(19|20)\d{2}-\d{2}-\d{2}$/;

const Trim = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );
const Upper = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  );

/**
 * `POST /patient/dependents` (contracts/patient-portal-api.md §Dependents). The identity document
 * is optional (a newborn may not have one yet) but its type and number travel together; the number
 * is checked against its type with the shared identity-document rules. Saudi nationality ⇔ National
 * ID is checked by the service, which sees both fields.
 */
export class CreateDependentDto {
  @ApiProperty({ maxLength: 200 })
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  fullName!: string;

  @ApiProperty({ example: '2016-04-12' })
  @IsISO8601({ strict: true })
  @Matches(DOB_SHAPE, { message: 'dateOfBirth must be a date after 1900' })
  @IsPastOrTodayDate()
  dateOfBirth!: string;

  @ApiProperty({ enum: DEPENDENT_GENDERS })
  @IsIn(DEPENDENT_GENDERS)
  gender!: DependentGender;

  @ApiProperty({ enum: DEPENDENT_RELATIONSHIPS })
  @IsIn(DEPENDENT_RELATIONSHIPS)
  relationship!: DependentRelationship;

  @ApiProperty({ example: 'SA', description: 'ISO 3166-1 alpha-2' })
  @Upper()
  @IsISO31661Alpha2()
  nationalityCode!: string;

  @ApiPropertyOptional({ enum: ['NATIONAL_ID', 'IQAMA', 'PASSPORT'] })
  @IsOptional()
  @ValidIdentityDocumentType()
  documentType?: IdentityDocumentType | null;

  @ApiPropertyOptional({
    description: 'Never returned; responses carry a masked copy.',
  })
  @IsOptional()
  @ValidIdentityNumber('documentType')
  documentNumber?: string | null;
}

/**
 * `PATCH /patient/dependents/:id` — any subset. `documentNumber: null` removes the document (and its
 * type); a new number is re-validated against the type sent with it or the stored one.
 */
export class UpdateDependentDto {
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  fullName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DOB_SHAPE, { message: 'dateOfBirth must be a date after 1900' })
  @IsPastOrTodayDate()
  dateOfBirth?: string;

  @ApiPropertyOptional({ enum: DEPENDENT_GENDERS })
  @IsOptional()
  @IsIn(DEPENDENT_GENDERS)
  gender?: DependentGender;

  @ApiPropertyOptional({ enum: DEPENDENT_RELATIONSHIPS })
  @IsOptional()
  @IsIn(DEPENDENT_RELATIONSHIPS)
  relationship?: DependentRelationship;

  @ApiPropertyOptional({ example: 'SA' })
  @IsOptional()
  @Upper()
  @IsISO31661Alpha2()
  nationalityCode?: string;

  @ApiPropertyOptional({
    enum: ['NATIONAL_ID', 'IQAMA', 'PASSPORT'],
    nullable: true,
  })
  @ValidIdentityDocumentType()
  documentType?: IdentityDocumentType | null;

  @ApiPropertyOptional({ nullable: true })
  @ValidIdentityNumber('documentType')
  documentNumber?: string | null;
}
