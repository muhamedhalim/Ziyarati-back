import { IsIn, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import { QueryAdvancedAnalyticsDto } from './query-advanced-analytics.dto';

export const SALES_GRANULARITIES = ['day', 'week', 'month'] as const;
export type SalesTrendGranularity = (typeof SALES_GRANULARITIES)[number];

/** `(from, to, branchId?)` plus how the trend is bucketed. Defaults to `day`. */
export class QuerySalesTrendDto extends QueryAdvancedAnalyticsDto {
  @ApiPropertyOptional({
    description:
      'Bucket size, in clinic-local time: `day`, `week` (ISO, starts Monday) or `month`. Default `day`.',
    enum: SALES_GRANULARITIES,
    default: 'day',
  })
  @IsOptional()
  @IsIn(SALES_GRANULARITIES)
  granularity?: SalesTrendGranularity;
}
