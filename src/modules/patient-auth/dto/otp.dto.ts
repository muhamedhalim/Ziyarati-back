import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

/**
 * Spec 022 — patient OTP request/verify bodies (contracts/patient-auth.md). The phone is NOT
 * shape-validated here on purpose: `SmsService.checkRecipient` owns the rule and answers with the
 * contract's 422 `PHONE_INVALID` / `PHONE_NOT_SUPPORTED`, never a generic validation error.
 */
export class RequestOtpDto {
  @ApiProperty({
    description:
      'Mobile number in any common spelling (national `0501234567`, `+966501234567`, `00966…`). Normalised to E.164, default country SA.',
    example: '0501234567',
    maxLength: 32,
  })
  @IsString()
  @MaxLength(32)
  phone!: string;

  @ApiPropertyOptional({
    description:
      'Only `LOGIN` here: sign-in and sign-up are one flow. Phone-change codes are requested through `/patient/account/phone-change/*`.',
    enum: ['LOGIN'],
    default: 'LOGIN',
  })
  @IsOptional()
  @IsIn(['LOGIN'])
  purpose?: 'LOGIN';

  @ApiPropertyOptional({
    description: 'Language of the SMS.',
    enum: ['ar', 'en'],
    default: 'ar',
  })
  @IsOptional()
  @IsIn(['ar', 'en'])
  locale?: 'ar' | 'en';
}

export class VerifyOtpDto {
  @ApiProperty({ description: 'From the request response.', format: 'uuid' })
  @IsString()
  @MaxLength(64)
  challengeId!: string;

  @ApiProperty({ description: 'The 6-digit code.', example: '123456' })
  @IsString()
  @MaxLength(16)
  code!: string;
}

/** Phone change step 2 (`verify-old`). */
export class VerifyChallengeDto extends VerifyOtpDto {}

/** Phone change step 3 (`request-new`). */
export class PhoneChangeRequestNewDto {
  @ApiProperty({ description: 'From `verify-old`.' })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  changeToken!: string;

  @ApiProperty({ description: 'The new mobile number.', example: '0551234567' })
  @IsString()
  @MaxLength(32)
  newPhone!: string;
}

/** Phone change step 4 (`verify-new`). */
export class PhoneChangeVerifyNewDto extends VerifyOtpDto {
  @ApiProperty({ description: 'From `verify-old`.' })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  changeToken!: string;
}
