import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ValidOptionalPhone } from '../../../common/validators/phone';

/**
 * Most library entries one request may name: the whole catalog (50 families ×
 * Arabic + English). Meta's own cap is 100 template creations per WABA per
 * hour, so a full-catalog submit can hit it; the batch then stops submitting
 * (see `WhatsappTemplateLibraryService.bulk`) instead of hammering Meta.
 */
export const LIBRARY_BULK_MAX = 100;

/**
 * Adopt several library entries at once, onto ONE WhatsApp account's WABA,
 * and optionally submit each new draft to Meta.
 *
 * `submit: false` (the default) touches nothing at Meta: it only creates the
 * clinic's local drafts. `submit: true` is the clinic owner's explicit request
 * to send every listed draft for Meta's review.
 */
export class BulkLibraryTemplatesDto {
  @ApiProperty({
    type: [String],
    example: ['appointment_confirmation_ar', 'appointment_confirmation_en'],
    description: `Library entry keys (1–${LIBRARY_BULK_MAX}, no duplicates).`,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(LIBRARY_BULK_MAX)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  keys!: string[];

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "WhatsApp account (and so WABA) the templates are for. Must belong to the caller's tenant. Omitted = the tenant's default connected account.",
  })
  @IsOptional()
  @IsUUID()
  accountId?: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'Also submit each adopted draft to Meta for review. Already-submitted copies are left alone.',
  })
  @IsOptional()
  @IsBoolean()
  submit?: boolean;

  @ApiPropertyOptional({
    example: '+966501234567',
    description:
      "Clinic phone for call buttons. Omitted = the clinic's contact phone, then the WhatsApp number.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @ValidOptionalPhone()
  phoneNumber?: string;

  @ApiPropertyOptional({
    example: 'https://clinic.example.com/offers',
    description:
      'Link for offer buttons. https only. Without it, offer templates stay drafts that need setup.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @Matches(/^https:\/\/[^\s{}]+$/i, {
    message: 'offerUrl must be an https:// link',
  })
  offerUrl?: string;
}
