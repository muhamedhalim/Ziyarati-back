import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { BULK_IDS_MAX } from '../../../common/validators/limits';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Customer search (tenant-scoped). `q` matches name / email / phone / national
 * ID with safe, parameterized partial matching; `tagIds` further filters to
 * customers holding any of the given tags.
 */
export class SearchCustomersDto {
  @ApiPropertyOptional({ description: 'Search term — matches name, email, phone or national ID (partial).', example: 'sara' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  q?: string;

  @ApiPropertyOptional({
    description: 'Filter to customers having ANY of these tag ids.',
    type: [String],
    format: 'uuid',
  })
  @IsOptional()
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsUUID('all', { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  tagIds?: string[];

  @ApiPropertyOptional({ description: 'Filter by active flag.', example: true })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ description: 'Page number (1-based).', example: 1, minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ description: 'Results per page. Max 100.', example: 20, minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
