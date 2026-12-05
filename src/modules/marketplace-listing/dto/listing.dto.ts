import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import {
  LISTING_STATUSES,
  type ListingStatus,
} from '../../../entities/SaaS-Core/ClinicMarketplaceListing';
import { DESCRIPTION_MAX } from '../listing-readiness.service';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Spec 022 (T033) — `PATCH /marketplace-listing/me`. A blank string clears that locale. */
export class UpdateListingDto {
  @ApiPropertyOptional({ maxLength: DESCRIPTION_MAX })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(DESCRIPTION_MAX)
  descriptionAr?: string;

  @ApiPropertyOptional({ maxLength: DESCRIPTION_MAX })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(DESCRIPTION_MAX)
  descriptionEn?: string;

  @ApiPropertyOptional({
    description:
      'Optimistic version from the last read; 409 STALE_LISTING if it moved.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

/** Optional optimistic version on any state change. */
export class ListingVersionDto {
  @ApiPropertyOptional({
    description:
      'Optimistic version from the last read; 409 STALE_LISTING if it moved.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

/** `approve` / `reinstate`: an optional note for the clinic. */
export class ListingNoteDto extends ListingVersionDto {
  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  note?: string;
}

/** `reject` / `suspend`: a reason is required (shown to the clinic). */
export class ListingReasonDto extends ListingVersionDto {
  @ApiProperty({ minLength: 3, maxLength: 1000 })
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason!: string;
}

/** `request-changes`: up to 10 items (requirement codes or short free text) and a note. */
export class ListingRequestChangesDto extends ListingVersionDto {
  @ApiProperty({ type: [String], maxItems: 10 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @Transform(({ value }) =>
    Array.isArray(value)
      ? value.map((v) => (typeof v === 'string' ? v.trim() : v))
      : value,
  )
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(200, { each: true })
  items!: string[];

  @ApiProperty({ minLength: 3, maxLength: 1000 })
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  note!: string;
}

/** `GET /platform/marketplace-listings` filters. */
export class ListingQueryDto {
  @ApiPropertyOptional({ enum: LISTING_STATUSES })
  @IsOptional()
  @IsIn(LISTING_STATUSES as unknown as string[])
  status?: ListingStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' || value === true
      ? true
      : value === 'false' || value === false
        ? false
        : value,
  )
  @IsBoolean()
  needsRecheck?: boolean;

  @ApiPropertyOptional({
    description: 'Clinic name or slug contains (case-insensitive).',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
