import { Type } from 'class-transformer';
import { IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { PERCENT_MAX } from '../../../common/validators/limits';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import {
  SALES_AMOUNT_MAX,
  SALES_REASON_MAX,
} from '../platform-sales.constants';

/**
 * Body of `PUT /platform/sales/employees/:id/targets/:period/new_clinics`.
 *
 * A target is a number of clinics for the month, with the employee's commission
 * rates. The employee, month and metric come from the route; what the employee
 * is actually owed is always computed on the server, never sent by the client.
 *
 * Cross-field rules (whole number >= 1, base > 0, base + bonus <= 100, the
 * metric must be `new_clinics`) are enforced in `normalizeSalesTargetRule`,
 * where they are unit-tested. The old minimum-threshold / fixed-amount /
 * revenue-percent fields no longer exist: sending one is a 400.
 */
export class SetSalesTargetDto {
  @ApiProperty({ example: 10, description: 'Clinics to secure in the month (whole number, at least 1).' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(SALES_AMOUNT_MAX)
  targetValue!: number;

  @ApiProperty({
    example: 5,
    description: 'Base commission: % of the collected subscription revenue of the month, paid once the target is reached.',
  })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  @Max(PERCENT_MAX)
  commissionBasePct!: number;

  @ApiProperty({
    example: 2,
    description: 'Overachievement bonus: extra % added to the base once the target is exceeded (0 for none).',
  })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  @Max(PERCENT_MAX)
  commissionBonusPct!: number;

  @ApiPropertyOptional({
    example: 'SAR',
    description: 'Revenue currency the commission is calculated on. Defaults to the platform billing currency.',
  })
  @IsOptional()
  @Matches(/^[A-Za-z]{3}$/)
  commissionCurrency?: string;

  @ApiPropertyOptional({
    description:
      'The `version` the caller last saw. A mismatch is a 409 instead of a silent overwrite.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiPropertyOptional({
    maxLength: SALES_REASON_MAX,
    description: 'Required when the month has already closed.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(SALES_REASON_MAX)
  reason?: string;
}
