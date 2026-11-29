import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateNested } from 'class-validator';
import { BULK_IDS_MAX } from '../../../common/validators/limits';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const KEY_PATTERN = /^[a-z0-9._-]+$/;

/** Metered usage metrics a feature can be capped by (limit read from the plan). */
export const FEATURE_USAGE_METRICS = [
  'AI_TOKENS',
  'WHATSAPP_MESSAGES',
  'APPOINTMENTS',
  'CAMPAIGNS',
  'INVOICES',
] as const;

/** Create or update a feature catalog definition (super-admin). */
export class UpsertFeatureDefinitionDto {
  @ApiProperty({ example: 'ai.assistant', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  @Matches(KEY_PATTERN, {
    message: 'featureKey must be lowercase alphanumeric with . _ -',
  })
  featureKey!: string;

  @ApiProperty({ example: 'AI Assistant', maxLength: 120 })
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ example: 'AI-powered chat + booking assistant.' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({ example: 'AI', maxLength: 60 })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  @MaxLength(50)
  category?: string;

  @ApiPropertyOptional({
    description: 'Effective value for tenants without an override.',
  })
  @IsOptional()
  @IsBoolean()
  defaultEnabled?: boolean;

  @ApiPropertyOptional({
    description: 'Whether the feature is shown in management.',
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    enum: ['public', 'internal'],
    description: 'Tenant-visible or platform-only.',
  })
  @IsOptional()
  @IsIn(['public', 'internal'])
  visibility?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isBeta?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isDeprecated?: boolean;

  @ApiPropertyOptional({
    enum: FEATURE_USAGE_METRICS,
    description:
      'Metered quota this feature is capped by (limit read from the plan).',
  })
  @IsOptional()
  @IsIn(FEATURE_USAGE_METRICS as unknown as string[])
  usageMetric?: string;
}

/** Set the plans a feature is available on (empty = all plans). */
export class SetFeaturePlansDto {
  @ApiProperty({
    type: [String],
    description: 'Subscription plan ids (from the Subscription Module).',
  })
  @IsArray()
  @IsUUID(undefined, { each: true })
  @ArrayMaxSize(BULK_IDS_MAX)
  planIds!: string[];
}

/** Set the features a feature depends on. */
export class SetFeatureDependenciesDto {
  @ApiProperty({ type: [String], description: 'Required feature keys.' })
  @IsArray()
  @IsString({ each: true })
  @Matches(KEY_PATTERN, {
    each: true,
    message: 'requires keys must be lowercase alphanumeric with . _ -',
  })
  @ArrayMaxSize(BULK_IDS_MAX)
  requires!: string[];
}

/** Toggle a single feature for a tenant (super-admin). */
export class SetTenantFeatureDto {
  @ApiProperty({ example: 'ai.assistant', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  @Matches(KEY_PATTERN, {
    message: 'featureKey must be lowercase alphanumeric with . _ -',
  })
  featureKey!: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  enabled!: boolean;
}

/**
 * Suspend or un-suspend one capability for one tenant (super-admin).
 *
 * DELIBERATELY SEPARATE from {@link SetTenantFeatureDto}. Clearing a grant and
 * suspending a capability are different statements: "this tenant was never
 * given this" versus "this tenant is deliberately blocked from this", and only
 * the second outranks a paid plan. Collapsing them into one boolean — which is
 * what the original `is_enabled = false` did — meant a stray toggle could
 * silently de-provision a paying clinic, so they get separate payloads and
 * separate endpoints.
 */
export class SetTenantFeatureSuspensionDto {
  @ApiProperty({ example: 'whatsapp', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  @Matches(KEY_PATTERN, {
    message: 'featureKey must be lowercase alphanumeric with . _ -',
  })
  featureKey!: string;

  @ApiProperty({
    example: true,
    description:
      'true suspends the capability (outranks FREE mode, a paid plan and any override); false lifts it.',
  })
  @IsBoolean()
  suspended!: boolean;

  @ApiPropertyOptional({
    example: 'Abuse report #4821 — outbound spam from this clinic.',
    maxLength: 500,
    description:
      'REQUIRED when suspending. Recorded on the flag row and in the audit log; the reason is never returned to the tenant.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** The three states a super-admin controls, as one value. */
export const FEATURE_ADMIN_STATES = [
  'granted',
  'inherit',
  'suspended',
] as const;

/**
 * Set a capability's administrative state for a tenant (super-admin).
 *
 * The unified form of {@link SetTenantFeatureDto} + {@link SetTenantFeatureSuspensionDto}.
 * Both of those remain, and still mean exactly what they meant; this exists
 * because the console needs to move a tenant BETWEEN the three states, and
 * doing that with the two-boolean pair takes two requests with an observable
 * half-applied state in between (a lifted suspension with no grant yet written
 * reads as "subscription required" to every route for the duration).
 */
export class SetTenantFeatureStateDto {
  @ApiProperty({ example: 'branches', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  @Matches(KEY_PATTERN, {
    message: 'featureKey must be lowercase alphanumeric with . _ -',
  })
  featureKey!: string;

  @ApiProperty({
    enum: FEATURE_ADMIN_STATES,
    example: 'granted',
    description:
      '`granted` = free access without a subscription (also covers the feature\'s declared dependency closure). ' +
      '`inherit` = no override; the subscription/plan decides. ' +
      '`suspended` = explicit block, outranking FREE mode, a paid plan and any override.',
  })
  @IsIn(FEATURE_ADMIN_STATES as unknown as string[])
  state!: (typeof FEATURE_ADMIN_STATES)[number];

  @ApiPropertyOptional({
    example: 'Abuse report #4821 — outbound spam from this clinic.',
    maxLength: 500,
    description:
      'REQUIRED when `state` is `suspended`. Recorded on the flag row and in the audit log; never returned to the tenant.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** Apply one administrative state to many capabilities at once (super-admin). */
export class BulkSetTenantFeatureStateDto {
  @ApiProperty({ type: [String], example: ['branches', 'crm'] })
  @IsArray()
  @IsString({ each: true })
  @Matches(KEY_PATTERN, {
    each: true,
    message: 'featureKey must be lowercase alphanumeric with . _ -',
  })
  @ArrayMaxSize(BULK_IDS_MAX)
  featureKeys!: string[];

  @ApiProperty({ enum: FEATURE_ADMIN_STATES, example: 'granted' })
  @IsIn(FEATURE_ADMIN_STATES as unknown as string[])
  state!: (typeof FEATURE_ADMIN_STATES)[number];

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** Bulk toggle multiple features for a tenant (super-admin). */
export class BulkSetTenantFeaturesDto {
  @ApiProperty({ type: [SetTenantFeatureDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SetTenantFeatureDto)
  @ArrayMaxSize(BULK_IDS_MAX)
  updates!: SetTenantFeatureDto[];
}

/** Catalog listing filters. */
export class QueryFeatureDefinitionsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  category?: string;
}
