import { ApiProperty, OmitType } from '@nestjs/swagger';
import { ValidNationalId } from '../../../common/validators/national-id';
import { CreateCustomerDto } from './create-customer.dto';

/**
 * Body of `POST /crm/customers` (the clinic's New customer form): the shared
 * create rules, with the ID number required.
 *
 * Kept separate from `CreateCustomerDto`, where the ID stays optional for the
 * callers that cannot always supply one — Excel import, the integration API,
 * public/AI booking — and so that `UpdateCustomerDto` is unaffected.
 */
export class CreateClinicCustomerDto extends OmitType(CreateCustomerDto, [
  'national_id',
] as const) {
  @ApiProperty({
    description:
      "Client ID/identity number (unique among this tenant's live customers). Required, exactly 10 digits.",
    example: '1234567890',
  })
  @ValidNationalId()
  national_id!: string;
}
