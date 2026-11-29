import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';

import { CLAIM_TYPES } from '../../fhir/claim-types';

export class AuthorizationItemDto {
  /** A row of the imported NPHIES service code list. */
  @IsUUID()
  codeId!: string;

  @IsNumber({ maxDecimalPlaces: 4 })
  @IsPositive()
  quantity!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  unitPrice!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @IsPositive()
  factor?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  tax?: number;

  /** YYYY-MM-DD: set for a service already provided. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  servicedStart?: string;
}

export class CreateAuthorizationDto {
  @IsUUID()
  customerId!: string;

  @IsUUID()
  coverageId!: string;

  /** Professional, Dental or Vision. Institutional and Pharmacy are refused. */
  @IsIn([...CLAIM_TYPES])
  claimType!: string;

  @IsOptional()
  @IsUUID()
  branchId?: string;

  /** YYYY-MM-DD, the day of the encounter. Today when omitted. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  serviceDate?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AuthorizationItemDto)
  items!: AuthorizationItemDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  diagnosisCodeIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  practitionerIdentityIds?: string[];
}

export class RestateAuthorizationDto {
  /** ALL the services of the restated authorization, not only the new ones. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AuthorizationItemDto)
  items!: AuthorizationItemDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  diagnosisCodeIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  practitionerIdentityIds?: string[];
}

export class ListAuthorizationsQueryDto {
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z_]{3,24}$/)
  status?: string;
}
