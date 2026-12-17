import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  DURATION_MINUTES_MAX,
  MONEY_MAX,
} from '../../../common/validators/limits';

import { PricingType } from '../../../entities/Services/Service';
import { TAX_TREATMENTS, type TaxTreatment } from '../../payments/invoice-tax';

/**
 * Create a bookable service for the caller's tenant.
 *
 * Tenant is NEVER taken from input — it comes from TenantContext. `name` is
 * unique per tenant. `durationMinutes` drives the appointment `endAt`
 * computation; `basePrice` is snapshotted onto the appointment at booking time.
 * When `categoryId` is supplied it must reference an active category owned by the
 * same tenant.
 *
 * Field casing follows the project-wide DTO convention: camelCase request fields
 * mapped to snake_case columns in the service layer.
 */
export class CreateServiceDto {
  @ApiProperty({
    description: 'Service name (unique per tenant).',
    example: "Men's Haircut",
  })
  @IsString()
  @MaxLength(255)
  name!: string;

  @ApiPropertyOptional({
    description: 'Optional description.',
    example: 'Includes wash and styling.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiProperty({
    description: 'Duration in minutes (must be greater than 0).',
    example: 30,
    minimum: 1,
  })
  @IsInt()
  @Min(1)
  @Max(DURATION_MINUTES_MAX)
  durationMinutes!: number;

  @ApiPropertyOptional({
    description:
      'Pricing model. FIXED uses `basePrice`; VARIABLE is priced per booking.',
    enum: PricingType,
    example: PricingType.FIXED,
    default: PricingType.FIXED,
  })
  @IsOptional()
  @IsEnum(PricingType)
  pricingType?: PricingType;

  @ApiPropertyOptional({
    description: 'Base price (>= 0). Snapshotted onto appointments at booking.',
    example: 80,
    minimum: 0,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  basePrice?: number;

  @ApiPropertyOptional({
    description:
      'Remind patients to come back for this service. Requires `recallIntervalDays`.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  recallEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Days after a completed visit that the reminder is due (7-730). Send `null` (on update) to clear.',
    example: 180,
    minimum: 7,
    maximum: 730,
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(7)
  @Max(730)
  recallIntervalDays?: number | null;

  @ApiPropertyOptional({
    description:
      'Optional time-boxed OFFER price. Must be > 0 and lower than `basePrice`, and requires `promoStartsAt` + `promoEndsAt`. `basePrice` stays the original price and is never changed by the offer. Send `null` (on update) to remove the offer. Rejected for services priced per branch.',
    example: 400,
    nullable: true,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MONEY_MAX)
  promoPrice?: number | null;

  @ApiPropertyOptional({
    description:
      'Offer start (inclusive), ISO-8601 with offset, e.g. `2026-11-10T09:00:00+03:00`.',
    format: 'date-time',
    nullable: true,
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  promoStartsAt?: string | null;

  @ApiPropertyOptional({
    description:
      'Offer end (exclusive), ISO-8601 with offset. Must be after `promoStartsAt` and in the future.',
    format: 'date-time',
    nullable: true,
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  promoEndsAt?: string | null;

  @ApiPropertyOptional({
    description: 'Owning category UUID (must be active and tenant-owned).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID('4')
  categoryId?: string;

  @ApiPropertyOptional({
    description:
      'Catalog selection mode. When sent, `categoryId` MUST be an active SUBCATEGORY whose parent is exactly this main category (the server re-checks the parent link itself), and `name` is taken from that subcategory. Omit to keep the legacy free-form behaviour.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID('4')
  mainCategoryId?: string;

  @ApiPropertyOptional({
    description:
      'Branches that offer this service; it can be booked only there. `null` = every branch (the default). Omit on update to leave the links unchanged. Every id must be a branch of this clinic (404 otherwise).',
    type: [String],
    format: 'uuid',
    nullable: true,
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @IsUUID('4', { each: true })
  branchIds?: string[] | null;

  @ApiPropertyOptional({
    description:
      'VAT treatment. Used only while the clinic issues VAT invoices. `ZERO_HEALTHCARE_CITIZEN` zero-rates the service for a named Saudi citizen; everyone else pays the standard rate.',
    enum: TAX_TREATMENTS,
    default: 'STANDARD',
  })
  @IsOptional()
  @IsIn(TAX_TREATMENTS)
  taxTreatment?: TaxTreatment;

  @ApiPropertyOptional({
    description: 'Whether the service is active and bookable.',
    example: true,
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
