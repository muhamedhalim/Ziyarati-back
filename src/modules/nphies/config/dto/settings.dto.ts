import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/**
 * Bodies of the clinic's NPHIES settings routes (spec 020, T179). The tenant is never a field: it comes from the
 * authenticated tenant context. `production_enabled`, the status and the licence verification are not here, so the global
 * pipe refuses them (whitelist + forbid unknown fields).
 */
export class CreateProviderProfileDto {
  @ApiProperty({ enum: ['simulated', 'oba', 'production'] })
  @IsIn(['simulated', 'oba', 'production'])
  environment!: 'simulated' | 'oba' | 'production';

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  displayName!: string;

  @ApiProperty({
    description: 'The licence identifier system (PENDING OQ-PRV-01).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  licenceSystem!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  licenceValue!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  providerType?: string;

  @ApiPropertyOptional({
    description: 'Set only when licences are per facility.',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}

export class UpdateProviderProfileDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  displayName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  providerType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  claimIdentifierSystem?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  episodeIdentifierSystem?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  invoiceIdentifierSystem?: string;

  @ApiPropertyOptional({
    description: '409 NPHIES_PROFILE_LICENCE_LOCKED once REGISTERED or later.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  licenceSystem?: string;

  @ApiPropertyOptional({
    description: '409 NPHIES_PROFILE_LICENCE_LOCKED once REGISTERED or later.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  licenceValue?: string;
}

export class SetBranchEnabledDto {
  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;
}

export class ListByProfileQuery {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  providerProfileId?: string;
}

export class RequiredProfileQuery {
  @ApiProperty()
  @IsUUID()
  providerProfileId!: string;
}

export class LinkTenantPayerDto {
  @ApiProperty()
  @IsUUID()
  providerProfileId!: string;

  @ApiProperty({ description: 'A payer of the platform registry.' })
  @IsUUID()
  payerId!: string;

  @ApiPropertyOptional({ description: 'Free text. No contract document.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  contractReference?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ListCodeMappingsQuery {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  serviceId?: string;
}

export class MapCodeDto {
  @ApiProperty()
  @IsUUID()
  serviceId!: string;

  @ApiProperty({ enum: ['PROFESSIONAL', 'DENTAL', 'VISION'] })
  @IsIn(['PROFESSIONAL', 'DENTAL', 'VISION'])
  claimType!: 'PROFESSIONAL' | 'DENTAL' | 'VISION';

  @ApiProperty({ description: 'The imported code list the code belongs to.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  codeSystemUri!: string;

  @ApiProperty({ description: 'Only a code of an imported list is accepted.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  code!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  internalCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString({ strict: true })
  validFrom?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString({ strict: true })
  validTo?: string;
}

export class PayerValidationDto {
  @ApiProperty()
  @IsUUID()
  payerId!: string;
}
