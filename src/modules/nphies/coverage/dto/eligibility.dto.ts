import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
} from 'class-validator';

import { ELIGIBILITY_PURPOSES } from '../../fhir/builders/eligibility-request.builder';
import type { EligibilityPurpose } from '../../fhir/builders/eligibility-request.builder';

export class StartEligibilityDto {
  @IsUUID()
  customerId!: string;

  /** Required for validation and benefits; not allowed for discovery. */
  @IsOptional()
  @IsUUID()
  coverageId?: string;

  /** Required for discovery (there is no coverage to take it from). */
  @IsOptional()
  @IsUUID()
  payerId?: string;

  @IsIn([...ELIGIBILITY_PURPOSES])
  purpose!: EligibilityPurpose;

  /** YYYY-MM-DD. Today when omitted. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  serviceDate?: string;

  @IsOptional()
  @IsUUID()
  branchId?: string;
}

export class ManualVerificationDto {
  /** A reference to where the coverage was verified (a call or portal reference). Printable, no line break. */
  @IsString()
  @Length(1, 120)
  @Matches(/^\P{Cc}+$/u, {
    message: 'reference must not contain control characters',
  })
  reference!: string;
}
