import { IsISO8601, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotBefore } from '../../../common/validators/date-range';

/** UTC window for `GET /platform/ai-monitoring/reconciliation`. */
export class AiReconciliationQueryDto {
  @ApiPropertyOptional({
    description:
      'Window start (inclusive), ISO-8601. Defaults to the first day of the current UTC month.',
    example: '2026-12-01T00:00:00Z',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({
    description: 'Window end (exclusive), ISO-8601. Defaults to now.',
    example: '2026-12-14T00:00:00Z',
  })
  @IsOptional()
  @IsISO8601()
  @IsNotBefore('from')
  to?: string;
}
