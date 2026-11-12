import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import {
  TRIAL_MESSAGE_STAGE,
  TRIAL_MESSAGE_STATUS,
  type TrialMessageStage,
  type TrialMessageStatus,
} from '../../../entities/SaaS-Core/TrialEngagementMessage';

/** PLAN = a `subscriptions` TRIAL row; CLINIC = the automatic `tenants.trial_*` window. */
export const TRIAL_KINDS = ['PLAN', 'CLINIC'] as const;
export type TrialKind = (typeof TRIAL_KINDS)[number];

/** Every value `trial_engagement_messages.email_status` / `in_app_status` can hold. */
export const TRIAL_EMAIL_STATUSES = [
  'PENDING',
  'QUEUED',
  'SENT',
  'FAILED',
  'BOUNCED',
  'COMPLAINED',
  'SKIPPED_NO_ADDRESS',
  'SKIPPED_INVALID',
  'SKIPPED_SUPPRESSED',
  'SKIPPED_OPTED_OUT',
];
export const TRIAL_IN_APP_STATUSES = [
  'PENDING',
  'CREATED',
  'DUPLICATE',
  'NO_RECIPIENT',
  'MUTED',
  'FAILED',
];

/**
 * Platform-admin paging for `GET /platform/billing/trial-engagement`. Every
 * field is server-validated; the client can narrow what it sees, never
 * influence the computation (days left and the next scheduled message come
 * from the same pure schedule module the sweep uses).
 */
export class ListTrialEngagementQueryDto {
  @ApiPropertyOptional({
    description: 'Case-insensitive partial match on clinic name or slug.',
    maxLength: 100,
  })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    enum: TRIAL_KINDS,
    description:
      'PLAN = a trial subscription; CLINIC = the automatic trial every approved clinic gets.',
  })
  @IsOptional()
  @IsIn(TRIAL_KINDS)
  kind?: TrialKind;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 25;
}

/**
 * `GET /platform/billing/trial-messages` — one row per ledger message. Every
 * filter is an allow-list or a validated scalar; the client narrows what it sees
 * and never influences how a status is derived.
 */
export class ListTrialMessagesQueryDto {
  @ApiPropertyOptional({ description: 'Only this clinic.' })
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @ApiPropertyOptional({
    description: 'Case-insensitive partial match on clinic name or slug.',
    maxLength: 100,
  })
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: TRIAL_KINDS })
  @IsOptional()
  @IsIn(TRIAL_KINDS)
  kind?: TrialKind;

  @ApiPropertyOptional({ enum: Object.values(TRIAL_MESSAGE_STAGE) })
  @IsOptional()
  @IsIn(Object.values(TRIAL_MESSAGE_STAGE))
  stage?: TrialMessageStage;

  @ApiPropertyOptional({
    enum: Object.values(TRIAL_MESSAGE_STATUS),
    description: 'Lifecycle of the message as a whole.',
  })
  @IsOptional()
  @IsIn(Object.values(TRIAL_MESSAGE_STATUS))
  status?: TrialMessageStatus;

  @ApiPropertyOptional({
    enum: TRIAL_EMAIL_STATUSES,
    description: 'Email channel outcome.',
  })
  @IsOptional()
  @IsIn(TRIAL_EMAIL_STATUSES)
  emailStatus?: string;

  @ApiPropertyOptional({
    enum: TRIAL_IN_APP_STATUSES,
    description: 'In-app channel outcome.',
  })
  @IsOptional()
  @IsIn(TRIAL_IN_APP_STATUSES)
  inAppStatus?: string;

  @ApiPropertyOptional({
    description: 'Messages due at or after this instant (ISO 8601).',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description: 'Messages due at or before this instant (ISO 8601).',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 25;
}

/** `GET /platform/billing/trial-feedback` — newest answers first. */
export class ListTrialFeedbackQueryDto {
  @ApiPropertyOptional({
    description: 'Only answers with this rating.',
    minimum: 1,
    maximum: 5,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 25;
}
