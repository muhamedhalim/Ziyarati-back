import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

/** `GET /subscriptions/plan-fit` — which plan to measure the clinic against. */
export class PlanFitQueryDto {
  @ApiPropertyOptional({
    description: "The plan to check. Omitted: the clinic's current plan.",
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  planId?: string;
}
