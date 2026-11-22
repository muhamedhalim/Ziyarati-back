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
  MinLength,
} from 'class-validator';

import { IsFinanceDate } from '../../../common/validators/finance.validators';

/** A positive decimal string with at most 2 places — never a float, so nothing is rounded on the way in. */
const POSITIVE_AMOUNT = /^(?!0+(\.0+)?$)\d{1,10}(\.\d{1,2})?$/;
/** Signed variant for adjustments (never zero). */
const SIGNED_AMOUNT = /^-?(?!0+(\.0+)?$)\d{1,10}(\.\d{1,2})?$/;
const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const CURRENCY = /^[A-Za-z]{3}$/;

const AMOUNT_MESSAGE =
  'amount must be a non-zero decimal with at most 2 decimal places';

export class CreateTreasuryAccountDto {
  @ApiProperty({ maxLength: 120 })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  bankName?: string;

  @ApiPropertyOptional({
    description:
      'Last four characters only. A full account number or IBAN is never accepted.',
  })
  @IsOptional()
  @Matches(/^[0-9A-Za-z]{4}$/, {
    message: 'accountLast4 must be exactly 4 characters',
  })
  accountLast4?: string;

  @ApiPropertyOptional({ description: 'Defaults to the clinic currency.' })
  @IsOptional()
  @Matches(CURRENCY)
  currency?: string;

  @ApiPropertyOptional({
    description: 'Optional branch the account belongs to.',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}

export class UpdateTreasuryAccountDto {
  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  bankName?: string;
}

export class QueryTreasuryAccountsDto {
  @ApiPropertyOptional({
    description: 'Balances as of this clinic-local date (default today).',
  })
  @IsOptional()
  @Matches(DATE_ONLY)
  asOf?: string;
}

export class QueryTreasuryMovementsDto {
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
  @IsString()
  @MaxLength(32)
  category?: string;

  @ApiPropertyOptional({
    description: 'true = matched only, false = unmatched only.',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  matched?: 'true' | 'false';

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

export class TransferDto {
  @ApiProperty()
  @IsUUID()
  fromAccountId!: string;

  @ApiProperty()
  @IsUUID()
  toAccountId!: string;

  @ApiProperty({ example: '1000.00' })
  @Matches(POSITIVE_AMOUNT, { message: AMOUNT_MESSAGE })
  amount!: string;

  @ApiProperty({
    example: '2026-11-21',
    description: 'Clinic-local date of the transfer.',
  })
  @IsFinanceDate() // a transfer is dated today or earlier (a day of clock skew allowed), never the future
  occurredOn!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class OpeningBalanceDto {
  @ApiProperty()
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: '2500.00' })
  @Matches(POSITIVE_AMOUNT, { message: AMOUNT_MESSAGE })
  amount!: string;
}

export class QueryClearingOpeningsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(CURRENCY)
  currency?: string;
}

export class RecalculateClearingOpeningDto {
  @ApiProperty({
    description:
      'The currency to recalculate. The amount is never accepted from the client.',
  })
  @Matches(CURRENCY)
  currency!: string;
}

export class ProposeAdjustmentDto {
  @ApiProperty()
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: '-20.00', description: 'Signed; never zero.' })
  @Matches(SIGNED_AMOUNT, { message: AMOUNT_MESSAGE })
  amount!: string;

  @ApiProperty({ maxLength: 500 })
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class DecideAdjustmentDto {
  @ApiPropertyOptional({
    maxLength: 500,
    description: 'Required when rejecting.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class QueryAdjustmentsDto {
  @ApiPropertyOptional({ enum: ['PROPOSED', 'APPROVED', 'REJECTED'] })
  @IsOptional()
  @IsIn(['PROPOSED', 'APPROVED', 'REJECTED'])
  status?: 'PROPOSED' | 'APPROVED' | 'REJECTED';

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  accountId?: string;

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

export class MatchMovementDto {
  @ApiProperty({
    maxLength: 120,
    description: 'Bank statement line, or `settlement:{id}`.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  statementRef!: string;
}

export class QueryReconciliationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  accountId?: string;
}

export class UpdateFinanceSettingsDto {
  @ApiPropertyOptional({
    example: '300.00',
    description:
      'Per-expense maximum for limited creators; 0 = they cannot create.',
  })
  @IsOptional()
  @Matches(/^\d{1,10}(\.\d{1,2})?$/, {
    message:
      'receptionistExpenseLimit must be a non-negative decimal with at most 2 places',
  })
  receptionistExpenseLimit?: string;

  @ApiPropertyOptional({
    description: 'A BANK account of this clinic; null clears it.',
  })
  @IsOptional()
  @IsUUID()
  defaultBankAccountId?: string | null;
}

/** A non-negative decimal with at most 2 places — a counted amount may be 0. */
const COUNTED_AMOUNT = /^\d{1,10}(\.\d{1,2})?$/;

export class QueryCashClosingsDto {
  @ApiPropertyOptional({ description: 'Only this branch (must be in scope).' })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({ description: 'First business date (default 30 days back).' })
  @IsOptional()
  @Matches(DATE_ONLY)
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(DATE_ONLY)
  to?: string;

  @ApiPropertyOptional({ enum: ['OPEN', 'SUBMITTED', 'APPROVED', 'REJECTED'] })
  @IsOptional()
  @IsIn(['OPEN', 'SUBMITTED', 'APPROVED', 'REJECTED'])
  status?: 'OPEN' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';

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

export class CashClosePreviewDto {
  @ApiProperty({ description: 'A branch cash box.' })
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: '2026-11-21', description: 'Branch-local business date.' })
  @Matches(DATE_ONLY)
  businessDate!: string;
}

export class SubmitCashCloseDto {
  @ApiProperty({ description: 'A branch cash box.' })
  @IsUUID()
  accountId!: string;

  @ApiProperty({ example: '2026-11-21', description: 'Branch-local business date.' })
  @IsFinanceDate() // a cash day that has not happened cannot be closed
  businessDate!: string;

  @ApiProperty({ example: '1380.00', description: 'The cash counted in the box (a total, may be 0).' })
  @Matches(COUNTED_AMOUNT, {
    message: 'countedAmount must be a non-negative decimal with at most 2 decimal places',
  })
  countedAmount!: string;

  @ApiPropertyOptional({
    maxLength: 500,
    description: 'Required when the count differs from the expected amount.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
