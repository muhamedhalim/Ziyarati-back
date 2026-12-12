import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBooleanString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import { ProfessionalTitle } from '../../../entities/Staff/professional-title.enum';

/** Filter + pagination for listing staff (always tenant-scoped). */
export class QueryStaffDto {
  @ApiPropertyOptional({
    description: 'Case-insensitive partial match on the staff name or email.',
    example: 'sara',
    maxLength: 255,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;

  @ApiPropertyOptional({
    description: 'Only medical providers holding this professional grade.',
    enum: ProfessionalTitle,
  })
  @IsOptional()
  @IsEnum(ProfessionalTitle)
  professionalTitle?: ProfessionalTitle;

  @ApiPropertyOptional({
    description:
      'Pass `true` for medical providers only, `false` for everyone else.',
    example: 'true',
  })
  @IsOptional()
  @IsBooleanString()
  isMedicalProvider?: string;

  @ApiPropertyOptional({
    description: 'Filter by booking availability. Pass `true` or `false`.',
    example: 'true',
  })
  @IsOptional()
  @IsBooleanString()
  isAvailable?: string;

  @ApiPropertyOptional({
    description: 'Filter to staff assigned to a specific branch.',
    format: 'uuid',
    example: 'c1d2e3f4-0000-0000-0000-000000000010',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description:
      'Filter to staff whose linked account currently holds this role slug (e.g. `doctor`). Combines with `branchId` as an AND — a staff member must match every filter given.',
    example: 'doctor',
    maxLength: 60,
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  role?: string;

  @ApiPropertyOptional({
    description:
      'With `role`: pass `true` to also match enabled medical providers who do not hold that role — in practice the clinic owner who enabled a medical profile. `role=doctor&orMedicalProvider=true` lists every doctor (with or without a profile) plus owner providers. Still ANDs with `branchId` and the other filters. Ignored without `role`.',
    example: 'true',
  })
  @IsOptional()
  @IsBooleanString()
  orMedicalProvider?: string;

  @ApiPropertyOptional({
    description:
      'Pass `true` to list only staff who may be booked as the provider of a NEW appointment: enabled medical providers (doctors, and an owner who enabled a medical profile), branch managers and nurses. Combines with `role` and `branchId` as an AND. The rule is defined server-side.',
    example: 'true',
  })
  @IsOptional()
  @IsBooleanString()
  bookable?: string;

  @ApiPropertyOptional({
    description:
      'Only bookable providers who can perform ALL of these services (comma-separated ids, max 50). Medical providers must hold a covering classification and, if they have assigned services, these among them; branch managers and nurses are not classified. Implies `bookable=true`.',
    type: String,
    example: 'c1d2e3f4-0000-4000-8000-000000000020',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.split(',').filter(Boolean) : value,
  )
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  serviceIds?: string[];

  @ApiPropertyOptional({
    description:
      'Only bookable providers matching this classification: linked to it, to its main category, or to one of its subcategories. Branch managers and nurses are not classified. Implies `bookable=true`.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({
    description: 'Page number (1-based).',
    example: 1,
    minimum: 1,
    default: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({
    description: 'Results per page. Max 100.',
    example: 20,
    minimum: 1,
    maximum: 100,
    default: 20,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
