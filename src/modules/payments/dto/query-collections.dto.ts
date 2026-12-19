import { IsISO8601, IsOptional, Matches } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import { IsNotBefore } from '../../../common/validators/date-range';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Clinic-local days to total; both inclusive. Neither = today; one = that day. */
export class QueryCollectionsDto {
  @ApiPropertyOptional({
    description: 'First clinic-local day (YYYY-MM-DD), inclusive.',
    example: '2026-12-01',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'from must be YYYY-MM-DD' })
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description:
      'Last clinic-local day (YYYY-MM-DD), inclusive. At most 366 days after `from`.',
    example: '2026-12-31',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'to must be YYYY-MM-DD' })
  @IsISO8601({ strict: true })
  @IsNotBefore('from')
  to?: string;
}
