import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/**
 * Create a service category for the caller's tenant.
 *
 * Tenant is NEVER taken from input — it comes from TenantContext. `name` is
 * unique per tenant AND parent (enforced in the service layer for a friendly
 * 409), so the same subcategory name may exist under two main categories.
 */
export class CreateServiceCategoryDto {
  @ApiProperty({ description: 'Category name (unique among its siblings).', example: 'Hair' })
  @IsString()
  @MaxLength(255)
  name!: string;

  @ApiPropertyOptional({ description: 'Optional description.', example: 'All hair-related services' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiPropertyOptional({ description: 'Whether the category is active.', example: true, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    description:
      'Parent MAIN category of this clinic. Omit / null for a main category; set it to create a subcategory. Two levels max.',
    format: 'uuid',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  parentId?: string | null;
}
