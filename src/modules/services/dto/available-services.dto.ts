import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Query for the booking-availability selector (`GET /services/available`).
 *
 * Returns active services, optionally narrowed to those a specific staff member
 * is qualified to perform (`staffId` → `staff_services`) and/or a category. This
 * is the preferred selector for Appointment / AI / WhatsApp booking — it answers
 * "what can actually be booked here?" rather than dumping the whole catalog.
 *
 * `branchId` applies the branch catalogue rule (`services/branch-catalog.ts`):
 * a service with branch price rows is listed only at those branches, priced at
 * the branch's row — what the booking write will charge there.
 */
export class AvailableServicesDto {
  @ApiPropertyOptional({ description: 'Restrict to services this staff member can perform.', format: 'uuid' })
  @IsOptional()
  @IsUUID('4')
  staffId?: string;

  @ApiPropertyOptional({ description: 'Only services offered at this branch, priced at its branch price.', format: 'uuid' })
  @IsOptional()
  @IsUUID('4')
  branchId?: string;

  @ApiPropertyOptional({ description: 'Restrict to a single category.', format: 'uuid' })
  @IsOptional()
  @IsUUID('4')
  categoryId?: string;

  @ApiPropertyOptional({ description: 'Partial match on service name.', example: 'hair' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;

  @ApiPropertyOptional({ description: 'Max results to return. Max 200.', example: 50, minimum: 1, maximum: 200, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit: number = 50;
}
