import { Transform } from 'class-transformer';
import { IsBoolean, IsISO8601, IsOptional } from 'class-validator';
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

  @ApiPropertyOptional({
    description:
      "Also fetch the provider's usage report for the same UTC days and compare line by line. Read-only; needs OPENAI_ADMIN_KEY.",
    example: false,
  })
  @IsOptional()
  // From the raw query object: implicit conversion would turn "false" into true.
  @Transform(({ obj }: { obj: Record<string, unknown> }) =>
    [true, 'true', '1'].includes(obj.compareProvider as string),
  )
  @IsBoolean()
  compareProvider?: boolean;
}
