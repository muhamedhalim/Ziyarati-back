import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import { QueryAdvancedAnalyticsDto } from './query-advanced-analytics.dto';

/**
 * `(from, to, branchId?)` for the Financial tab (spec 018, contracts/api.md §2).
 * Same bounds and wording as the other advanced-analytics routes — `from`/`to`
 * are required clinic-local days — but the scope rule is the FINANCE one: a
 * branch-restricted caller is forced onto their own branches and an explicit
 * foreign `branchId` is a 403 (`FinancialAnalyticsService.resolveScope`).
 * Unknown query fields are rejected by the global whitelist (400).
 */
export class QueryFinanceSummaryDto extends QueryAdvancedAnalyticsDto {}

export const FINANCE_BREAKDOWN_DIMENSIONS = [
  'branch',
  'doctor',
  'service',
  'channel',
  'period',
] as const;
export type FinanceBreakdownDimension =
  (typeof FINANCE_BREAKDOWN_DIMENSIONS)[number];

export const FINANCE_GRANULARITIES = ['day', 'week', 'month'] as const;
export type FinanceGranularity = (typeof FINANCE_GRANULARITIES)[number];

export class QueryFinanceBreakdownDto extends QueryFinanceSummaryDto {
  @ApiPropertyOptional({
    description:
      'What to group by. Default `branch`. `service` and `channel` rows carry sales only (a payment has no service or channel).',
    enum: FINANCE_BREAKDOWN_DIMENSIONS,
    default: 'branch',
  })
  @IsOptional()
  @IsIn(FINANCE_BREAKDOWN_DIMENSIONS)
  dimension?: FinanceBreakdownDimension;

  @ApiPropertyOptional({
    description:
      'Bucket size for `dimension=period`, in clinic-local time: `day` (default), `week` (ISO, Monday) or `month`.',
    enum: FINANCE_GRANULARITIES,
    default: 'day',
  })
  @IsOptional()
  @IsIn(FINANCE_GRANULARITIES)
  granularity?: FinanceGranularity;
}

/** `(asOf?, branchId?)` for the receivables view: receivables as of a clinic-local day (default today). */
export class QueryFinanceReceivablesDto {
  @ApiPropertyOptional({
    description:
      "Filter by branch. Forced to the caller's own branches for a branch-restricted caller.",
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description:
      'Receivables as of this clinic-local day (YYYY-MM-DD, end of day). Default: now.',
    example: '2026-06-30',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'asOf must be YYYY-MM-DD' })
  asOf?: string;
}
