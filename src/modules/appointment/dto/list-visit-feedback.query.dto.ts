import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

import {
  VISIT_FEEDBACK_ANSWERS,
  type VisitFeedbackAnswer,
} from '../../../entities/CRM/VisitFeedback';

/** Filter + pagination for the clinic's private visit feedback (always tenant-scoped). */
export class ListVisitFeedbackQueryDto {
  @ApiPropertyOptional({
    description: 'Only feedback with this answer.',
    enum: VISIT_FEEDBACK_ANSWERS,
    example: 'NEEDS_IMPROVEMENT',
  })
  @IsOptional()
  @IsIn([...VISIT_FEEDBACK_ANSWERS])
  answer?: VisitFeedbackAnswer;

  @ApiPropertyOptional({ minimum: 1, default: 1, example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20, example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
