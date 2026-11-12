import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * Every super-admin subscription action carries a reason: it is written to the
 * audit trail, where "who changed this clinic's access and why" must still be
 * answerable months later.
 */
export class AdminReasonDto {
  @ApiProperty({
    minLength: 5,
    maxLength: 500,
    description: 'Why the platform is doing this (recorded in the audit log).',
  })
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

/** The longest term an admin may grant in one action (3 years). */
export const ADMIN_MAX_PERIOD_DAYS = 1095;

export class AdminAssignSubscriptionDto extends AdminReasonDto {
  @ApiProperty({ format: 'uuid', description: 'An active plan.' })
  @IsUUID()
  planId!: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: ADMIN_MAX_PERIOD_DAYS,
    description:
      'Length of the granted term in whole days. Omit for one billing cycle of the plan.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(ADMIN_MAX_PERIOD_DAYS)
  periodDays?: number;

  @ApiPropertyOptional({
    default: false,
    description:
      'Renew automatically at the end of the term. Off by default: an assigned (comped) subscription simply ends instead of billing a card the clinic never gave.',
  })
  @IsOptional()
  @IsBoolean()
  autoRenew?: boolean;
}

export class AdminChangePlanDto extends AdminReasonDto {
  @ApiProperty({
    format: 'uuid',
    description: 'An active plan, different from the current one.',
  })
  @IsUUID()
  planId!: string;
}

export class AdminRenewSubscriptionDto extends AdminReasonDto {
  @ApiPropertyOptional({
    minimum: 1,
    maximum: ADMIN_MAX_PERIOD_DAYS,
    description:
      'Whole days to add. Omit for one billing cycle of the current plan.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(ADMIN_MAX_PERIOD_DAYS)
  periodDays?: number;
}

export class AdminCancelSubscriptionDto extends AdminReasonDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'true = stop renewing and let the paid term run out; false = cancel now.',
  })
  @IsOptional()
  @IsBoolean()
  cancelAtPeriodEnd?: boolean;
}

export class AdminExtendTrialDto extends AdminReasonDto {
  @ApiProperty({
    minimum: 1,
    maximum: 365,
    description:
      'Whole days to add to the clinic trial (counted from now when it already ended, or when the clinic never had one).',
  })
  @IsInt()
  @Min(1)
  @Max(365)
  days!: number;
}
