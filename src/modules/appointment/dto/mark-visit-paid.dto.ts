import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

import { COUNTER_PAYMENT_METHODS } from '../../payments/payments.constants';
import type { CounterPaymentMethod } from '../../payments/payments.constants';

/**
 * "Mark as paid". There is deliberately NO amount or currency here: the fee is
 * read from the visit's server-side price snapshot, and the global validation
 * pipe rejects (400) any body that tries to send one.
 */
export class MarkVisitPaidDto {
  @ApiPropertyOptional({
    enum: COUNTER_PAYMENT_METHODS,
    default: 'cash',
    description: 'How the clinic took the money. Defaults to cash.',
  })
  @IsOptional()
  @IsIn(COUNTER_PAYMENT_METHODS)
  method?: CounterPaymentMethod;

  @ApiPropertyOptional({ maxLength: 200, description: 'Optional internal note.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}
