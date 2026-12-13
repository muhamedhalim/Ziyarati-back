import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Max,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import { MONEY_MAX } from '../../../common/validators/limits';

/** Invoice lines one refund request may name. */
export const REFUND_ITEMS_MAX = 200;

/** The payment the refund screen was opened from; its invoice is what gets refunded. */
export class InvoiceRefundContextDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  paymentId!: string;
}

export class InvoiceRefundQuoteDto extends InvoiceRefundContextDto {
  @ApiProperty({
    description: 'Invoice line ids to refund (comma separated).',
    type: String,
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.split(',').filter(Boolean) : value,
  )
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @ArrayMaxSize(REFUND_ITEMS_MAX)
  @IsUUID(undefined, { each: true })
  itemIds!: string[];
}

export class CreateInvoiceRefundDto extends InvoiceRefundContextDto {
  @ApiProperty({ type: [String], description: 'Invoice line ids to refund.' })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @ArrayMaxSize(REFUND_ITEMS_MAX)
  @IsUUID(undefined, { each: true })
  itemIds!: string[];

  @ApiProperty({
    description:
      'The amount the user confirmed (from the quote). The server computes the amount itself; a difference is refused (409) and nothing is refunded.',
    example: 150,
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(MONEY_MAX)
  expectedAmount!: number;

  @ApiPropertyOptional({ description: 'Reason for the refund (audit).' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({
    description:
      'The account the money returned from counter payments leaves from. REQUIRED when any of it was taken at the clinic (422 REFUND_ACCOUNT_REQUIRED).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;
}
