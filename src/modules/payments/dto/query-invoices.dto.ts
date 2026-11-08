import { Type } from 'class-transformer';
import {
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
import { IsNotBefore } from '../../../common/validators/date-range';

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
    description: 'Lower bound (inclusive) on created_at. ISO-8601.',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({
    description: 'Upper bound (exclusive) on created_at. ISO-8601.',
  })
  @IsOptional()
  @IsISO8601()
  @IsNotBefore('from')
  to?: string;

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
