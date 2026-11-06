import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const TRIAL_FEEDBACK_COMMENT_MAX = 1000;

/**
 * A clinic owner's answer to "how is your free trial going?".
 *
 * There is intentionally no tenant or subscription field: both are resolved
 * server-side from the signed-in session, so a request can never name another
 * clinic's trial. The global ValidationPipe (`whitelist` +
 * `forbidNonWhitelisted`) rejects any other property.
 */
export class SubmitTrialFeedbackDto {
  @ApiProperty({
    description: 'Satisfaction rating, 1 (poor) to 5 (excellent).',
    minimum: 1,
    maximum: 5,
    example: 4,
  })
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiPropertyOptional({
    description:
      'Optional free-text comment. Plain text, never rendered as HTML.',
    maxLength: TRIAL_FEEDBACK_COMMENT_MAX,
  })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsString()
  @MaxLength(TRIAL_FEEDBACK_COMMENT_MAX)
  comment?: string;

  @ApiPropertyOptional({
    description:
      'The trial message the owner answered from. Honoured only when it belongs to the caller’s own trial; otherwise ignored.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  messageId?: string;
}
