import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsPositive, IsString, IsUUID, Max, MaxLength } from 'class-validator';
import { MONEY_MAX } from '../../../common/validators/limits';

/** Create a (full or partial) refund against an existing payment. */
export class CreateRefundDto {
  @ApiProperty({ description: 'Payment to refund (must belong to the caller tenant).', format: 'uuid' })
  @IsUUID()
  paymentId!: string;

  @ApiPropertyOptional({
    description: 'Amount to refund in major units. Omit for a FULL refund of the remaining balance.',
    example: 50.0,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(MONEY_MAX)
  amount?: number;

  @ApiPropertyOptional({ description: 'Reason for the refund (audit).' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({
    description:
      'Idempotency key. Retrying with the same key returns the existing refund instead of issuing a second gateway refund (safe retry). Strongly recommended.',
    maxLength: 128,
    example: 'refund-appt-50-001',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;

  @ApiPropertyOptional({
    description:
      'Treasury (spec 018): the account a COUNTER refund pays out of. REQUIRED for a counter payment (422 REFUND_ACCOUNT_REQUIRED, together with an idempotencyKey). Not accepted for online payments (they refund from gateway clearing).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;
}
