import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { ValidOptionalPhone } from '../../../common/validators/phone';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsPolicyPassword } from '../../../common/validators/password-policy';
import { IsCommercialRegistrationNumber } from '../../../common/validators/commercial-registration';

/**
 * Public clinic-onboarding payload. Creates a NEW tenant (clinic) and its
 * first user, who becomes the `owner`. Commercial registration is mandatory
 * for onboarding per the business rules.
 */
export class RegisterOwnerDto {
  // ── Owner identity ────────────────────────────────────────────────────

  @ApiProperty({
    description: 'Email address of the clinic owner. Used as the login identifier.',
    example: 'owner@al-noor.com',
    format: 'email',
    maxLength: 255,
  })
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @ApiProperty({
    description: 'Account password. Minimum 12 characters with an uppercase letter, a lowercase letter, a number and a special character; no spaces; at most 72 bytes (bcrypt limit).',
    example: 'Str0ng!Pass',
    minLength: 12,
    maxLength: 72,
    format: 'password',
  })
  @IsString()
  @IsPolicyPassword()
  @MaxLength(72)
  password!: string;

  @ApiProperty({
    description: 'Full display name of the clinic owner.',
    example: 'Dr. Ahmed Hassan',
    maxLength: 255,
  })
  @IsString()
  @MaxLength(255)
  fullName!: string;

  @ApiPropertyOptional({
    description: 'Mobile / contact phone number (international format recommended).',
    example: '+966501234567',
    maxLength: 20,
  })
  @IsOptional()
  @ValidOptionalPhone()
  phone?: string;

  // ── Clinic (tenant) details ───────────────────────────────────────────

  @ApiProperty({
    description: 'Display name of the clinic.',
    example: 'Al-Noor Medical Clinic',
    maxLength: 255,
  })
  @IsString()
  @MaxLength(255)
  clinicName!: string;

  @ApiProperty({
    description:
      'URL-safe slug that uniquely identifies the clinic platform-wide. Used in the `tenantSlug` login field. **Immutable after creation.** Must be lowercase alphanumeric with dashes.',
    example: 'al-noor-clinic',
    maxLength: 100,
    pattern: '^[a-z0-9-]+$',
  })
  @IsString()
  @MaxLength(100)
  @Matches(/^[a-z0-9-]+$/, {
    message: 'slug must be lowercase alphanumeric with dashes',
  })
  slug!: string;

  @ApiProperty({
    description: 'Official commercial registration number: exactly 10 digits (0-9), sent as a string so leading zeros are kept. Required for compliance.',
    example: '1010123456',
    minLength: 10,
    maxLength: 10,
    pattern: '^[0-9]{10}$',
  })
  @IsString()
  @IsCommercialRegistrationNumber()
  commercialRegistrationNumber!: string;

  @ApiPropertyOptional({
    description:
      'The locale the owner was registering from (CAP-I18N). Persisted as the new user\'s locale preference and used for the welcome email; omitted falls back to the platform default.',
    example: 'ar',
    enum: ['en', 'ar'],
  })
  @IsOptional()
  @IsIn(['en', 'ar'])
  locale?: string;
}
