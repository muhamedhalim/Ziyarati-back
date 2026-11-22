import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsOptional, IsUUID, Matches, ValidateNested } from 'class-validator';

/** In-clinic payment methods the checkout accepts: cash, or a card (Visa) swiped at the clinic. */
export const CHECKOUT_PAYMENT_METHODS = ['cash', 'card'] as const;
export type CheckoutPaymentMethodValue =
  (typeof CHECKOUT_PAYMENT_METHODS)[number];

/**
 * One payment being taken now. The AMOUNT is the only money the client sends,
 * and it is only ever checked against the server-side outstanding balance — it
 * never sets a price or a total. A decimal string (≤ 2 places), not a float, so
 * nothing is rounded on the way in.
 */
export class CheckoutPaymentDto {
  @ApiProperty({ enum: CHECKOUT_PAYMENT_METHODS })
  @IsIn(CHECKOUT_PAYMENT_METHODS)
  method!: CheckoutPaymentMethodValue;

  @ApiProperty({
    example: '500.00',
    description:
      'Amount taken now, in major units (≤ 2 decimals). Must not exceed the invoice’s outstanding balance.',
  })
  @Matches(/^\d{1,10}(\.\d{1,2})?$/, {
    message: 'amount must be a positive decimal with at most 2 decimal places',
  })
  amount!: string;

  @ApiPropertyOptional({
    description:
      'Treasury (spec 018): the bank account a CARD payment lands in. Omit for the clinic default. Ignored for cash, which always goes to the branch cash box.',
  })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;

  @ApiPropertyOptional({
    description:
      'Treasury (spec 018): the branch whose cash box receives CASH for an invoice that has no branch.',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}

/** `POST /appointments/:id/checkout` — end the session, issue the invoice, take a payment. */
export class VisitCheckoutDto {
  @ApiPropertyOptional({
    type: CheckoutPaymentDto,
    description:
      'The payment taken now. Required while a balance is due; omit for a visit with nothing to collect (insured, already paid, zero fee).',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutPaymentDto)
  payment?: CheckoutPaymentDto;
}

/** `POST /invoices/:id/payments` — a further (partial) payment against the same invoice. */
export class RecordInvoicePaymentDto extends CheckoutPaymentDto {}
