import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsPositive, Matches, Max, Min } from 'class-validator';
import { BIGINT_SAFE_MAX } from '../../../common/validators/limits';

/**
 * Admin-defined add-on package: the admin types the quantity and the TOTAL
 * price directly. No unit price exists and none is derived — the backend only
 * validates that both are positive safe integers.
 */
export class CreateResourcePricePackageDto {
  @ApiProperty({
    description:
      "Package size in the add-on's package unit (AI credits = tokens, storage = GB, otherwise a count). Must be > 0.",
    example: 1000,
  })
  @IsInt()
  @IsPositive()
  @Max(BIGINT_SAFE_MAX)
  quantity!: number;

  @ApiProperty({
    description: 'Total price of the whole package, in MINOR currency units (e.g. piastres/halalas). Must be > 0.',
    example: 500000,
  })
  @IsInt()
  @IsPositive()
  @Max(BIGINT_SAFE_MAX)
  totalPriceMinor!: number;

  @ApiPropertyOptional({ description: 'ISO-4217 currency (3 upper-case letters). Defaults to the add-on currency.', example: 'EGP' })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currency?: string;

  @ApiPropertyOptional({ description: 'Display order among this add-on\'s packages.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  sortOrder?: number;
}

export class UpdateResourcePricePackageDto {
  @ApiPropertyOptional({ description: "Package size in the add-on's package unit. Must be > 0." })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(BIGINT_SAFE_MAX)
  quantity?: number;

  @ApiPropertyOptional({ description: 'Total package price in MINOR currency units. Must be > 0.' })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(BIGINT_SAFE_MAX)
  totalPriceMinor?: number;

  @ApiPropertyOptional({ description: 'ISO-4217 currency (3 upper-case letters).' })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/)
  currency?: string;

  @ApiPropertyOptional({ description: 'Whether owners can buy this package.' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Display order among this add-on\'s packages.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  sortOrder?: number;
}
