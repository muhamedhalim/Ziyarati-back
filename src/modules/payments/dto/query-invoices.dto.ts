import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNumber,
  IsString,
  MaxLength,
  IsInt,
  IsISO8601,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import {
  InvoicePaymentStatus,
  InvoiceSource,
  InvoiceStatus,
} from '../../../entities/enums';
import {
  ZATCA_DOCUMENT_STATUSES,
  ZATCA_INVOICE_KINDS,
  ZATCA_STATUS_GROUPS,
  type ZatcaDocumentStatus,
  type ZatcaInvoiceKind,
  type ZatcaStatusGroup,
} from '../../../entities/Zatca/ZatcaDocument';
import { IsNotBefore } from '../../../common/validators/date-range';
import { CARD_TYPES, type CardType } from '../card-types';

/** `method` filter values of the invoices list. */
export const INVOICE_METHOD_FILTERS = [
  'cash',
  'card',
  'bank_transfer',
  'tap',
  'insurance',
  'none',
] as const;
export type InvoiceMethodFilter = (typeof INVOICE_METHOD_FILTERS)[number];

/** Aging buckets of an unpaid balance, by the age of the invoice in clinic-local days. */
export const INVOICE_AGING_BUCKETS = ['0-30', '31-60', '61-90', '90+'] as const;
export type InvoiceAgingBucket = (typeof INVOICE_AGING_BUCKETS)[number];

/**
 * Filter + pagination for Payments-domain invoices (tenant-scoped).
 * Distinct from the Subscription/Billing invoice query (different entity).
 */
export class QueryInvoicesDto {
  @ApiPropertyOptional({
    description: 'Filter by invoice status.',
    enum: InvoiceStatus,
  })
  @IsOptional()
  @IsEnum(InvoiceStatus)
  status?: InvoiceStatus;

  @ApiPropertyOptional({
    description: 'Only invoices for this customer.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @ApiPropertyOptional({
    description: 'Where the invoice came from.',
    enum: InvoiceSource,
  })
  @IsOptional()
  @IsEnum(InvoiceSource)
  source?: InvoiceSource;

  @ApiPropertyOptional({
    description: 'Collection state of the invoice.',
    enum: InvoicePaymentStatus,
  })
  @IsOptional()
  @IsEnum(InvoicePaymentStatus)
  paymentStatus?: InvoicePaymentStatus;

  @ApiPropertyOptional({
    description:
      'How it was paid: a counter method, `tap` (online), `insurance` or `none` (no payment yet).',
    enum: INVOICE_METHOD_FILTERS,
  })
  @IsOptional()
  @IsIn(INVOICE_METHOD_FILTERS)
  method?: InvoiceMethodFilter;

  @ApiPropertyOptional({
    description:
      'Only invoices with a captured card payment of this type: the type selected at the counter, or the scheme the gateway reported for an online payment.',
    enum: CARD_TYPES,
  })
  @IsOptional()
  @IsIn(CARD_TYPES)
  cardType?: CardType;

  @ApiPropertyOptional({
    description:
      'Only invoices that still owe money, aged into this bucket by issue date (clinic-local days).',
    enum: INVOICE_AGING_BUCKETS,
  })
  @IsOptional()
  @IsIn(INVOICE_AGING_BUCKETS)
  agingBucket?: InvoiceAgingBucket;

  @ApiPropertyOptional({
    description:
      '`true`: only invoices with a balance due. `false`: only settled ones.',
  })
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' || value === true
      ? true
      : value === 'false' || value === false
        ? false
        : value,
  )
  @IsBoolean()
  hasBalance?: boolean;

  @ApiPropertyOptional({
    description: 'Only invoices of this branch.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Only invoices of this doctor (staff profile).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'The invoice of this visit (session).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  appointmentId?: string;

  @ApiPropertyOptional({ description: 'Minimum invoice total.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  minTotal?: number;

  @ApiPropertyOptional({ description: 'Maximum invoice total.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  maxTotal?: number;

  @ApiPropertyOptional({
    description: 'Invoice number or patient name contains this text.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    description:
      'Lower bound (inclusive) on created_at. ISO-8601. A value with `Z` or an offset is an exact instant; a date or zone-less datetime is read in the clinic timezone (Asia/Riyadh by default).',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({
    description:
      'Upper bound (exclusive) on created_at. ISO-8601. Same zone rules as `from`.',
  })
  @IsOptional()
  @IsISO8601()
  @IsNotBefore('from')
  to?: string;

  @ApiPropertyOptional({
    enum: ZATCA_DOCUMENT_STATUSES,
    description: "How the invoice's e-invoice stands.",
  })
  @IsOptional()
  @IsIn(ZATCA_DOCUMENT_STATUSES)
  zatcaStatus?: ZatcaDocumentStatus;

  @ApiPropertyOptional({
    enum: ZATCA_STATUS_GROUPS,
    description:
      "The e-invoice's state as the Invoices list groups it: NOT_SUBMITTED, PENDING (at the provider, no answer yet), REPORTED, CLEARED, FAILED (refused or stopped) or INSURANCE_HOLD. Independent of the payment status.",
  })
  @IsOptional()
  @IsIn(ZATCA_STATUS_GROUPS)
  zatcaGroup?: ZatcaStatusGroup;

  @ApiPropertyOptional({
    enum: ZATCA_INVOICE_KINDS,
    description: 'Simplified (B2C) or standard (B2B) e-invoices only.',
  })
  @IsOptional()
  @IsIn(ZATCA_INVOICE_KINDS)
  zatcaType?: ZatcaInvoiceKind;

  @ApiPropertyOptional({
    description: 'Page number (1-based).',
    example: 1,
    minimum: 1,
    default: 1,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({
    description: 'Results per page. Max 100.',
    example: 20,
    minimum: 1,
    maximum: 100,
    default: 20,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
