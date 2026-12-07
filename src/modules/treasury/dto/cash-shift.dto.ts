import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** A non-negative decimal string with at most 2 places (0 allowed: an empty drawer). Never a float. */
const COUNT = /^\d{1,10}(\.\d{1,2})?$/;
const COUNT_MESSAGE =
  'must be a non-negative decimal with at most 2 decimal places';
const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export class OpenCashShiftDto {
  @ApiProperty({
    description: 'A branch cash box (treasury account of kind CASH_BOX).',
  })
  @IsUUID()
  accountId!: string;

  @ApiProperty({
    example: '500.00',
    description:
      'The cash actually counted in the drawer at the start of the shift. Fixed once the shift is open.',
  })
  @Matches(COUNT, { message: `openingAmount ${COUNT_MESSAGE}` })
  openingAmount!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class CloseCashShiftDto {
  @ApiProperty({
    example: '1380.00',
    description:
      'The cash actually counted in the drawer at the end of the shift. The expected amount and the difference are computed by the server.',
  })
  @Matches(COUNT, { message: `countedAmount ${COUNT_MESSAGE}` })
  countedAmount!: string;

  @ApiPropertyOptional({
    maxLength: 500,
    description:
      'Required (3+ characters) when the count differs from the expected amount.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class QueryCashShiftsDto {
  @ApiPropertyOptional({ enum: ['OPEN', 'CLOSED'] })
  @IsOptional()
  @IsIn(['OPEN', 'CLOSED'])
  status?: 'OPEN' | 'CLOSED';

  @ApiPropertyOptional({ description: 'Only this branch (must be in scope).' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ description: 'Only this cash box.' })
  @IsOptional()
  @IsUUID()
  accountId?: string;

  @ApiPropertyOptional({
    description:
      'Only shifts opened by this staff member (ignored for callers who may only see their own shifts).',
  })
  @IsOptional()
  @IsUUID()
  openedByUserId?: string;

  @ApiPropertyOptional({ description: 'Opened on or after this date (UTC).' })
  @IsOptional()
  @Matches(DATE_ONLY)
  from?: string;

  @ApiPropertyOptional({ description: 'Opened on or before this date (UTC).' })
  @IsOptional()
  @Matches(DATE_ONLY)
  to?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
