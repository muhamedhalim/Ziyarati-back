import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsUUID,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import { ProfessionalTitle } from '../../../entities/Staff/professional-title.enum';
import { BULK_IDS_MAX } from '../../../common/validators/limits';

const CLASSIFICATIONS_DESCRIPTION =
  'Classification (service category) ids, main or sub, selected for this clinic. A main classification covers all of its subs. Replaces the current set.';

/** Medical provider fields shared by the create and update staff requests. */
export class MedicalProfileFieldsDto {
  @ApiPropertyOptional({
    description:
      'Whether this person gives medical care. Always true for the `doctor` role; optional for the owner; not allowed for any other role.',
  })
  @IsOptional()
  @IsBoolean()
  isMedicalProvider?: boolean;

  @ApiPropertyOptional({
    description: 'Professional grade. Required for a medical provider.',
    enum: ProfessionalTitle,
  })
  @IsOptional()
  @IsEnum(ProfessionalTitle)
  professionalTitle?: ProfessionalTitle;

  @ApiPropertyOptional({
    description: CLASSIFICATIONS_DESCRIPTION,
    type: [String],
    format: 'uuid',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  classificationIds?: string[];
}

export class AssignClassificationsDto {
  @ApiProperty({
    description: `${CLASSIFICATIONS_DESCRIPTION} At least one.`,
    type: [String],
    format: 'uuid',
  })
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  classificationIds!: string[];
}

/** The owner's own "I provide care myself" profile. */
export class UpsertOwnMedicalProfileDto {
  @ApiProperty({
    description:
      'Turns the owner medical profile on or off. Off hides the owner from every provider list; nothing is deleted.',
  })
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional({ enum: ProfessionalTitle })
  @IsOptional()
  @IsEnum(ProfessionalTitle)
  professionalTitle?: ProfessionalTitle;

  @ApiPropertyOptional({
    description: CLASSIFICATIONS_DESCRIPTION,
    type: [String],
    format: 'uuid',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  classificationIds?: string[];

  @ApiPropertyOptional({
    description:
      'Whether the owner can be booked. Defaults to true when the profile is first enabled.',
  })
  @IsOptional()
  @IsBoolean()
  isAvailableForBooking?: boolean;
}
