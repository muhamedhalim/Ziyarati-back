import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * Admin-owned add-on fields. Pricing lives on packages
 * (`resource_price_packages`) since the 2026-11-18 reorganisation — the old
 * per-unit `unitPriceMinor`/`minQuantity`/`maxQuantity` inputs are gone, and
 * `item_key`/`kind`/`unit_label`/`unit_size` stay code-owned.
 */
export class UpdateResourcePriceDto {
  @ApiPropertyOptional({ description: 'Display order in the catalog UI.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000)
  sortOrder?: number;
}
