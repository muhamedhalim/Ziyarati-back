import type { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';
import type { ResourceMetric } from './usage-metric';
import { PLAN_COLUMN_COUNT_METRIC, countResource } from './resource-counts';

/**
 * SUB-17 — whether a clinic's CURRENT holdings fit inside a plan it is moving to.
 *
 * A plan's `max_*` columns only ever refuse NEW rows, so moving to a smaller plan
 * used to leave a clinic silently above its limits (3 branches on a 1-branch
 * plan). Only the resources a clinic can accumulate by itself are checked — the
 * count caps and stored bytes (measured from the server-side storage ledger).
 * Monthly meters (AI tokens, appointments, campaigns) reset every period, so
 * they can never "not fit" in this sense.
 *
 * One definition of "a seat" with `UsageService.assertUserSeatWithinLimit`
 * (platform-created bot / integration accounts are not seats).
 */
export interface PlanMisfit {
  /** The plan column, e.g. `max_branches`. */
  limit: string;
  current: number;
  max: number;
}

type Db = DataSource | EntityManager;

/** The plan count columns checked here, each counted by the SAME rule enforcement and the dashboards use. */
const COUNTED: ReadonlyArray<{ column: string; metric: ResourceMetric }> =
  Object.entries(PLAN_COLUMN_COUNT_METRIC).map(([column, metric]) => ({
    column,
    metric,
  }));

/** Every count limit of `plan` the clinic already exceeds. Empty = it fits. */
export async function findPlanMisfits(
  db: Db,
  tenantId: string,
  plan: SubscriptionPlan,
): Promise<PlanMisfit[]> {
  const limits = plan as unknown as Record<string, unknown>;
  const out: PlanMisfit[] = [];
  for (const { column, metric } of COUNTED) {
    const raw = limits[column];
    if (raw === null || raw === undefined) continue; // unlimited
    const current = await countResource(db, tenantId, metric);
    const max = Number(raw);
    if (current > max) out.push({ limit: column, current, max });
  }
  return out;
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
