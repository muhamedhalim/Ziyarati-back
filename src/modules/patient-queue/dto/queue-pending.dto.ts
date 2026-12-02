import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** `GET /queue/pending` — paging only; scope is always derived server-side. */
export class QueryQueuePendingDto {
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** `POST /queue/pending/:appointmentId/cancel` */
export class CancelPendingVisitDto {
  @ApiPropertyOptional({
    description:
      'Cancellation reason, stored by the existing cancellation workflow.',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** `POST /queue/pending/:appointmentId/dismiss` */
export class DismissPendingVisitDto {
  @ApiPropertyOptional({
    description: 'Optional internal note on why the visit was hidden.',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
