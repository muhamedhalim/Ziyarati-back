import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Not, Repository } from 'typeorm';

import { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { Subscription } from '../../entities/SaaS-Core/Subscription';
import { BillingCycle, SubscriptionStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import {
  PlatformAdminAuditService,
  PLATFORM_ADMIN_AUDIT_ACTION,
} from '../platform/platform-admin-audit.service';
import { AccessCacheService } from './access-cache.service';

import { CreatePlanDto, UpdatePlanDto } from './dto/upsert-plan.dto';
import { DeletePlanDto } from './dto/delete-plan.dto';

/** What still points at a plan — the whole input to the delete decision. */
export interface PlanReferences {
  /** Non-cancelled, non-deleted subscriptions on the plan (or with it scheduled next). */
  activeSubscriptions: number;
  /** Subscription invoices billing this plan (`target_plan_id`) or issued on a subscription of it. */
  invoices: number;
  /** EVERY subscription row that ever used the plan, cancelled and soft-deleted included. */
  subscriptionHistory: number;
}

export type PlanDeleteMode = 'deleted' | 'archived';

export interface PlanDeleteResult {
  id: string;
  name: string;
  /** `deleted` = the row was removed; `archived` = history kept it, so it was hidden instead. */
  mode: PlanDeleteMode;
}

/** DTO keys carrying a plain numeric limit — the only keys the map below may name. */
type NumericPlanDtoKey = {
  [K in keyof CreatePlanDto]-?: CreatePlanDto[K] extends number | null | undefined
    ? K
    : never;
}[keyof CreatePlanDto];

/**
 * Every plan limit column, paired with its DTO key. ONE list, four consumers
 * (`create`, `update`, `snapshot`, `toTermPatch`).
 *
 * This replaces the four hand-maintained copies that used to live in this file
 * — plus a fifth, `TERM_FIELDS`, which was declared, never read, and had
 * already drifted from `toTermPatch` (the copy that actually ran). Adding the
 * 13 count-based caps to four separate lists by hand is precisely how that
 * drift happens, so they are derived from here instead.
 *
 * `bigint: true` marks the columns Postgres returns as strings, which must be
 * stringified on the way in so the immutability comparison in `update()` (which
 * compares with `String(...)`) matches what came out of the database.
 */
export const PLAN_WRITABLE_LIMIT_FIELDS = [
  { dto: 'maxStorageBytes', column: 'max_storage_bytes', bigint: true },
  { dto: 'maxAiTokens', column: 'max_ai_tokens', bigint: true },
  { dto: 'maxUsers', column: 'max_users' },
  { dto: 'maxCampaigns', column: 'max_campaigns' },
  { dto: 'maxBranches', column: 'max_branches' },
  { dto: 'maxWhatsappNumbers', column: 'max_whatsapp_numbers' },
  { dto: 'maxAppointments', column: 'max_appointments' },
  { dto: 'maxInvoices', column: 'max_invoices' },
] as const satisfies ReadonlyArray<{
  dto: NumericPlanDtoKey;
  column: keyof SubscriptionPlan;
  bigint?: boolean;
}>;

/**
 * READ-ONLY legacy limit columns. They still exist on `subscription_plans`
 * (historical values, and a few are still read by enforcement / usage /
 * public-pricing code), but a plan can no longer be created or edited with
 * them: they are absent from `CreatePlanDto`, so the global validation pipe
 * (`forbidNonWhitelisted`) answers 400 to any request that names one.
 */
export const PLAN_LEGACY_LIMIT_FIELDS = [
  { dto: 'maxWhatsappMessages', column: 'max_whatsapp_messages' },
  { dto: 'maxAiRequests', column: 'max_ai_requests' },
  { dto: 'maxCustomers', column: 'max_customers' },
  { dto: 'maxCrmContacts', column: 'max_crm_contacts' },
  { dto: 'maxConversations', column: 'max_conversations' },
  { dto: 'maxUploadedFiles', column: 'max_uploaded_files', bigint: true },
  { dto: 'maxApiCalls', column: 'max_api_calls', bigint: true },
  { dto: 'maxEmails', column: 'max_emails' },
  { dto: 'maxPayments', column: 'max_payments' },
  { dto: 'maxTransactions', column: 'max_transactions' },
  { dto: 'maxKnowledgeBaseFiles', column: 'max_knowledge_base_files' },
  { dto: 'maxTrainingFiles', column: 'max_training_files', bigint: true },
] as const satisfies ReadonlyArray<{
  dto: string;
  column: keyof SubscriptionPlan;
  bigint?: boolean;
}>;

/**
 * Every limit column the system can still READ (audit snapshot, limit status,
 * public pricing). Only {@link PLAN_WRITABLE_LIMIT_FIELDS} may be written.
 */
const ALL_LIMIT_FIELDS = [
  ...PLAN_WRITABLE_LIMIT_FIELDS,
  ...PLAN_LEGACY_LIMIT_FIELDS,
] as const;

/** The catalogue's historical display order (public pricing renders in it). */
const LIMIT_COLUMN_ORDER: readonly string[] = [
  'max_branches', 'max_users', 'max_ai_tokens', 'max_whatsapp_messages',
  'max_appointments', 'max_campaigns', 'max_ai_requests', 'max_customers',
  'max_crm_contacts', 'max_conversations', 'max_storage_bytes',
  'max_uploaded_files', 'max_api_calls', 'max_emails', 'max_invoices',
  'max_payments', 'max_transactions', 'max_knowledge_base_files',
  'max_training_files', 'max_whatsapp_numbers',
];

export const PLAN_LIMIT_FIELDS = [...ALL_LIMIT_FIELDS].sort(
  (a, b) => LIMIT_COLUMN_ORDER.indexOf(a.column) - LIMIT_COLUMN_ORDER.indexOf(b.column),
) as unknown as typeof ALL_LIMIT_FIELDS;

const WRITABLE_COLUMNS: ReadonlySet<string> = new Set(
  PLAN_WRITABLE_LIMIT_FIELDS.map((f) => f.column),
);

/**
 * A limit value as it must be written to the entity (bigint columns are
 * strings). `undefined` ("field omitted") and `null` ("field explicitly
 * cleared") are kept distinct — collapsing them (as `raw == null` used to)
 * made it impossible to reset a previously-finite limit back to unlimited:
 * an explicit `null` from the client would silently turn into "leave
 * unchanged" once assigned to the entity, since TypeORM's `save()` skips
 * `undefined` properties but persists `null` ones.
 */
function limitValue(
  isBigInt: boolean,
  raw: number | null | undefined,
): string | number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return isBigInt ? String(raw) : raw;
}

/** `bigint` is absent on most entries, so read it through a widened view. */
function isBigIntColumn(field: (typeof PLAN_LIMIT_FIELDS)[number]): boolean {
  return (field as { bigint?: boolean }).bigint === true;
}

/**
 * Translates the DTO's camelCase `limitDeclarations` keys (matching the
 * other limit fields' own naming) to the entity's snake_case column keys
 * (matching `subscription_plans.limit_declarations`'s actual stored shape,
 * and every one of the ~20 call sites that already read a plan limit by
 * column name). Reuses {@link PLAN_LIMIT_FIELDS} rather than a second
 * key list, so an unknown/misspelled key is refused here — before it ever
 * reaches storage — instead of silently sitting in the JSONB blob as a
 * declaration nothing will ever consult.
 */
function toColumnDeclarations(
  dtoDeclarations: Record<string, string> | undefined,
): Record<string, 'unlimited'> | undefined {
  if (dtoDeclarations === undefined) return undefined;
  const out: Record<string, 'unlimited'> = {};
  for (const [dtoKey, value] of Object.entries(dtoDeclarations)) {
    const field = PLAN_WRITABLE_LIMIT_FIELDS.find((f) => f.dto === dtoKey);
    if (!field) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Unknown limit field "${dtoKey}" in limitDeclarations.`,
      });
    }
    if (value !== 'unlimited') {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `limitDeclarations.${dtoKey} must be "unlimited" (got "${value}").`,
      });
    }
    out[field.column] = 'unlimited';
  }
  return out;
}

/**
 * SUPER-ADMIN plan administration (`subscription_plans`).
 *
 * The plan catalogue is platform-owned: only the super admin creates plans,
 * edits them, and activates/deactivates them (enforced at the controller via
 * RolesGuard + @Roles(super_admin)). Tenants only ever READ plans (via
 * SubscriptionService.listPlans) and subscribe to them.
 *
 * Backward compatibility (the critical rule "update plans without breaking
 * existing subscriptions"): a plan's PRICE / BILLING CYCLE / LIMITS are
 * IMMUTABLE once any non-cancelled subscription references it. Subscriptions
 * hold a live FK to the plan row, so mutating those fields would retroactively
 * rewrite active customers' terms. Instead the API forces a new plan to be
 * created (Stripe-style immutable pricing). Only presentational/availability
 * fields (`name`, `is_active`) are editable on an in-use plan. Deactivating a
 * plan hides it from the catalogue WITHOUT affecting existing subscribers.
 */
@Injectable()
export class PlanAdminService {
  constructor(
    @InjectRepository(SubscriptionPlan)
    private readonly plans: Repository<SubscriptionPlan>,
    @InjectRepository(Subscription)
    private readonly subscriptions: Repository<Subscription>,
    private readonly audit: PlatformAdminAuditService,
    private readonly tenantContext: TenantContextService,
    private readonly accessCache: AccessCacheService,
  ) {}

  /**
   * Full catalogue including inactive plans (admin view), each carrying
   * `is_in_use` so the admin UI knows, before the user even opens Edit,
   * whether price/cycle/limits will be editable or frozen for that row.
   */
  async listAll(): Promise<Array<SubscriptionPlan & { is_in_use: boolean }>> {
    // Archived plans (deleted_at set) are gone as far as the admin is concerned.
    const plans = await this.plans.find({
      where: { deleted_at: IsNull() },
      order: { price: 'ASC' },
    });
    return this.withUsageFlag(plans);
  }

  async get(id: string): Promise<SubscriptionPlan> {
    const plan = await this.plans.findOne({
      where: { id, deleted_at: IsNull() },
    });
    if (!plan) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
    }
    return plan;
  }

  /** Single-plan admin view, `is_in_use`-enriched like {@link listAll}. */
  async getAdminView(id: string): Promise<SubscriptionPlan & { is_in_use: boolean }> {
    const [withFlag] = await this.withUsageFlag([await this.get(id)]);
    return withFlag;
  }

  /**
   * P7-1 (015-db-api-efficiency-audit, NPLUS-001): one grouped read instead
   * of `Promise.all(plans.map(isInUse))` — 1+N round trips down to 1 (2
   * counting the `listAll`/`getAdminView` caller's own plan read). Built
   * through the query builder (not hand-written SQL) so the `deleted_at IS
   * NULL` soft-delete predicate is the same one TypeORM would inject for any
   * other read of this entity, not a copy that could drift.
   *
   * R-03: `subscriptions` has no index on `planId`, so this is one table
   * scan, not an index lookup — a strict improvement over 1+N scans, but not
   * an index win. `getAdminView(id)` still calls this with a one-element
   * array; the grouped query itself is not scoped to specific plan ids
   * (there is no index to seek on regardless), so a single-plan call costs
   * the same one scan a multi-plan call does.
   */
  private async withUsageFlag(
    plans: SubscriptionPlan[],
  ): Promise<Array<SubscriptionPlan & { is_in_use: boolean }>> {
    if (plans.length === 0) return [];

    const planFk = this.fk(this.subscriptions, 'plan');
    const rows = await this.subscriptions
      .createQueryBuilder('s')
      .select(`s."${planFk}"`, 'planId')
      .where('s.status != :cancelled', {
        cancelled: SubscriptionStatus.CANCELLED,
      })
      .groupBy(`s."${planFk}"`)
      .getRawMany<{ planId: string }>();

    const inUse = new Set(rows.map((r) => r.planId));
    return plans.map((plan) => ({ ...plan, is_in_use: inUse.has(plan.id) }));
  }

  /** Resolves `property`'s join-column database name from entity metadata —
   *  no entity exposes a relation's FK as a plain property (research.md
   *  R-11); the proven `DashboardSummaryService.fk()` pattern. */
  private fk(repo: Repository<Subscription>, property: string): string {
    const relation = repo.metadata.findRelationWithPropertyPath(property);
    const column = relation?.joinColumns[0]?.databaseName;
    if (!column) {
      throw new Error(`${repo.metadata.name}.${property} has no join column`);
    }
    return column;
  }

  async create(dto: CreatePlanDto): Promise<SubscriptionPlan> {
    const limits: Record<string, string | number | null | undefined> = {};
    for (const field of PLAN_WRITABLE_LIMIT_FIELDS) {
      limits[field.column] = limitValue(isBigIntColumn(field), dto[field.dto]);
    }
    const isCustomCycle = dto.billingCycle === BillingCycle.CUSTOM;
    const result = await this.plans.save(
      this.plans.create({
        name: dto.name,
        price: dto.price.toFixed(2),
        billing_cycle: dto.billingCycle,
        custom_cycle_value: isCustomCycle ? dto.customCycleValue : null,
        custom_cycle_unit: isCustomCycle ? dto.customCycleUnit : null,
        ...limits,
        limit_declarations: toColumnDeclarations(dto.limitDeclarations) ?? null,
        is_active: dto.isActive ?? true,
        is_custom: dto.isCustom ?? false,
        is_public_free_tier: dto.isPublicFreeTier ?? false,
        insurance_enabled: dto.insuranceEnabled ?? false,
      }),
    );
    await this.audit.record({
      action: PLATFORM_ADMIN_AUDIT_ACTION.PLAN_CREATE,
      userId: this.actorId(),
      entityType: 'subscription_plan',
      entityId: result.id,
      before: null,
      after: this.snapshot(result),
    });
    return result;
  }

  /**
   * Edit a plan. Name/is_active are always allowed; economic terms are rejected
   * (422) when the plan is in use — create a new plan instead.
   */
  async update(id: string, dto: UpdatePlanDto): Promise<SubscriptionPlan> {
    const plan = await this.get(id);
    const before = this.snapshot(plan);

    const desiredTerms = this.toTermPatch(dto);
    const changesTerms = Object.entries(desiredTerms).some(
      ([k, v]) =>
        v !== undefined &&
        String(v) !== String(plan[k as keyof SubscriptionPlan]),
    );

    // Insurance is an entitlement, not a priced term: switching it ON for a plan
    // in use only adds to what its subscribers get, so it stays editable.
    // Switching it OFF would strip a capability live clinics are paying for —
    // refused exactly like a frozen term (create a new plan instead).
    const removesInsurance =
      dto.insuranceEnabled === false && plan.insurance_enabled === true;
    const inUse =
      changesTerms || removesInsurance ? await this.isInUse(id) : false;

    if (removesInsurance && inUse) {
      await this.audit.record({
        action: PLATFORM_ADMIN_AUDIT_ACTION.PLAN_UPDATE_REJECTED,
        userId: this.actorId(),
        entityType: 'subscription_plan',
        entityId: id,
        before,
        after: {
          attemptedTerms: { insurance_enabled: false },
          result: 'rejected: plan is in use',
        },
      });
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Insurance cannot be switched off on a plan with active subscribers: they would lose a capability they are paying for. Create a new plan version without insurance instead.',
      });
    }

    if (changesTerms && inUse) {
      // FND-015 / AD-14: both success and refusal are recorded — an attempt
      // to change frozen economic terms on an in-use plan is exactly the kind
      // of thing platform support needs visibility into.
      await this.audit.record({
        action: PLATFORM_ADMIN_AUDIT_ACTION.PLAN_UPDATE_REJECTED,
        userId: this.actorId(),
        entityType: 'subscription_plan',
        entityId: id,
        before,
        after: {
          attemptedTerms: desiredTerms,
          result: 'rejected: plan is in use',
        },
      });
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message:
          'Pricing, billing cycle and limits are immutable once a plan has active subscribers. Create a new plan version instead (existing subscriptions keep their terms).',
      });
    }

    if (dto.name !== undefined) plan.name = dto.name;
    if (dto.isActive !== undefined) plan.is_active = dto.isActive;
    // Declaring a NULL limit "unlimited" documents existing behaviour — no
    // subscriber's effective limit moves — so, like name/is_active, it is
    // NOT a frozen economic term (absent from toTermPatch) and stays
    // editable on an in-use plan. Full-object replace, not a merge: the
    // admin form always submits the complete desired declaration set.
    if (dto.limitDeclarations !== undefined) {
      // Stored declarations on legacy (no-longer-editable) columns are
      // historical data the form cannot see; carry them over untouched.
      const kept: Record<string, 'unlimited'> = {};
      for (const [col, v] of Object.entries(plan.limit_declarations ?? {})) {
        if (!WRITABLE_COLUMNS.has(col)) kept[col] = v;
      }
      const merged = {
        ...kept,
        ...(toColumnDeclarations(dto.limitDeclarations) ?? {}),
      };
      plan.limit_declarations = Object.keys(merged).length > 0 ? merged : null;
    }
    // Term edits are only reachable here when the plan is NOT in use.
    if (dto.price !== undefined) plan.price = dto.price.toFixed(2);
    if (dto.billingCycle !== undefined) {
      plan.billing_cycle = dto.billingCycle;
      // Switching away from CUSTOM drops any stale duration — it's only
      // meaningful for BillingCycle.CUSTOM.
      if (dto.billingCycle !== BillingCycle.CUSTOM) {
        plan.custom_cycle_value = null;
        plan.custom_cycle_unit = null;
      }
    }
    if (dto.customCycleValue !== undefined) plan.custom_cycle_value = dto.customCycleValue;
    if (dto.customCycleUnit !== undefined) plan.custom_cycle_unit = dto.customCycleUnit;
    for (const field of PLAN_WRITABLE_LIMIT_FIELDS) {
      const raw = dto[field.dto];
      if (raw === undefined) continue;
      (plan as unknown as Record<string, unknown>)[field.column] = limitValue(
        isBigIntColumn(field),
        raw,
      );
    }
    if (dto.isCustom !== undefined) plan.is_custom = dto.isCustom;
    if (dto.isPublicFreeTier !== undefined)
      plan.is_public_free_tier = dto.isPublicFreeTier;
    if (dto.insuranceEnabled !== undefined)
      plan.insurance_enabled = dto.insuranceEnabled;

    const result = await this.plans.save(plan);
    // `is_active` and the limit columns feed the decision (and the quota
    // arithmetic) of every tenant subscribed to this plan. Cheaper and safer to
    // drop everything than to look up who those tenants are.
    this.accessCache.invalidateAll();
    await this.audit.record({
      action: PLATFORM_ADMIN_AUDIT_ACTION.PLAN_UPDATE,
      userId: this.actorId(),
      entityType: 'subscription_plan',
      entityId: result.id,
      before,
      after: this.snapshot(result),
    });
    return result;
  }

  /** Activate / deactivate. Deactivating only hides the plan from the catalogue. */
  async setActive(id: string, isActive: boolean): Promise<SubscriptionPlan> {
    const plan = await this.get(id);
    const wasActive = plan.is_active;
    plan.is_active = isActive;
    const result = await this.plans.save(plan);
    await this.audit.record({
      action: isActive
        ? PLATFORM_ADMIN_AUDIT_ACTION.PLAN_ACTIVATE
        : PLATFORM_ADMIN_AUDIT_ACTION.PLAN_DEACTIVATE,
      userId: this.actorId(),
      entityType: 'subscription_plan',
      entityId: result.id,
      before: { isActive: wasActive },
      after: { isActive },
    });
    return result;
  }

  /**
   * Permanently delete a plan (super admin; MFA step-up at the controller).
   *
   * Decision, made inside ONE transaction under a row lock on the plan (a
   * concurrent subscribe needs a key-share lock on that row for its FK check, so
   * it waits for us instead of slipping in between the count and the delete):
   *
   *  1. live subscriptions OR any subscription invoice reference it → REFUSED
   *     (409). Money records are never deleted, and a live customer is never
   *     orphaned. A `…delete_rejected` audit row is written for the attempt.
   *  2. only HISTORY references it (cancelled / soft-deleted subscriptions,
   *     usage rows, trial messages) → ARCHIVED: `deleted_at` stamped and
   *     `is_active` forced off. The row stays, so historical reports and the
   *     `NO ACTION` FK keep working, and the catalogue stops listing it.
   *  3. nothing references it → the row is physically deleted.
   *
   * The success audit row (who, why, the plan's full snapshot, which of the two
   * it was) is written in the SAME transaction: no audit row, no delete.
   *
   * `feature_plans` has no FK to the plan. A feature restricted to ONLY this
   * plan keeps its row on a hard delete — dropping it would flip the feature
   * from "restricted" to "available on every plan". Features that also list
   * another plan simply lose this plan's row.
   */
  async remove(id: string, dto: DeletePlanDto): Promise<PlanDeleteResult> {
    const actor = this.actorId();
    const reason = dto.reason.trim();

    const outcome = await this.plans.manager.transaction(async (manager) => {
      const plan = await manager
        .getRepository(SubscriptionPlan)
        .createQueryBuilder('p')
        .setLock('pessimistic_write')
        .where('p.id = :id', { id })
        .andWhere('p.deleted_at IS NULL')
        .getOne();
      if (!plan) {
        throw new AppError(ErrorCode.NOT_FOUND, { message: 'Plan not found' });
      }
      if (dto.confirmName.trim() !== plan.name.trim()) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'The confirmation name does not match the plan name.',
        });
      }

      const refs = await this.countReferences(manager, id);
      if (refs.activeSubscriptions > 0 || refs.invoices > 0) {
        return { kind: 'blocked' as const, plan, refs };
      }

      const before = this.snapshot(plan);
      const mode: PlanDeleteMode =
        refs.subscriptionHistory > 0 ? 'archived' : 'deleted';

      if (mode === 'archived') {
        await manager.getRepository(SubscriptionPlan).update(id, {
          is_active: false,
          deleted_at: new Date(),
        });
      } else {
        await manager.query(
          `DELETE FROM "feature_plans" fp
            WHERE fp."plan_id" = $1
              AND EXISTS (SELECT 1 FROM "feature_plans" o
                           WHERE o."feature_key" = fp."feature_key" AND o."plan_id" <> $1)`,
          [id],
        );
        await manager.getRepository(SubscriptionPlan).delete(id);
      }

      await this.audit.record(
        {
          action:
            mode === 'archived'
              ? PLATFORM_ADMIN_AUDIT_ACTION.PLAN_ARCHIVE
              : PLATFORM_ADMIN_AUDIT_ACTION.PLAN_DELETE,
          userId: actor,
          entityType: 'subscription_plan',
          entityId: id,
          before,
          after: { result: mode, reason, ...refs },
        },
        manager,
      );
      return { kind: 'done' as const, plan, mode };
    });

    if (outcome.kind === 'blocked') {
      const { plan, refs } = outcome;
      const reasons: string[] = [];
      if (refs.activeSubscriptions > 0) reasons.push('ACTIVE_SUBSCRIPTIONS');
      if (refs.invoices > 0) reasons.push('FINANCIAL_RECORDS');
      await this.audit.record({
        action: PLATFORM_ADMIN_AUDIT_ACTION.PLAN_DELETE_REJECTED,
        userId: actor,
        entityType: 'subscription_plan',
        entityId: id,
        before: this.snapshot(plan),
        after: { result: 'rejected', reason, reasons, ...refs },
      });
      throw new AppError(ErrorCode.CONFLICT, {
        message: this.blockedMessage(refs),
        publicContext: {
          reason: 'PLAN_IN_USE',
          reasons,
          activeSubscriptions: refs.activeSubscriptions,
          invoices: refs.invoices,
        },
      });
    }

    this.accessCache.invalidateAll();
    return { id, name: outcome.plan.name, mode: outcome.mode };
  }

  private blockedMessage(refs: PlanReferences): string {
    const parts: string[] = [];
    if (refs.activeSubscriptions > 0) {
      parts.push(
        `${refs.activeSubscriptions} active subscription(s) still use it`,
      );
    }
    if (refs.invoices > 0) {
      parts.push(
        `${refs.invoices} subscription invoice(s) are recorded against it`,
      );
    }
    return `This plan cannot be deleted: ${parts.join(' and ')}. Financial records are never deleted; deactivate the plan instead to hide it from the catalogue.`;
  }

  /**
   * Counts, on the caller's transaction, everything that references the plan.
   * Raw SQL on purpose: TypeORM's soft-delete filter would hide exactly the
   * soft-deleted subscriptions this check has to see. (`subscription_invoices
   * .subscription_id` is a varchar with no FK, hence the `::text` join.)
   */
  private async countReferences(
    manager: EntityManager,
    planId: string,
  ): Promise<PlanReferences> {
    const [subs] = await manager.query<
      Array<{ active: number; history: number }>
    >(
      `SELECT
         count(*) FILTER (WHERE s."status" <> 'CANCELLED' AND s."deleted_at" IS NULL)::int AS active,
         count(*)::int AS history
       FROM "subscriptions" s
       WHERE s."planId" = $1 OR s."pending_plan_id" = $1`,
      [planId],
    );
    const [inv] = await manager.query<Array<{ n: number }>>(
      `SELECT count(*)::int AS n
         FROM "subscription_invoices" si
        WHERE si."target_plan_id" = $1
           OR EXISTS (SELECT 1 FROM "subscriptions" s
                       WHERE s."id"::text = si."subscription_id"::text AND s."planId" = $1)`,
      [planId],
    );
    return {
      activeSubscriptions: Number(subs?.active ?? 0),
      subscriptionHistory: Number(subs?.history ?? 0),
      invoices: Number(inv?.n ?? 0),
    };
  }

  /** How many non-cancelled subscriptions reference this plan (compat check). */
  async isInUse(planId: string): Promise<boolean> {
    const count = await this.subscriptions.count({
      where: [
        {
          plan: { id: planId },
          status: Not(SubscriptionStatus.CANCELLED),
          deleted_at: IsNull(),
        },
        // FIN-S7: a scheduled downgrade is a promise made at this plan's current
        // terms; editing them would silently change what that clinic gets billed.
        {
          pending_plan: { id: planId },
          status: Not(SubscriptionStatus.CANCELLED),
          deleted_at: IsNull(),
        },
      ],
    });
    return count > 0;
  }

  private actorId(): string | undefined {
    return this.tenantContext.getUser()?.id;
  }

  /**
   * Compact, audit-safe snapshot of a plan's economically-relevant fields.
   * Covers all 19 limit columns (6 writable + 13 read-only legacy) so the
   * audit trail always shows the full stored state.
   */
  private snapshot(plan: SubscriptionPlan): Record<string, unknown> {
    const limits: Record<string, unknown> = {};
    for (const field of PLAN_LIMIT_FIELDS) {
      limits[field.dto] = (plan as unknown as Record<string, unknown>)[
        field.column
      ];
    }
    return {
      name: plan.name,
      price: plan.price,
      billingCycle: plan.billing_cycle,
      customCycleValue: plan.custom_cycle_value ?? null,
      customCycleUnit: plan.custom_cycle_unit ?? null,
      ...limits,
      limitDeclarations: plan.limit_declarations ?? null,
      isActive: plan.is_active,
      isCustom: plan.is_custom,
      isPublicFreeTier: plan.is_public_free_tier,
      insuranceEnabled: plan.insurance_enabled === true,
    };
  }

  /**
   * The economic terms, frozen once the plan has a non-cancelled subscriber.
   * Every limit column counts: raising a cap on an in-use plan would silently
   * rewrite live customers' entitlements, which is exactly what the freeze
   * exists to prevent. Tenant-specific raises go through paid add-ons or a
   * super-admin override instead — neither of which touches the plan row.
   */
  private toTermPatch(
    dto: UpdatePlanDto,
  ): Partial<Record<keyof SubscriptionPlan, unknown>> {
    const limits: Partial<Record<keyof SubscriptionPlan, unknown>> = {};
    for (const field of PLAN_WRITABLE_LIMIT_FIELDS) {
      limits[field.column] = limitValue(isBigIntColumn(field), dto[field.dto]);
    }
    return {
      price: dto.price != null ? dto.price.toFixed(2) : undefined,
      billing_cycle: dto.billingCycle,
      custom_cycle_value: dto.customCycleValue,
      custom_cycle_unit: dto.customCycleUnit,
      ...limits,
      is_custom: dto.isCustom,
    };
  }
}
