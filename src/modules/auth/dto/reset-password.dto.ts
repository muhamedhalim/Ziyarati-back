import { IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { IsPolicyPassword } from '../../../common/validators/password-policy';

export class ResetPasswordDto {
  @ApiProperty({
    description:
      'The one-time reset token delivered to the user (e.g. via email or WhatsApp). Consumed on use — cannot be reused.',
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  })
  /** The raw reset token delivered to the user (e.g. via email). */
  @IsString()
  @MaxLength(512)
  token!: string;

  @ApiProperty({
    description: 'The new password to set. Minimum 12 characters with an uppercase letter, a lowercase letter, a number and a special character; no spaces; at most 72 bytes (bcrypt limit).',
    example: 'NewStr0ng!Pass',
    minLength: 12,
    maxLength: 72,
    format: 'password',
  })
  @IsString()
  @IsPolicyPassword()
  @MaxLength(72)
  newPassword!: string;
}
