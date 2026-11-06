import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

import { StaffTargetPeriod } from '../../../entities/Staff/StaffTarget';

export const DATE_REGEX = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DATE_MSG = 'date must be in YYYY-MM-DD format';
/** numeric(14,2): 12 integer digits. */
export const MAX_REVENUE_TARGET = 999_999_999_999.99;
export const MAX_APPOINTMENT_TARGET = 100_000;

/** `GET /staff-targets` and `GET /staff-targets/me`. */
export class StaffTargetsQueryDto {
  @ApiProperty({ enum: StaffTargetPeriod })
  @IsEnum(StaffTargetPeriod)
  periodType!: StaffTargetPeriod;

  @ApiPropertyOptional({
    example: '2026-11-07',
    description:
      'Any local date inside the wanted period; defaults to today in the clinic timezone.',
  })
  @IsOptional()
  @Matches(DATE_REGEX, { message: DATE_MSG })
  date?: string;

  @ApiPropertyOptional({ description: 'Restrict to one staff member.' })
  @IsOptional()
  @IsUUID()
  staffId?: string;
}

/** `PUT /staff-targets` — create or change the goals of one staff + period. */
export class UpsertStaffTargetDto {
  @ApiProperty()
  @IsUUID()
  staffId!: string;

  @ApiProperty({ enum: StaffTargetPeriod })
  @IsEnum(StaffTargetPeriod)
  periodType!: StaffTargetPeriod;

  @ApiPropertyOptional({
    example: '2026-11-07',
    description:
      'Any local date inside the period being set; defaults to today.',
  })
  @IsOptional()
  @Matches(DATE_REGEX, { message: DATE_MSG })
  date?: string;

  @ApiPropertyOptional({
    description: 'Completed-appointment goal. Omit = keep, null = clear.',
    minimum: 0,
    maximum: MAX_APPOINTMENT_TARGET,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_APPOINTMENT_TARGET)
  appointmentTarget?: number | null;

  @ApiPropertyOptional({
    description:
      'Net collected revenue goal in the clinic currency, at most 2 decimals. Omit = keep, null = clear.',
    minimum: 0,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_REVENUE_TARGET)
  revenueTarget?: number | null;
}
