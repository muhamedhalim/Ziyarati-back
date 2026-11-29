import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  ValidateNested,
} from 'class-validator';

import { CLAIM_TYPES } from '../../fhir/claim-types';

/**
 * Claim DTOs (spec 020, T121). They carry NO tenant, NO environment, NO status, NO amount and NO patient-share or
 * attestation field (decision D-PS-01, T122): the money comes from the appointment, the share from recorded payments, and
 * the environment and tenant from the session.
 */

export class ClaimAccidentDto {
  /** WPA = work-related, MVA = road traffic accident (V2.7 §6.3.12). */
  @IsIn(['WPA', 'MVA'])
  type!: 'WPA' | 'MVA';

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date!: string;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;

export class ClaimEmergencyDto {
  /** `YYYY-MM-DDTHH:mm[:ss]` plus a time zone. Minutes are required; seconds default to zero (V2.7 §9.19). */
  @IsString()
  @Matches(INSTANT)
  encounterStart!: string;

  @IsString()
  @Matches(INSTANT)
  triageDate!: string;

  @IsString()
  @Matches(INSTANT)
  emergencyServiceStart!: string;
}

export class CreateClaimDto {
  @IsUUID()
  appointmentId!: string;

  @IsUUID()
  coverageId!: string;

  /** Professional, Dental or Vision. Institutional and Pharmacy are refused. */
  @IsIn([...CLAIM_TYPES])
  claimType!: string;

  /** A subset of the appointment's services; every service when omitted. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  appointmentServiceIds?: string[];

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

  /** Prior authorizations this claim cites (`Claim.insurance.preAuthRef[]`). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  authorizationIds?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ClaimAccidentDto)
  accident?: ClaimAccidentDto;

  /** Decision D-EMER-01: Professional only; no coded emergency field is accepted. */
  @IsOptional()
  @ValidateNested()
  @Type(() => ClaimEmergencyDto)
  emergency?: ClaimEmergencyDto;
}

export class FollowUpClaimDto {
  /** The services added after the original claim. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  appointmentServiceIds!: string[];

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

export class ListClaimsQueryDto {
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @IsUUID()
  appointmentId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z_]{3,24}$/)
  status?: string;
}
