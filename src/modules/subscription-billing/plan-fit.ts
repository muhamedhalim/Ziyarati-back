import type { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import { TenantUsageLimitOverride } from '../../entities/SaaS-Core/TenantUsageLimitOverride';
import { mergeLimit } from './effective-limits';
import {
  PLAN_FIT_RESOURCES,
  PlanFitResourceKey,
  PlanFitResourceSpec,
} from './plan-fit.resources';
import { countResource } from './resource-counts';
import { readCapacityMap } from './tenant-entitlement-ledger.service';
import { findActiveOverride } from './tenant-usage-limit-override.service';
import {
  RESOURCE_LIMIT_MAP,
  ResourceMetric,
} from '../entitlements/usage-metric';

/**
 * SUB-17 — whether a clinic's CURRENT holdings fit inside a plan.
 *
 * A plan's `max_*` columns only ever refuse NEW rows, so moving to a smaller plan
 * used to leave a clinic silently above its limits (3 branches on a 1-branch
 * plan). "Fits" is measured against the EFFECTIVE limit, the same figure the
 * create and upload seams refuse at: max(plan, admin override) + purchased
 * capacity. The resources checked are {@link PLAN_FIT_RESOURCES}.
 */
export interface PlanMisfit {
  /** The binding plan column, e.g. `max_branches`. */
  limit: string;
  current: number;
  max: number;
}

/** What limits one cap metric for a tenant, and what the tenant holds against it. */
export interface PlanFitHoldings {
  current: ReadonlyMap<PlanFitResourceKey, number>;
  override: ReadonlyMap<ResourceMetric, number>;
  addon: ReadonlyMap<string, number>;
  /** The platform's hard storage ceiling; omitted by callers that do not apply it. */
  platformStorageBytes?: number;
}

export type PlanFitBindingCap = 'plan' | 'uploadedFiles' | 'platformCeiling';

export interface PlanFitEvaluation {
  resource: PlanFitResourceKey;
  unit: 'count' | 'bytes';
  current: number;
  /** The binding cap's bare plan column; null = unlimited. */
  planLimit: number | null;
  overrideLimit: number | null;
  addonEntitlement: number;
  /** null = unlimited. */
  effectiveLimit: number | null;
  /** The plan column that binds (null when unlimited or the platform ceiling binds). */
  limitColumn: string | null;
  /** Storage only: which of its caps is the binding one. */
  bindingCap?: PlanFitBindingCap;
  excess: number;
  status: 'within' | 'at_limit' | 'exceeded' | 'unlimited';
  managePaths: readonly string[];
}

type Db = DataSource | EntityManager;

const planValue = (plan: SubscriptionPlan, metric: ResourceMetric): unknown =>
  (plan as unknown as Record<string, unknown>)[RESOURCE_LIMIT_MAP[metric]];

const isLimited = (raw: unknown): boolean => raw !== null && raw !== undefined;

function evaluateResource(
  plan: SubscriptionPlan,
  spec: PlanFitResourceSpec,
  holdings: PlanFitHoldings,
): PlanFitEvaluation {
  const current = holdings.current.get(spec.resource) ?? 0;

  let binding: {
    effective: number;
    planLimit: number | null;
    override: number | null;
    addon: number;
    column: string | null;
    cap: PlanFitBindingCap;
  } | null = null;

  for (const metric of spec.caps) {
    const raw = planValue(plan, metric);
    if (!isLimited(raw)) continue;
    const override = holdings.override.get(metric);
    const addon = holdings.addon.get(metric) ?? 0;
    const effective = mergeLimit(raw, override, addon) as number;
    if (binding && binding.effective <= effective) continue;
    binding = {
      effective,
      planLimit: Number(raw),
      override: override ?? null,
      addon,
      column: RESOURCE_LIMIT_MAP[metric],
      cap: metric === 'uploadedFiles' ? 'uploadedFiles' : 'plan',
    };
  }

  if (
    spec.resource === 'storageBytes' &&
    holdings.platformStorageBytes !== undefined &&
    (!binding || holdings.platformStorageBytes < binding.effective)
  ) {
    binding = {
      effective: holdings.platformStorageBytes,
      planLimit: binding?.planLimit ?? null,
      override: binding?.override ?? null,
      addon: binding?.addon ?? 0,
      column: null,
      cap: 'platformCeiling',
    };
  }

  const effectiveLimit = binding?.effective ?? null;
  const excess =
    effectiveLimit === null ? 0 : Math.max(0, current - effectiveLimit);
  return {
    resource: spec.resource,
    unit: spec.unit,
    current,
    planLimit: binding?.planLimit ?? null,
    overrideLimit: binding?.override ?? null,
    addonEntitlement: binding?.addon ?? 0,
    effectiveLimit,
    limitColumn: binding?.column ?? null,
    ...(spec.resource === 'storageBytes' && binding
      ? { bindingCap: binding.cap }
      : {}),
    excess,
    status:
      effectiveLimit === null
        ? 'unlimited'
        : excess > 0
          ? 'exceeded'
          : current === effectiveLimit
            ? 'at_limit'
            : 'within',
    managePaths: spec.managePaths,
  };
}

/** Every gated resource of `plan` against what the tenant holds. Pure. */
export function evaluatePlanFit(
  plan: SubscriptionPlan,
  holdings: PlanFitHoldings,
): PlanFitEvaluation[] {
  return PLAN_FIT_RESOURCES.map((spec) =>
    evaluateResource(plan, spec, holdings),
  );
}

/** The tenant's current figure for each of `specs`, by the shared count rules. */
export async function readCurrentHoldings(
  db: Db,
  tenantId: string,
  specs: readonly PlanFitResourceSpec[] = PLAN_FIT_RESOURCES,
): Promise<Map<PlanFitResourceKey, number>> {
  const current = new Map<PlanFitResourceKey, number>();
  // One at a time: `db` may be a transaction's single connection.
  for (const spec of specs) {
    current.set(
      spec.resource,
      await countResource(db, tenantId, spec.resource),
    );
  }
  return current;
}

/** Admin overrides and purchased capacity for the cap metrics of `specs`. */
export async function readEntitlements(
  db: Db,
  tenantId: string,
  specs: readonly PlanFitResourceSpec[] = PLAN_FIT_RESOURCES,
): Promise<Pick<PlanFitHoldings, 'override' | 'addon'>> {
  const repo = db.getRepository(TenantUsageLimitOverride);
  const override = new Map<ResourceMetric, number>();
  for (const metric of specs.flatMap((s) => s.caps)) {
    const row = await findActiveOverride(repo, tenantId, metric);
    if (row) override.set(metric, Number(row.override_limit));
  }
  return { override, addon: await readCapacityMap(db, tenantId) };
}

/**
 * Every gated limit of `plan` the clinic already exceeds. Empty = it fits.
 *
 * Does not apply the platform storage ceiling: no plan can change it, so it says
 * nothing about THIS plan. The clinic-facing report (`PlanFitService`) shows it.
 */
export async function findPlanMisfits(
  db: Db,
  tenantId: string,
  plan: SubscriptionPlan,
): Promise<PlanMisfit[]> {
  // An unlimited resource cannot misfit and is not even counted.
  const limited = PLAN_FIT_RESOURCES.filter((spec) =>
    spec.caps.some((metric) => isLimited(planValue(plan, metric))),
  );
  const current = await readCurrentHoldings(db, tenantId, limited);
  // Overrides and purchases only ever RAISE a limit, so they are read only for
  // what is over the bare plan columns.
  const over = limited.filter((spec) =>
    spec.caps.some((metric) => {
      const raw = planValue(plan, metric);
      return isLimited(raw) && current.get(spec.resource)! > Number(raw);
    }),
  );
  if (over.length === 0) return [];

  const entitlements = await readEntitlements(db, tenantId, over);
  return evaluatePlanFit(plan, { current, ...entitlements })
    .filter(
      (r) =>
        r.status === 'exceeded' && over.some((s) => s.resource === r.resource),
    )
    .map((r) => ({
      limit: r.limitColumn!,
      current: r.current,
      max: r.effectiveLimit!,
    }));
}

/** Throws 422 naming each limit when the clinic does not fit `plan`. */
export async function assertPlanFits(
  db: Db,
  tenantId: string,
  plan: SubscriptionPlan,
): Promise<void> {
  const misfits = await findPlanMisfits(db, tenantId, plan);
  if (misfits.length === 0) return;
  const detail = misfits
    .map((m) => `${m.limit} ${m.current}/${m.max}`)
    .join(', ');
  throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
    message: `The clinic's current usage does not fit the "${plan.name}" plan (${detail}). Reduce it first, or choose a larger plan.`,
    publicContext: { planId: plan.id, exceeded: misfits },
  });
}
