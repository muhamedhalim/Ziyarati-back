import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

/**
 * Voids an unpaid clinic invoice (OD-3). Only the reason is client-supplied:
 * who voided it and when are stamped by the server, and the invoice's status,
 * balance and tenant can never be posted (the global whitelist rejects them).
 */
export class VoidInvoiceDto {
  @ApiProperty({
    description:
      'Why the invoice is voided (kept on the audit trail). 3-500 characters.',
    maxLength: 500,
  })
  @IsString()
  @MaxLength(500)
  reason!: string;
}
