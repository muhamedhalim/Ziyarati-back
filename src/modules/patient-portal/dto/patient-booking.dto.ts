import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

/**
 * Who the appointment is for (contract `public-booking-v2.md` §2): the patient, or one of their
 * family members (`DEPENDENT` with that dependant's id; anyone else's id is a 404).
 */
export class BookingSubjectDto {
  @ApiProperty({ enum: ['SELF', 'DEPENDENT'] })
  @IsIn(['SELF', 'DEPENDENT'])
  type!: 'SELF' | 'DEPENDENT';

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Required when type is DEPENDENT.',
  })
  @ValidateIf((o: BookingSubjectDto) => o.type === 'DEPENDENT')
  @IsUUID()
  dependentId?: string;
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
      'Required only when booking for yourself and the account has no name yet; stored on the account on success.',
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
