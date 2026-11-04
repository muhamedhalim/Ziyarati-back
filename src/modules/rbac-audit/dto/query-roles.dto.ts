import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export const ROLE_SCOPE_FILTERS = ['all', 'platform', 'tenant'] as const;
export type RoleScopeFilter = (typeof ROLE_SCOPE_FILTERS)[number];

/**
 * Filters for the platform roles list. Tenants' per-employee custom roles all
 * live in the same table, so the list is searchable, scope-filterable and
 * capped — it can no longer grow with the customer base.
 */
export class QueryRolesDto {
  @ApiPropertyOptional({
    description: 'Match on role name or slug.',
    example: 'doctor',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @ApiPropertyOptional({
    enum: ROLE_SCOPE_FILTERS,
    default: 'all',
    description:
      'platform = global/system roles, tenant = clinic custom roles.',
  })
  @IsOptional()
  @IsIn(ROLE_SCOPE_FILTERS as unknown as string[])
  scope: RoleScopeFilter = 'all';

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit: number = 100;
}
