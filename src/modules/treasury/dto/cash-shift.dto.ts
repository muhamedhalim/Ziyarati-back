import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** A non-negative decimal string with at most 2 places (0 allowed: an empty drawer). Never a float. */
const COUNT = /^\d{1,10}(\.\d{1,2})?$/;
const COUNT_MESSAGE =
  'must be a non-negative decimal with at most 2 decimal places';
/** A positive decimal string with at most 2 places. */
const POSITIVE = /^(?!0+(\.0{1,2})?$)\d{1,10}(\.\d{1,2})?$/;
/** One shift variance is explained by at most this many reasons. */
const MAX_REASONS = 20;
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

/** How much of the variance one reason explains. */
export class CashShiftVarianceReasonDto {
  @ApiProperty({
    example: '20.00',
    description:
      'The part of the variance this reason explains, always positive (a shortage and a surplus alike).',
  })
  @Matches(POSITIVE, {
    message: 'amount must be a positive decimal with at most 2 decimal places',
  })
  amount!: string;

  @ApiProperty({ minLength: 3, maxLength: 500 })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class RecordCashShiftVarianceDto {
  @ApiProperty({
    type: [CashShiftVarianceReasonDto],
    description: 'The reasons, adding up exactly to the variance of the shift.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_REASONS)
  @ValidateNested({ each: true })
  @Type(() => CashShiftVarianceReasonDto)
  reasons!: CashShiftVarianceReasonDto[];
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
      'A free note. Without `reasons` it is required (3+ characters) when the count differs from the expected amount, and explains the whole variance.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiPropertyOptional({
    type: [CashShiftVarianceReasonDto],
    description:
      'The reasons of a shortage or surplus, adding up exactly to the variance the server computes.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_REASONS)
  @ValidateNested({ each: true })
  @Type(() => CashShiftVarianceReasonDto)
  reasons?: CashShiftVarianceReasonDto[];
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
