import { IsOptional, IsUUID } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Optional branch filter for the dashboard sales summary (today / week / month are computed server-side). */
export class QuerySalesSummaryDto {
  @ApiPropertyOptional({
    description:
      "Filter by branch. Forced to the caller's own branch for a branch-restricted caller.",
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}
