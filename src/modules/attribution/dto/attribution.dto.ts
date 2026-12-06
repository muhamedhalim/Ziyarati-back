import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

import { TRACKING_TARGET_TYPES } from '../../../entities/Campaigns/TrackingLink';
import { UTM_LONG_RE, UTM_SHORT_RE } from '../attribution.constants';

export class UtmDto {
  @ApiProperty({ example: 'instagram' })
  @IsString()
  @Matches(UTM_SHORT_RE)
  source!: string;

  @ApiPropertyOptional({ example: 'social' })
  @IsOptional()
  @IsString()
  @Matches(UTM_SHORT_RE)
  medium?: string;

  @ApiPropertyOptional({ example: 'ramadan-2027' })
  @IsOptional()
  @IsString()
  @Matches(UTM_LONG_RE)
  campaign?: string;

  @ApiPropertyOptional({ example: 'story-1' })
  @IsOptional()
  @IsString()
  @Matches(UTM_LONG_RE)
  content?: string;
}

/** `POST /public/attribution/visit` — exactly one of `code` and `utm`. */
export class AttributionVisitDto {
  @ApiPropertyOptional({ example: 'a1B2c3D4e5' })
  @IsOptional()
  @IsString()
  code?: string;

  @ApiPropertyOptional({ type: UtmDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => UtmDto)
  utm?: UtmDto;

  @ApiPropertyOptional({
    description:
      'A relative marketplace path. Required with `utm`; a `code` resolves its own target.',
    example: '/ar/clinics/noor-dental',
  })
  @IsOptional()
  @IsString()
  landingPath?: string;
}

export class CreateTrackingLinkDto {
  @ApiProperty({ enum: TRACKING_TARGET_TYPES })
  @IsIn(TRACKING_TARGET_TYPES as unknown as string[])
  targetType!: (typeof TRACKING_TARGET_TYPES)[number];

  @ApiPropertyOptional({
    description: 'The doctor (staff profile) for a DOCTOR link.',
  })
  @IsOptional()
  @IsUUID()
  doctorId?: string;

  @ApiPropertyOptional({ description: 'The service for a SERVICE link.' })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiProperty({ example: 'instagram' })
  @IsString()
  @Matches(UTM_SHORT_RE)
  utmSource!: string;

  @ApiProperty({ example: 'social' })
  @IsString()
  @Matches(UTM_SHORT_RE)
  utmMedium!: string;

  @ApiProperty({ example: 'ramadan-2027' })
  @IsString()
  @Matches(UTM_LONG_RE)
  utmCampaign!: string;

  @ApiPropertyOptional({ example: 'story-1' })
  @IsOptional()
  @IsString()
  @Matches(UTM_LONG_RE)
  utmContent?: string;
}

export class UpdateTrackingLinkDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(UTM_LONG_RE)
  utmCampaign?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(UTM_LONG_RE)
  utmContent?: string;
}

export class ListTrackingLinksQueryDto {
  @ApiPropertyOptional({ enum: TRACKING_TARGET_TYPES })
  @IsOptional()
  @IsIn(TRACKING_TARGET_TYPES as unknown as string[])
  targetType?: (typeof TRACKING_TARGET_TYPES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(['true', 'false'])
  active?: 'true' | 'false';

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export const REPORT_GROUPINGS = [
  'campaign',
  'link',
  'doctor',
  'service',
  'source',
] as const;

export class AttributionReportQueryDto {
  @ApiPropertyOptional({ description: 'ISO date, default 30 days ago.' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @ApiPropertyOptional({ description: 'ISO date (inclusive), default today.' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;

  @ApiPropertyOptional({ enum: REPORT_GROUPINGS, default: 'campaign' })
  @IsOptional()
  @IsIn(REPORT_GROUPINGS as unknown as string[])
  groupBy?: (typeof REPORT_GROUPINGS)[number];
}

export class PlatformAttributionQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
