import { IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { IsPolicyPassword } from '../../../common/validators/password-policy';

export class ChangePasswordDto {
  @ApiProperty({
    description: 'The user\'s current password. Used as a re-authentication check.',
    example: 'OldStr0ng!Pass',
    format: 'password',
  })
  @IsString()
  @MaxLength(128)
  currentPassword!: string;

  @ApiProperty({
    description: 'The new password to set. Minimum 12 characters with an uppercase letter, a lowercase letter, a number and a special character; no spaces; at most 72 bytes (bcrypt limit).',
    example: 'NewStr0ng!Pass2',
    minLength: 12,
    maxLength: 72,
    format: 'password',
  })
  @IsString()
  @IsPolicyPassword()
  @MaxLength(72)
  newPassword!: string;
}
