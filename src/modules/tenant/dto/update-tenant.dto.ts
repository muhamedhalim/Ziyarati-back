import { ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import {
  IsCommercialRegistrationNumber,
  ValidateIfCrProvided,
} from '../../../common/validators/commercial-registration';
import { CreateTenantDto } from './create-tenant.dto';

/**
 * Profile updates. `slug` is immutable (it identifies the tenant in URLs/login).
 * Approval status and `is_active` are NOT here — they change only through the
 * approval lifecycle endpoints (approve/reject/suspend).
 *
 * `commercialRegistrationNumber` is redeclared: legacy clinics hold values such
 * as "CR-1234" or none, and must still save other settings. A blank / absent
 * value is left unchanged by the service; a non-blank one must be 10 digits.
 */
export class UpdateTenantDto extends PartialType(
  OmitType(CreateTenantDto, ['slug', 'commercialRegistrationNumber'] as const),
) {
  @ApiPropertyOptional({
    description:
      'Commercial registration number: exactly 10 digits (0-9), as a string. Omit or send blank to leave unchanged.',
    example: '1010123456',
    pattern: '^[0-9]{10}$',
  })
  @ValidateIfCrProvided()
  @IsString()
  @IsCommercialRegistrationNumber()
  commercialRegistrationNumber?: string;
}
