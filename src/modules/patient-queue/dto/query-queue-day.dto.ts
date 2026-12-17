import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsOptional, IsUUID, Matches } from 'class-validator';

/**
 * `GET /queue/day` — the branch's appointment-derived daily board. `date` is a
 * strict calendar date (never a datetime) interpreted in the BRANCH's timezone.
 */
export class QueryQueueDayDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  branchId!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Ignored for a caller scoped to their own appointments.',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description:
      "Branch-local day (YYYY-MM-DD). Defaults to the branch's today.",
    example: '2026-11-11',
  })
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'date must be YYYY-MM-DD',
  })
  // The pattern alone admits 2026-02-31, which Postgres refuses as a `date`.
  @IsISO8601({ strict: true }, { message: 'date must be a real calendar date' })
  date?: string;
}
