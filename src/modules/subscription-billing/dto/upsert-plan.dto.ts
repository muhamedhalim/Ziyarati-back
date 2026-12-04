import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsInt, IsNumber, IsObject, IsOptional, IsPositive, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { MONEY_MAX, INT_MAX } from '../../../common/validators/limits';

import { BillingCycle, CustomCycleUnit } from '../../../entities/enums';

/**
 * Create a subscription plan (super-admin only).
 *
 * The six limit fields are optional — an omitted/null limit means UNLIMITED for that
 * resource, which is how Free and Custom/enterprise plans are expressed. A FREE
 * plan is simply `price: 0`; a TRIAL is started per-subscription, not per-plan.
 */
export class CreatePlanDto {
  @ApiProperty({ example: 'Professional' })
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiProperty({
    description: 'Price in major units. 0 = free plan.',
    example: 299,
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  price!: number;

  @ApiProperty({ enum: BillingCycle, example: BillingCycle.MONTHLY })
  @IsEnum(BillingCycle)
  billingCycle!: BillingCycle;

  @ApiPropertyOptional({
    description:
      'Cycle length when billingCycle is CUSTOM, e.g. 3 + MONTH = "every 3 months". Required when billingCycle is CUSTOM.',
    example: 3,
  })
  @ValidateIf(
    (o: CreatePlanDto) =>
      o.billingCycle === BillingCycle.CUSTOM || o.customCycleValue !== undefined,
  )
  @IsInt()
  @IsPositive()
  customCycleValue?: number;

  @ApiPropertyOptional({
    enum: CustomCycleUnit,
    description: 'Unit for customCycleValue. Required when billingCycle is CUSTOM.',
    example: CustomCycleUnit.MONTH,
  })
  @ValidateIf(
    (o: CreatePlanDto) =>
      o.billingCycle === BillingCycle.CUSTOM || o.customCycleUnit !== undefined,
  )
  @IsEnum(CustomCycleUnit)
  customCycleUnit?: CustomCycleUnit;

  @ApiPropertyOptional({ description: 'Max branches (null = unlimited).', type: 'integer', nullable: true })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(INT_MAX) // integer column
  maxBranches?: number | null;

  @ApiPropertyOptional({ description: 'Max staff seats — non-deleted users excluding platform bot/integration accounts (null = unlimited).', type: 'integer', nullable: true })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(INT_MAX) // integer column
  maxUsers?: number | null;

  @ApiPropertyOptional({
    description: 'Max AI tokens / month (null = unlimited).',
    type: 'integer',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(Number.MAX_SAFE_INTEGER) // bigint column
  maxAiTokens?: number | null;

  @ApiPropertyOptional({
    description: 'Max appointments / month (null = unlimited).',
    type: 'integer',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(INT_MAX) // integer column
  maxAppointments?: number | null;

  @ApiPropertyOptional({
    description: 'Max campaigns / month (null = unlimited).',
    type: 'integer',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(INT_MAX) // integer column
  maxCampaigns?: number | null;

  @ApiPropertyOptional({
    description: 'Max WhatsApp numbers (null = unlimited).',
    type: 'integer',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(INT_MAX) // integer column
  maxWhatsappNumbers?: number | null;

  @ApiPropertyOptional({
    description: 'Invoices issued per month (null = unlimited).',
    type: 'integer',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(INT_MAX) // integer column
  maxInvoices?: number | null;

  // The plan API manages exactly eight limits: maxStorageBytes, maxAiTokens,
  // maxUsers (staff seats), maxCampaigns, maxBranches, maxAppointments,
  // maxWhatsappNumbers, maxInvoices. Any
  // other `max*` key is rejected (400, forbidNonWhitelisted). The legacy
  // columns remain in the database as read-only history.

  @ApiPropertyOptional({
    description:
      'Max storage in BYTES (null = unlimited), compared with the bytes the server actually stored. The platform-wide `uploads.tenant_quota_gb` safety cap still applies and the lower of the two binds.',
    type: 'integer',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(Number.MAX_SAFE_INTEGER) // bigint column
  maxStorageBytes?: number | null;

  @ApiPropertyOptional({
    description:
      'Declares specific NULL limit columns as intentionally unlimited (Phase 0.2). Keys are the camelCase names of the six limit fields above (e.g. "maxStorageBytes"); any other key is refused (422); every value must be the literal "unlimited". Replaces the full set on every write — send the complete desired declarations, not a partial patch. A key naming a column that is currently Finite (a number set) is accepted but has no effect until that column is cleared. Editable even on an in-use plan: declaring a NULL limit unlimited documents existing behaviour, it never changes a subscriber\'s effective limit.',
    example: { maxStorageBytes: 'unlimited' },
  })
  @IsOptional()
  @IsObject()
  limitDeclarations?: Record<string, 'unlimited'>;

  @ApiPropertyOptional({
    description:
      'Insurance (the NPHIES module: eligibility checks, prior authorizations, claims) — a binary plan feature, not a quota. true = subscribers get the whole module with unlimited use; false = it is blocked for them. Defaults to false. On a plan with active subscribers it can be switched ON (nobody loses anything) but not OFF (422: that would strip a paid entitlement — create a new plan instead).',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  insuranceEnabled?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({
    description: 'Custom/bespoke plan flag.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  isCustom?: boolean;

  @ApiPropertyOptional({
    description:
      'Only meaningful for a price-0 plan: true lets any clinic subscribe to it (the public free tier). A price-0 plan without it is not self-subscribable.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  isPublicFreeTier?: boolean;
}

/**
 * Update a plan. On a plan that already has active subscribers, only `name`,
 * `isActive`, `limitDeclarations` and switching `insuranceEnabled` ON are
 * honoured — economic terms (price,
 * billing cycle, every `maxX` limit, `isCustom`) are immutable (422) to
 * protect existing subscriptions; create a new plan instead. On a plan with
 * no active subscribers, every field is fully editable, including clearing a
 * previously-set limit back to unlimited by sending `null` for it.
 */
export class UpdatePlanDto extends PartialType(CreatePlanDto) {}
