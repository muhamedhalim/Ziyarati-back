import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

/**
 * Body of `POST /nphies/credentials` (spec 020, T065). The tenant is never a field: it comes from the
 * authenticated tenant context. Secret fields are never echoed, logged or stored in plaintext.
 */
export class UploadCredentialDto {
  @ApiProperty({
    description:
      'The provider profile (of this clinic) the certificate belongs to.',
  })
  @IsUUID()
  providerProfileId!: string;

  @ApiPropertyOptional({
    description:
      'The client certificate in PEM, leaf first, then any chain certificates. Required with privateKeyPem unless pkcs12Base64 is sent.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64 * 1024)
  certificatePem?: string;

  @ApiPropertyOptional({
    description:
      'The private key in PEM. Encrypted at rest and never returned. Required with certificatePem unless pkcs12Base64 is sent.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(16 * 1024)
  privateKeyPem?: string;

  @ApiPropertyOptional({
    description:
      'A PKCS#12 (.p12 / .pfx) container, base64, INSTEAD of the PEM pair. RSA keys only. Its password goes in passphrase. Never stored or returned as received.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(Math.ceil((64 * 1024 * 4) / 3) + 8)
  @Matches(/^[A-Za-z0-9+/]+={0,2}$/, {
    message: 'pkcs12Base64 must be base64',
  })
  pkcs12Base64?: string;

  @ApiPropertyOptional({
    description:
      'Only if the PEM key is encrypted, or as the PKCS#12 password. Used once, then discarded.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  passphrase?: string;
}

/** Body of the revoke routes (T068). */
export class RevokeCredentialDto {
  @ApiProperty({
    description: 'A reason code, e.g. KEY_COMPROMISE. Not free text.',
    example: 'KEY_COMPROMISE',
  })
  @IsString()
  @Matches(/^[A-Z0-9_]{2,64}$/, {
    message: 'reason must be a code: A-Z, 0-9 and underscore',
  })
  reason!: string;
}
