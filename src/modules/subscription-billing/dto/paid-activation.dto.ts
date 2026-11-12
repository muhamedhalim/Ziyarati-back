import { ApiProperty } from '@nestjs/swagger';
import { Equals, IsInt, Min } from 'class-validator';

import { AdminReasonDto } from './admin-subscription.dto';
import { PAID_ACTIVATION_CONFIRMATION } from '../paid-activation.service';

/** Body of `POST /platform/billing/paid-activation`. */
export class ActivatePaidDto extends AdminReasonDto {
  @ApiProperty({
    minimum: 0,
    description:
      '`clinics.needingWindow` exactly as the readiness report showed it. The activation refuses to run when the figure has moved since.',
  })
  @IsInt()
  @Min(0)
  expectedClinics!: number;

  @ApiProperty({
    enum: [PAID_ACTIVATION_CONFIRMATION],
    description: 'Must be the literal phrase, to make the switch deliberate.',
  })
  @Equals(PAID_ACTIVATION_CONFIRMATION)
  confirm!: string;
}
