import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsUUID,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { CARD_TYPES, type CardType } from '../../payments/card-types';
import { MAX_SPLIT_LINES } from '../../payments/invoice-collection';
import {
  COUNTER_PAYMENT_METHODS,
  type CounterPaymentMethod,
} from '../../payments/payments.constants';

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
    enum: CARD_TYPES,
    description:
      'Required for card, refused for cash. The card scheme the cashier saw; it describes the payment and confirms nothing.',
  })
  @ValidateIf(
    (o: CheckoutPaymentDto) => o.method === 'card' || o.cardType !== undefined,
  )
  @IsIn(CARD_TYPES, {
    message:
      'cardType must be mada, gcc, visa or mastercard (required for a card payment)',
  })
  cardType?: CardType;

  @ApiPropertyOptional({
    example: '600.00',
    description:
      'Required for cash, refused for card: what the customer handed over. It must cover the whole outstanding balance, and amount must equal that balance; the change is computed by the server.',
  })
  @ValidateIf(
    (o: CheckoutPaymentDto) =>
      o.method === 'cash' || o.amountReceived !== undefined,
  )
  @Matches(/^\d{1,10}(\.\d{1,2})?$/, {
    message:
      'amountReceived must be a positive decimal with at most 2 decimal places (required for a cash payment)',
  })
  amountReceived?: string;

  @ApiPropertyOptional({
    description:
      'Treasury (spec 018): the bank account a CARD payment lands in. Omit for the clinic default. Ignored for cash, which always goes to the branch cash box.',
  })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;

  @ApiPropertyOptional({
    description:
      'The branch taking the payment, for an invoice that has no branch: its cash box receives cash, and its daily close and shift count the payment whatever the method. Ignored when the invoice has a branch.',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}

/**
 * One line of a split payment. The lines together must equal the outstanding
 * balance the SERVER holds; the client states no total.
 */
export class SplitPaymentLineDto {
  @ApiProperty({ enum: COUNTER_PAYMENT_METHODS })
  @IsIn(COUNTER_PAYMENT_METHODS)
  method!: CounterPaymentMethod;

  @ApiProperty({
    example: '500.00',
    description: 'This method’s share, in major units (≤ 2 decimals).',
  })
  @Matches(/^\d{1,10}(\.\d{1,2})?$/, {
    message: 'amount must be a positive decimal with at most 2 decimal places',
  })
  amount!: string;

  @ApiPropertyOptional({
    enum: CARD_TYPES,
    description: 'Required for card, refused otherwise.',
  })
  @ValidateIf(
    (o: SplitPaymentLineDto) => o.method === 'card' || o.cardType !== undefined,
  )
  @IsIn(CARD_TYPES, {
    message:
      'cardType must be mada, gcc, visa or mastercard (required for a card payment)',
  })
  cardType?: CardType;

  @ApiPropertyOptional({
    example: '500.00',
    description:
      'Required for cash, refused otherwise: what the customer handed over for this line. The change is computed by the server.',
  })
  @ValidateIf(
    (o: SplitPaymentLineDto) =>
      o.method === 'cash' || o.amountReceived !== undefined,
  )
  @Matches(/^\d{1,10}(\.\d{1,2})?$/, {
    message:
      'amountReceived must be a positive decimal with at most 2 decimal places (required for a cash payment)',
  })
  amountReceived?: string;

  @ApiPropertyOptional({
    description:
      'Treasury: the bank account a card or bank-transfer line lands in. Omit for the clinic default.',
  })
  @IsOptional()
  @IsUUID()
  treasuryAccountId?: string;

  @ApiPropertyOptional({
    description:
      'The branch taking the payment, for an invoice that has no branch. Named on one line, it applies to every line.',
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

  @ApiPropertyOptional({
    type: [SplitPaymentLineDto],
    description:
      'Split payment: several methods that together settle the outstanding balance. Never sent with `payment`.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(MAX_SPLIT_LINES)
  @ValidateNested({ each: true })
  @Type(() => SplitPaymentLineDto)
  payments?: SplitPaymentLineDto[];
}

const isSinglePayment = (o: { payments?: unknown }) => o.payments == null;

/**
 * `POST /invoices/:id/payments` — either a further (partial) payment against the
 * same invoice, or `payments`: a split settling its whole outstanding balance.
 */
export class RecordInvoicePaymentDto extends CheckoutPaymentDto {
  @ApiPropertyOptional({
    type: [SplitPaymentLineDto],
    description:
      'Split payment. Send INSTEAD OF method / amount and the other single-payment fields.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(MAX_SPLIT_LINES)
  @ValidateNested({ each: true })
  @Type(() => SplitPaymentLineDto)
  payments?: SplitPaymentLineDto[];
}

// A split carries no single method or amount: the parent's rules for the two
// apply only without one. (Applied here: a subclass cannot re-declare them.)
ValidateIf(isSinglePayment)(RecordInvoicePaymentDto.prototype, 'method');
ValidateIf(isSinglePayment)(RecordInvoicePaymentDto.prototype, 'amount');
