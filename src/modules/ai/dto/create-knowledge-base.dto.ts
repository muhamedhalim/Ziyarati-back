import { IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { LONG_TEXT_MAX } from '../../../common/validators/limits';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Creates a knowledge-base chunk for an agent (the entity stores content per
 * agent; there is no separate KB container). Tenant + agent validated server-side.
 */
export class CreateKnowledgeBaseDto {
  @ApiPropertyOptional({
    description:
      "Owning agent (tenant-scoped). Agents are Admin-managed platform config — omit this and the tenant's own default agent is resolved server-side.",
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  agentId?: string;

  @ApiProperty({ description: 'Knowledge content (text chunk).', example: 'Our clinic is open Sun–Thu, 9am–9pm.' })
  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT_MAX)
  content!: string;

  @ApiPropertyOptional({ description: 'Origin type, e.g. `training_file`, `manual`, `faq`.', example: 'manual', maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  sourceType?: string;

  @ApiPropertyOptional({ description: 'Origin id (e.g. training file UUID).', format: 'uuid' })
  @IsOptional()
  @IsUUID()
  sourceId?: string;
}
