import {
  IsBoolean,
  IsDefined,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import { MAX_KNOWLEDGE_TEXT_CHARS } from '../../ai-training-file.service';

/** Manual text knowledge source. */
export class CreateKnowledgeTextDto {
  @ApiProperty({ example: 'Cancellation policy', maxLength: 120 })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title!: string;

  @ApiProperty({
    example: 'Appointments can be cancelled free of charge up to 24 hours before.',
    maxLength: MAX_KNOWLEDGE_TEXT_CHARS,
  })
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_KNOWLEDGE_TEXT_CHARS)
  content!: string;
}

export class UpdateKnowledgeTextDto {
  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title?: string;

  @ApiPropertyOptional({ maxLength: MAX_KNOWLEDGE_TEXT_CHARS })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_KNOWLEDGE_TEXT_CHARS)
  content?: string;
}

/** Clinic template answers (validated field-by-field by the template definition). */
export class SaveKnowledgeTemplateDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: {
      cancellation_policy: 'Free cancellation up to 24 hours before.',
      service_notes: [
        {
          service_id: '2b1f0c4e-8d52-4a53-9d0f-2a1c7e5b9f10',
          service: 'Teeth cleaning',
          notes: 'Please brush before your visit.',
        },
      ],
      faqs: [{ question: 'Is parking available?', answer: 'Yes, free.' }],
    },
  })
  @IsDefined()
  @IsObject()
  answers!: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'Permanently deletes the retained answers from the previous template version.',
  })
  @IsOptional()
  @IsBoolean()
  clearLegacy?: boolean;
}

export class KnowledgeSearchDto {
  @ApiProperty({ example: 'What is your cancellation policy?', maxLength: 500 })
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  query!: string;
}
