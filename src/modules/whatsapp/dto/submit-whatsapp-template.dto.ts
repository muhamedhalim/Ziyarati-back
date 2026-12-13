import { IsOptional, IsUUID } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Optional guard for `POST /whatsapp/templates/:id/submit`: the WhatsApp
 * account whose WABA the clinic is looking at when it presses "Submit".
 * Meta approves per WABA, so when the draft's copy belongs to another WABA the
 * call is refused (409 `SUBMIT_WABA_MISMATCH`) instead of submitting it elsewhere.
 */
export class SubmitWhatsappTemplateDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "Account whose WABA the template must be submitted to (re-validated against the caller's tenant). Omitted = the draft's own account, else the default one.",
  })
  @IsOptional()
  @IsUUID()
  accountId?: string;
}
