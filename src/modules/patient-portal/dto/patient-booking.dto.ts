import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * Who the appointment is for. Spec 022 contract `public-booking-v2.md` §2 also defines
 * `{ type: 'DEPENDENT', dependentId }`; that subject arrives with the family-members behaviour
 * (T052), so only `SELF` is accepted until then.
 */
export class BookingSubjectDto {
  @ApiProperty({ enum: ['SELF'] })
  @IsIn(['SELF'])
  type!: 'SELF';
}

/**
 * `POST /patient/bookings/confirm`. No clinic, branch, service, doctor, time or price — they all
 * come from the server-side booking selection. Name and phone come from the patient account.
 */
export class PatientConfirmBookingDto {
  @ApiProperty({ type: BookingSubjectDto })
  @ValidateNested()
  @Type(() => BookingSubjectDto)
  subject!: BookingSubjectDto;

  @ApiPropertyOptional({
    maxLength: 200,
    description:
      'Required only when the account has no name yet; stored on the account on success.',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  fullName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  hasInsurance?: boolean;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
