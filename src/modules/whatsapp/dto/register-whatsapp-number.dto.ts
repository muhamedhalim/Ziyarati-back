import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

export class RegisterWhatsappNumberDto {
  @ApiPropertyOptional({
    description:
      "The number's EXISTING 6-digit two-step verification PIN. Omit unless Meta asked for it; the platform generates one otherwise. Write-only.",
    writeOnly: true,
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{6}$/, { message: 'pin must be exactly 6 digits' })
  pin?: string;
}
