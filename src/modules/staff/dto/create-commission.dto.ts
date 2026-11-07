import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidationArguments,
  registerDecorator,
} from 'class-validator';
import { MONEY_MAX, PERCENT_MAX } from '../../../common/validators/limits';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CommissionType } from '../../../entities/Staff/StaffCommission';

/**
 * Defines a commission RULE for a staff member. If `serviceId` is supplied the
 * rule is service-specific; otherwise it is the staff member's default rule.
 * Earned commission is computed from these rules over completed appointments
 * (see the commission summary endpoint) — no per-appointment ledger is stored.
 */
/** A PERCENT commission is a percentage: 0–100. FIXED is bounded by MONEY_MAX alone. */
function PercentCommissionWithinHundred() {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'percentCommissionWithinHundred',
      target: object.constructor,
      propertyName,
      options: { message: 'commissionValue must not exceed 100 for a PERCENT commission' },
      validator: {
        validate: (value: unknown, args: ValidationArguments) =>
          (args.object as { commissionType?: unknown }).commissionType !== CommissionType.PERCENT ||
          (typeof value === 'number' && value <= PERCENT_MAX),
      },
    });
  };
}

export class CreateCommissionDto {
  @ApiProperty({
    description: 'How the commission is expressed: `PERCENT` (of the service price) or `FIXED` (absolute amount).',
    enum: CommissionType,
    example: CommissionType.PERCENT,
  })
  @IsEnum(CommissionType)
  commissionType!: CommissionType;

  @ApiProperty({
    description:
      'The commission value. For `PERCENT` this is a percentage (e.g. 15 = 15%); for `FIXED` it is an absolute amount.',
    example: 15,
    minimum: 0,
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  @PercentCommissionWithinHundred()
  commissionValue!: number;

  @ApiPropertyOptional({
    description: 'Optional service this rule applies to. Omit for the staff member\'s default rule across all services.',
    format: 'uuid',
    example: 'c1d2e3f4-0000-0000-0000-000000000040',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;
}
