import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/** Owners buy a whole admin-defined package — never a free quantity, never a price. */
export class PreviewResourcePurchaseDto {
  @ApiProperty({ description: 'The add-on package to buy (from GET /resource-catalog).', format: 'uuid' })
  @IsUUID()
  packageId!: string;
}
