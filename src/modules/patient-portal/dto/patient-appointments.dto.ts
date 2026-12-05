import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { PATIENT_APPOINTMENTS_PAGE_MAX } from '../patient-appointments.service';

/** `GET /patient/appointments` (contracts/patient-portal-api.md §Appointments). */
export class ListPatientAppointmentsQueryDto {
  @ApiPropertyOptional({ enum: ['upcoming', 'past'], default: 'upcoming' })
  @IsOptional()
  @IsIn(['upcoming', 'past'])
  scope?: 'upcoming' | 'past';

  @ApiPropertyOptional({ description: 'Opaque cursor from the previous page.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ default: 20, maximum: PATIENT_APPOINTMENTS_PAGE_MAX })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(PATIENT_APPOINTMENTS_PAGE_MAX)
  limit?: number;
}

/** `POST /patient/appointments/:id/claim`. Without `asDependentId` the record becomes the patient's own. */
export class ClaimPatientAppointmentDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  asDependentId?: string;
}
