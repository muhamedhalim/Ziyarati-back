import { Transform } from 'class-transformer';
import { IsDateString, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Records a block of time off for a staff member (vacation / sick leave /
 * manual admin entry).
 *
 * ⚠️ Schema note: the finalized `staff_time_off` table has only
 * `start_date / end_date / reason` — it has NO `status` or `approved_by`
 * columns. Per the "do not change the schema" constraint, a persisted row is
 * therefore treated as an EFFECTIVE (approved) absence; a pending→approved
 * workflow would require a migration and is intentionally out of scope here.
 */
export class CreateTimeOffDto {
  @ApiProperty({
    description: 'First day of the absence (inclusive). `YYYY-MM-DD`.',
    example: '2026-07-01',
    format: 'date',
  })
  @IsDateString()
  startDate!: string;

  @ApiProperty({
    description: 'Last day of the absence (inclusive). `YYYY-MM-DD`. Must be ≥ startDate.',
    example: '2026-07-10',
    format: 'date',
  })
  @IsDateString()
  endDate!: string;

  @ApiProperty({
    description:
      'Reason / type of leave (e.g. "Annual vacation", "Sick leave"). Required; whitespace-only is rejected.',
    example: 'Annual vacation',
    minLength: 1,
    maxLength: 1000,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'reason is required' })
  @MaxLength(1000)
  reason!: string;
}
