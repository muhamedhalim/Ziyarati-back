import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/** Permanently delete a subscription plan (super admin only; MFA step-up). */
export class DeletePlanDto {
  @ApiProperty({
    minLength: 5,
    maxLength: 500,
    description: 'Why the plan is being deleted — stored in the audit trail.',
  })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;

  @ApiProperty({
    maxLength: 120,
    description:
      'The plan name, typed back by the admin. A mismatch is refused (422).',
  })
  @IsString()
  @MaxLength(120)
  confirmName!: string;
}
