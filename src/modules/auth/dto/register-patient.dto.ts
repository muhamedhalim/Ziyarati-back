import {
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { ValidOptionalPhone } from '../../../common/validators/phone';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsPolicyPassword } from '../../../common/validators/password-policy';

/**
 * Public B2C patient signup. No tenant, no role — patients are independent of
 * the SaaS tenant/RBAC model.
 */
export class RegisterPatientDto {
  @ApiProperty({
    description: 'Email address for the patient account. Must be globally unique across all patients.',
    example: 'patient@example.com',
    format: 'email',
    maxLength: 255,
  })
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty({
    description: 'Account password. Minimum 12 characters with an uppercase letter, a lowercase letter, a number and a special character; no spaces; at most 72 bytes (bcrypt limit).',
    example: 'MySecret123!',
    minLength: 12,
    maxLength: 72,
    format: 'password',
  })
  @IsString()
  @IsPolicyPassword()
  @MaxLength(72)
  password!: string;

  @ApiProperty({
    description: 'Full name of the patient.',
    example: 'Mohammed Al-Rashid',
    maxLength: 255,
  })
  @IsString()
  @MaxLength(255)
  fullName!: string;

  @ApiPropertyOptional({
    description: 'Mobile phone number (international format recommended). Used for WhatsApp appointment notifications.',
    example: '+966509998877',
    maxLength: 20,
  })
  @IsOptional()
  @ValidOptionalPhone()
  phone?: string;
}
