import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsUUID,
} from 'class-validator';

/**
 * Select / deselect categories for the caller's clinic.
 *
 * "Selected" is the clinic's own choice from the specialty directory and is
 * stored as the category's `is_active` flag: a selected category is offered in
 * the service form and (when main) listed on the Marketplace; an unselected one
 * stays in the clinic's list, untouched, for a later selection.
 *
 * Tenant is NEVER taken from input — it comes from TenantContext.
 */
export class SetCategorySelectionDto {
  @ApiProperty({
    description:
      'Category ids of THIS clinic (main or sub). Any id outside the clinic fails the whole request with 404.',
    type: [String],
    format: 'uuid',
    maxItems: 300,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  ids!: string[];

  @ApiProperty({
    description:
      'true = select, false = deselect. Selecting a subcategory also selects its main category; deselecting a main category also deselects its subcategories.',
  })
  @IsBoolean()
  selected!: boolean;
}
