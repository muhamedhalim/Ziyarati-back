import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/**
 * Body of `POST /platform/nphies/provider-profiles/:id/verify-licence` (spec 020, T046, OD-07).
 * A platform reviewer records the verification of a healthcare-facility licence issued by the competent
 * Saudi authority. Nothing here is verified automatically: no government-registry check is claimed.
 */
export class VerifyLicenceDto {
  @ApiProperty({
    description:
      'The licence identifier as seen on the licence. Must equal the profile licence value.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  licenceValue!: string;

  @ApiProperty({
    description: 'The competent Saudi authority that issued the licence.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  issuingAuthority!: string;

  @ApiProperty({ description: 'The facility name as written on the licence.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  facilityName!: string;

  @ApiProperty({ description: 'First valid day, ISO date (YYYY-MM-DD).' })
  @IsDateString({ strict: true })
  validFrom!: string;

  @ApiProperty({ description: 'Last valid day, ISO date (YYYY-MM-DD).' })
  @IsDateString({ strict: true })
  validUntil!: string;

  @ApiProperty({
    description:
      'Reference to the evidence the reviewer examined (a file or ticket id). Never the document itself.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  evidenceRef!: string;
}

/** Body of `POST /platform/nphies/provider-profiles/:id/licence-change` (spec 020, T046, R-36). */
export class ChangeLicenceDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  licenceSystem!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  licenceValue!: string;

  @ApiPropertyOptional({
    description:
      'The branch the profile belongs to after the change; null makes it a clinic-level profile. Omit to keep the branch.',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  branchId?: string | null;

  @ApiProperty({
    description: 'A reason code (no free text with personal data).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  reason!: string;

  @ApiProperty({ description: 'Reference to the supporting evidence.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  evidenceRef!: string;
}
