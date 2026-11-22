import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** A positive decimal string with at most 2 places — never a float, so nothing is rounded on the way in. */
const POSITIVE_AMOUNT = /^(?!0+(\.0+)?$)\d{1,10}(\.\d{1,2})?$/;
/** Signed variant for adjustments and doctor opening balances (never zero). */
const SIGNED_AMOUNT = /^-?(?!0+(\.0+)?$)\d{1,10}(\.\d{1,2})?$/;
/** A non-negative decimal (0 allowed): a term value, a periodic amount, a minimum. */
const NON_NEGATIVE_AMOUNT = /^\d{1,10}(\.\d{1,2})?$/;
const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const CURRENCY = /^[A-Za-z]{3}$/;

const AMOUNT_MESSAGE =
  'amount must be a non-zero decimal with at most 2 decimal places';

export class AgreementTermDto {
  @ApiProperty({ enum: ['DEFAULT', 'SERVICE'] })
  @IsIn(['DEFAULT', 'SERVICE'])
  scope!: 'DEFAULT' | 'SERVICE';

  @ApiPropertyOptional({
    description: 'Required for SERVICE, forbidden for DEFAULT.',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiProperty({ enum: ['PERCENT', 'FIXED_PER_LINE'] })
  @IsIn(['PERCENT', 'FIXED_PER_LINE'])
  kind!: 'PERCENT' | 'FIXED_PER_LINE';

  @ApiProperty({
    example: '30',
    description:
      'PERCENT: 0–100. FIXED_PER_LINE: the amount paid once per service line.',
  })
  @Matches(NON_NEGATIVE_AMOUNT, {
    message:
      'value must be a non-negative decimal with at most 2 decimal places',
  })
  value!: string;
}

export class CreateAgreementDto {
  @ApiProperty()
  @IsUUID()
  staffId!: string;

  @ApiProperty({
    example: '2026-12-01',
    description:
      'Clinic-local date. Today or later (OD-8); a retroactive correction is a manual adjustment.',
  })
  @Matches(DATE_ONLY)
  effectiveFrom!: string;

  @ApiPropertyOptional({ description: 'Defaults to the clinic currency.' })
  @IsOptional()
  @Matches(CURRENCY)
  currency?: string;

  @ApiProperty({ type: [AgreementTermDto] })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => AgreementTermDto)
  terms!: AgreementTermDto[];

  @ApiPropertyOptional({
    example: '5000.00',
    description: 'Fixed monthly amount.',
  })
  @IsOptional()
  @Matches(NON_NEGATIVE_AMOUNT, {
    message: 'periodicAmount must be a non-negative decimal',
  })
  periodicAmount?: string;

  @ApiPropertyOptional({
    example: '3000.00',
    description: 'Guaranteed monthly minimum.',
  })
  @IsOptional()
  @Matches(NON_NEGATIVE_AMOUNT, {
    message: 'monthlyMinimum must be a non-negative decimal',
  })
  monthlyMinimum?: string;

  @ApiProperty({ maxLength: 500 })
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class QueryAgreementsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  staffId?: string;
}

export class QueryBalancesDto {
  @ApiPropertyOptional({
    description:
      'Pending balance as of this clinic-local date (default today).',
  })
  @IsOptional()
  @Matches(DATE_ONLY)
  asOf?: string;
}

export class QueryStatementDto {
  @ApiPropertyOptional({
    description:
      'Clinic-local start date (default: first day of the current month).',
  })
  @IsOptional()
  @Matches(DATE_ONLY)
  from?: string;

  @ApiPropertyOptional({
    description: 'Clinic-local end date, inclusive (default: today).',
  })
  @IsOptional()
  @Matches(DATE_ONLY)
  to?: string;
}

export class CompensationAdjustmentDto {
  @ApiProperty()
  @IsUUID()
  staffId!: string;

  @ApiProperty({ example: '-50.00', description: 'Signed; never zero.' })
  @Matches(SIGNED_AMOUNT, { message: AMOUNT_MESSAGE })
  amount!: string;

  @ApiProperty({ maxLength: 500 })
  @IsString()
  @MaxLength(500)
  reason!: string;

  @ApiPropertyOptional({
    description: 'Clinic-local date; default today. Never in a closed month.',
  })
  @IsOptional()
  @Matches(DATE_ONLY)
  earnedOn?: string;
}

export class CompensationOpeningBalanceDto {
  @ApiProperty()
  @IsUUID()
  staffId!: string;

  @ApiProperty({
    example: '1200.00',
    description:
      'What the clinic owes the doctor at go-live. Negative = the doctor owes the clinic.',
  })
  @Matches(SIGNED_AMOUNT, { message: AMOUNT_MESSAGE })
  amount!: string;
}

export class RequestPayoutDto {
  @ApiProperty()
  @IsUUID()
  staffId!: string;

  @ApiProperty({ example: '1000.00' })
  @Matches(POSITIVE_AMOUNT, {
    message: 'amount must be a positive decimal with at most 2 decimal places',
  })
  amount!: string;

  @ApiProperty({
    description: 'The cash box or bank account the payout leaves from.',
  })
  @IsUUID()
  treasuryAccountId!: string;

  @ApiPropertyOptional({
    description: 'Allows an amount above the pending balance. Needs a note.',
  })
  @IsOptional()
  @IsBoolean()
  isAdvance?: boolean;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class QueryPayoutsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({ enum: ['REQUESTED', 'EXECUTED', 'REJECTED'] })
  @IsOptional()
  @IsIn(['REQUESTED', 'EXECUTED', 'REJECTED'])
  status?: 'REQUESTED' | 'EXECUTED' | 'REJECTED';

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

export class DecidePayoutDto {
  @ApiPropertyOptional({
    maxLength: 500,
    description: 'Required when rejecting.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
