import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsUUID } from 'class-validator';

import { MAX_CLINIC_SPECIALTIES } from '../tenant-specialties.service';

/** `PUT /tenants/me/specialties` — the clinic's whole selection (replaces it). */
export class ReplaceTenantSpecialtiesDto {
  @ApiProperty({
    description:
      "Every specialty the clinic is listed under, by id (from GET /tenants/me/specialties). Replaces the current selection; a specialty set by ZiyaraTech stays whatever is sent. `[]` clears the clinic's own choices.",
    type: [String],
    format: 'uuid',
    maxItems: MAX_CLINIC_SPECIALTIES,
  })
  @IsArray()
  @ArrayMaxSize(MAX_CLINIC_SPECIALTIES)
  @IsUUID('all', { each: true })
  specialtyIds!: string[];
}
