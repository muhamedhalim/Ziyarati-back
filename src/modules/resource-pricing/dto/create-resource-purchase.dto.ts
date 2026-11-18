import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/**
 * Takes NO price and NO quantity (plan §13/§19, 2026-11-18 packages) — both are
 * read server-side from the admin-defined package and snapshotted onto the
 * purchase. `idempotencyKey` is CLIENT-generated (`crypto.randomUUID()`,
 * regenerated only after a terminal outcome).
 */
export class CreateResourcePurchaseDto {
  @ApiProperty({ description: 'The add-on package to buy (from GET /resource-catalog).', format: 'uuid' })
  @IsUUID()
  packageId!: string;

  @ApiProperty({
    description:
      'Client-generated UUIDv4, one per purchase ATTEMPT. A double-click with the SAME key returns the same purchase; a new attempt uses a new key.',
  })
  @IsUUID('4')
  idempotencyKey!: string;
}
