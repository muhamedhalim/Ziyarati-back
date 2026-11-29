import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Poll and STALLED DTOs (spec 020, T144, T150). No tenant, environment or filter field: a manual check uses the defaults. */
export class ManualPollDto {
  /** The clinic's provider profile to check; omitted = every profile of the clinic. */
  @IsOptional()
  @IsUUID()
  providerProfileId?: string;
}

export class StalledNoteDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  note!: string;
}

export class StalledParamDto {
  @IsIn(['CLAIM', 'AUTHORIZATION'])
  aboutType!: 'CLAIM' | 'AUTHORIZATION';
}
