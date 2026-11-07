import { ApiPropertyOptional } from '@nestjs/swagger';
import { ValidOptionalPhone } from '../../../common/validators/phone';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { MEDIUM_TEXT_MAX } from '../../../common/validators/limits';

/**
 * Upsert the customer's 1:1 profile (extended demographic / clinical info).
 * All fields optional — only provided fields are written.
 */
export class UpdateCustomerProfileDto {
  @ApiPropertyOptional({ description: 'Medical history (free text).' })
  @IsOptional()
  @IsString()
  @MaxLength(MEDIUM_TEXT_MAX)
  medical_history?: string;

  @ApiPropertyOptional({ description: 'Known allergies (free text).' })
  @IsOptional()
  @IsString()
  @MaxLength(MEDIUM_TEXT_MAX)
  allergies?: string;

  @ApiPropertyOptional({ description: 'Blood type.', example: 'O+' })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  blood_type?: string;

  @ApiPropertyOptional({ description: 'Emergency contact name.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  emergency_contact_name?: string;

  @ApiPropertyOptional({ description: 'Emergency contact phone.' })
  @IsOptional()
  @ValidOptionalPhone()
  emergency_contact_phone?: string;

  @ApiPropertyOptional({ description: 'Internal profile notes (free text).' })
  @IsOptional()
  @IsString()
  @MaxLength(MEDIUM_TEXT_MAX)
  notes?: string;
}
