import { IsOptional, IsUUID } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Which WABA's copy of a library entry takes the newer catalog revision. */
export class ApplyLibraryUpdateDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "Account whose WABA copy is updated (re-validated against the caller's tenant). Omitted = the default connected account.",
  })
  @IsOptional()
  @IsUUID()
  accountId?: string;
}
