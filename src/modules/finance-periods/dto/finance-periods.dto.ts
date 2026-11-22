import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

/** `YYYY-MM`, validated again by the service (the route param is not a DTO). */
export const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export class ReopenPeriodDto {
  @ApiProperty({
    example: 'A refund was recorded against the wrong month',
    description: 'Why the month is reopened (3–500 characters).',
  })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class PeriodParamDto {
  @ApiProperty({ example: '2026-10' })
  @Matches(PERIOD_PATTERN, { message: 'period must be YYYY-MM' })
  period!: string;
}
