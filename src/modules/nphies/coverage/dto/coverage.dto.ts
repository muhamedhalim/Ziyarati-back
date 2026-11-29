import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
} from 'class-validator';

/** A calendar date, YYYY-MM-DD (the column is `date`). */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class CreateCoverageDto {
  @IsUUID()
  payerId!: string;

  /** The member id as printed on the card. Encrypted at rest; never returned in full. */
  @IsString()
  @Length(1, 64)
  memberId!: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  policyNumber?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  classCode?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  network?: string;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  relationshipToSubscriber?: string;

  @IsOptional()
  @IsUUID()
  subscriberCustomerId?: string;

  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY)
  periodStart?: string;

  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY)
  periodEnd?: string;
}

/**
 * A manual edit. `status` can only be set to INACTIVE or UNVERIFIED: ACTIVE comes from a completed eligibility check
 * and never from a typed value. Changing the payer or the member id resets the coverage to UNVERIFIED.
 */
export class UpdateCoverageDto {
  @IsOptional()
  @IsUUID()
  payerId?: string;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  memberId?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  policyNumber?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  classCode?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  network?: string;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  relationshipToSubscriber?: string;

  @IsOptional()
  @IsUUID()
  subscriberCustomerId?: string;

  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY)
  periodStart?: string;

  @IsOptional()
  @IsDateString()
  @Matches(DATE_ONLY)
  periodEnd?: string;

  @IsOptional()
  @IsIn(['INACTIVE', 'UNVERIFIED'])
  status?: 'INACTIVE' | 'UNVERIFIED';
}
