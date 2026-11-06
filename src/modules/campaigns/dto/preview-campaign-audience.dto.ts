import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import {
  AUDIENCE_MAX_TAGS,
  AUDIENCE_PREVIEW_MAX_LIMIT,
  TAG_MATCH_VALUES,
} from '../../crm/segment.constants';
import type { TagMatch } from '../../crm/segment.constants';

/**
 * Previews the audience a campaign WOULD have — before it is saved or launched.
 * Field names deliberately match `CreateCampaignDto`, so the form's own audience
 * fields can be sent as-is. Nothing here is a count: counts are always computed
 * server-side.
 */
export class PreviewCampaignAudienceDto {
  @ApiPropertyOptional({
    description: 'Saved segment the tag filter narrows (tenant-scoped).',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  segmentId?: string;

  @ApiPropertyOptional({
    description:
      "CRM tag ids. Every id must belong to the caller's tenant (422 otherwise).",
    type: [String],
    maxItems: AUDIENCE_MAX_TAGS,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(AUDIENCE_MAX_TAGS)
  @IsUUID(undefined, { each: true })
  audienceTagIds?: string[];

  @ApiPropertyOptional({
    description: '`ANY` (OR, default) or `ALL` (AND).',
    enum: TAG_MATCH_VALUES,
    default: 'ANY',
  })
  @IsOptional()
  @IsIn(TAG_MATCH_VALUES as TagMatch[])
  audienceTagMatch?: TagMatch;

  @ApiPropertyOptional({ description: 'Sample page (1-based).', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({
    description: `Sample rows per page. Max ${AUDIENCE_PREVIEW_MAX_LIMIT}.`,
    default: 10,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(AUDIENCE_PREVIEW_MAX_LIMIT)
  limit: number = 10;
}
