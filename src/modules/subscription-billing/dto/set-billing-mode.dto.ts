import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';

import { BillingMode } from '../platform-billing.constants';

/**
 * Billing-mode switch body (super-admin only). The platform is locked to PAID:
 * `free` still validates here so the caller gets the explicit 409
 * (`billingModeLocked`) rather than a generic 400.
 */
export class SetBillingModeDto {
  @ApiProperty({
    enum: BillingMode,
    description:
      'Only `paid` is accepted: the platform is PAID-only and `free` is refused with 409.',
    example: BillingMode.PAID,
  })
  @IsEnum(BillingMode)
  mode!: BillingMode;
}
