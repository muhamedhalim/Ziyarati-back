import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * Query values arrive as strings. The global pipe's implicit conversion would
 * turn `""` into `0` (a perfectly valid coordinate), so a blank or non-numeric
 * value is forced to NaN and rejected by `@IsNumber` instead.
 */
const toNumber = ({ obj, key }: { obj: unknown; key: string }): unknown => {
  // Read the RAW query string: implicit conversion has already turned it into a
  // number by the time this runs, and `""` would have become 0.
  const raw = (obj as Record<string, unknown>)[key];
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
};

const toTrimmed = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value;

export const GEOCODE_LANGUAGES = ['ar', 'en'] as const;

export class GeocodeSearchQueryDto {
  @ApiProperty({
    description: 'Address, street, district, city or place to look for.',
    minLength: 3,
    maxLength: 200,
  })
  @Transform(toTrimmed)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  q!: string;

  @ApiProperty({ enum: GEOCODE_LANGUAGES })
  @IsIn(GEOCODE_LANGUAGES)
  lang!: (typeof GEOCODE_LANGUAGES)[number];

  @ApiPropertyOptional({
    description:
      'Latitude of the current map centre. Ranks nearby results first; never filters. Send together with `biasLng`.',
  })
  @IsOptional()
  @Transform(toNumber)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-90)
  @Max(90)
  biasLat?: number;

  @ApiPropertyOptional({ description: 'Longitude of the current map centre.' })
  @IsOptional()
  @Transform(toNumber)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-180)
  @Max(180)
  biasLng?: number;
}

export class GeocodeReverseQueryDto {
  @ApiProperty({ minimum: -90, maximum: 90 })
  @Transform(toNumber)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ minimum: -180, maximum: 180 })
  @Transform(toNumber)
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-180)
  @Max(180)
  lng!: number;

  @ApiProperty({ enum: GEOCODE_LANGUAGES })
  @IsIn(GEOCODE_LANGUAGES)
  lang!: (typeof GEOCODE_LANGUAGES)[number];
}
