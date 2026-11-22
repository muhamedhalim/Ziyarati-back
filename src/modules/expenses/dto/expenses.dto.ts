import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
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

import {
  IsFinanceAmount,
  IsFinanceDate,
  IsReasonText,
  IsSupportedCurrency,
} from '../../../common/validators/finance.validators';

const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PAYMENT_METHODS = ['cash', 'card', 'bank_transfer'] as const;

/** One branch's share of a shared expense: a percentage OR an exact amount (never both). */
export class ExpenseAllocationDto {
  @ApiProperty()
  @IsUUID()
  branchId!: string;

  @ApiPropertyOptional({ example: 50, description: 'Percent (0.01–100). The shares must add up to 100.' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  percent?: number;

  @ApiPropertyOptional({ example: '450.00', description: 'Exact amount. The shares must add up to the expense.' })
  @IsOptional()
  @IsFinanceAmount()
  amount?: string;
}

/** Pay the expense at the moment it is created. */
export class PayNowDto {
  @ApiProperty({ enum: PAYMENT_METHODS })
  @IsIn([...PAYMENT_METHODS])
  method!: (typeof PAYMENT_METHODS)[number];

  @ApiPropertyOptional({
    description:
      'The cash box or bank account the money leaves. Optional for cash: the branch cash box is used.',
  })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;

  @ApiProperty({ example: '2026-11-21' })
  @IsFinanceDate()
  paidOn!: string;
}

export class CreateExpenseDto {
  @ApiProperty()
  @IsUUID()
  categoryId!: string;

  @ApiProperty({ example: '1000.00' })
  @IsFinanceAmount()
  amount!: string;

  @ApiPropertyOptional({ description: 'Defaults to the clinic currency.' })
  @IsOptional()
  @IsSupportedCurrency()
  currency?: string;

  @ApiProperty({ example: '2026-11-21', description: 'The accrual date (clinic-local).' })
  @IsFinanceDate()
  incurredOn!: string;

  @ApiPropertyOptional({ description: 'Informational: the register can filter overdue unpaid expenses.' })
  @IsOptional()
  @IsFinanceDate({ allowFuture: true })
  dueOn?: string;

  @ApiProperty({ maxLength: 200 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  payee!: string;

  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional({ description: 'One branch (100%). Send this OR allocations.' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ type: [ExpenseAllocationDto] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ExpenseAllocationDto)
  allocations?: ExpenseAllocationDto[];

  @ApiPropertyOptional({ description: 'Storage key returned by POST /expenses/receipts.' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  receiptFileKey?: string;

  @ApiPropertyOptional({ type: PayNowDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => PayNowDto)
  payNow?: PayNowDto;
}

export class PayExpenseDto {
  @ApiProperty({ example: '400.00' })
  @IsFinanceAmount()
  amount!: string;

  @ApiProperty({ enum: PAYMENT_METHODS })
  @IsIn([...PAYMENT_METHODS])
  method!: (typeof PAYMENT_METHODS)[number];

  @ApiPropertyOptional({ description: 'Optional for cash when the expense belongs to one branch.' })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;

  @ApiProperty({ example: '2026-11-21' })
  @IsFinanceDate()
  paidOn!: string;
}

export class RefundExpensePaymentDto {
  @ApiProperty({ example: '400.00' })
  @IsFinanceAmount()
  amount!: string;

  @ApiProperty({ description: 'The account the payee refund is received into.' })
  @IsUUID()
  treasuryAccountId!: string;

  @ApiProperty({ example: '2026-11-21' })
  @IsFinanceDate()
  paidOn!: string;

  @ApiProperty({ maxLength: 500 })
  @IsReasonText()
  reason!: string;
}

export class VoidExpenseDto {
  @ApiProperty({ maxLength: 500 })
  @IsReasonText()
  reason!: string;
}

export class ReverseExpenseDto {
  @ApiPropertyOptional({
    example: '250.00',
    description: 'Defaults to everything not yet reversed.',
  })
  @IsOptional()
  @IsFinanceAmount()
  amount?: string;

  @ApiProperty({ maxLength: 500 })
  @IsReasonText()
  reason!: string;
}

export class QueryExpensesDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(DATE_ONLY)
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(DATE_ONLY)
  to?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ enum: ['UNPAID', 'PARTIALLY_PAID', 'PAID'] })
  @IsOptional()
  @IsIn(['UNPAID', 'PARTIALLY_PAID', 'PAID'])
  paymentStatus?: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';

  @ApiPropertyOptional({ enum: ['POSTED', 'VOID', 'REVERSED'] })
  @IsOptional()
  @IsIn(['POSTED', 'VOID', 'REVERSED'])
  status?: 'POSTED' | 'VOID' | 'REVERSED';

  @ApiPropertyOptional({ enum: ['MANUAL', 'RECURRING', 'SYSTEM'] })
  @IsOptional()
  @IsIn(['MANUAL', 'RECURRING', 'SYSTEM'])
  source?: 'MANUAL' | 'RECURRING' | 'SYSTEM';

  @ApiPropertyOptional({ description: 'true = unpaid expenses whose due date has passed.' })
  @IsOptional()
  @IsIn(['true', 'false'])
  overdue?: 'true' | 'false';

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

export class CreateExpenseCategoryDto {
  @ApiProperty({ maxLength: 120 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;
}

export class UpdateExpenseCategoryDto extends CreateExpenseCategoryDto {}

const FREQUENCIES = ['MONTHLY', 'QUARTERLY', 'YEARLY'] as const;

export class CreateRecurringRuleDto {
  @ApiProperty()
  @IsUUID()
  categoryId!: string;

  @ApiProperty({ example: '1000.00' })
  @IsFinanceAmount()
  amount!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsSupportedCurrency()
  currency?: string;

  @ApiProperty({ maxLength: 200 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  payee!: string;

  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ type: [ExpenseAllocationDto] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ExpenseAllocationDto)
  allocations?: ExpenseAllocationDto[];

  @ApiProperty({ enum: FREQUENCIES })
  @IsIn([...FREQUENCIES])
  frequency!: (typeof FREQUENCIES)[number];

  @ApiProperty({ minimum: 1, maximum: 28 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(28)
  dayOfPeriod!: number;

  @ApiProperty({ example: '2026-12-01' })
  @IsFinanceDate({ allowFuture: true })
  startOn!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsFinanceDate({ allowFuture: true })
  endOn?: string;
}
