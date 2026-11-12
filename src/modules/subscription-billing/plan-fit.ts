import type { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import type { SubscriptionPlan } from '../../entities/SaaS-Core/SubscriptionPlan';

/**
 * SUB-17 — whether a clinic's CURRENT holdings fit inside a plan it is moving to.
 *
 * A plan's `max_*` columns only ever refuse NEW rows, so moving to a smaller plan
 * used to leave a clinic silently above its limits (3 branches on a 1-branch
 * plan). Only the resources a clinic can accumulate by itself are checked — the
 * count caps. Monthly meters reset and storage is not measurable per tenant yet,
 * so neither can "not fit" in this sense.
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

const COUNTED: ReadonlyArray<{ column: string; sql: string }> = [
  {
    column: 'max_branches',
    sql: `SELECT count(*) AS n FROM "branches" WHERE "tenantId" = $1 AND "deleted_at" IS NULL`,
  },
  {
    column: 'max_users',
    sql: `SELECT count(*) AS n FROM "users"
           WHERE "tenantId" = $1 AND "deleted_at" IS NULL
             AND "email" NOT LIKE '%@bot.internal'
             AND "email" NOT LIKE 'integrations+%@service.invalid'`,
  },
  {
    column: 'max_customers',
    sql: `SELECT count(*) AS n FROM "customers" WHERE "tenantId" = $1 AND "deleted_at" IS NULL`,
  },
];

/** Every count limit of `plan` the clinic already exceeds. Empty = it fits. */
export async function findPlanMisfits(
  db: Db,
  tenantId: string,
  plan: SubscriptionPlan,
): Promise<PlanMisfit[]> {
  const limits = plan as unknown as Record<string, unknown>;
  const out: PlanMisfit[] = [];
  for (const { column, sql } of COUNTED) {
    const raw = limits[column];
    if (raw === null || raw === undefined) continue; // unlimited
    const rows: Array<{ n: string }> = await db.query(sql, [tenantId]);
    const current = Number(rows[0]?.n ?? 0);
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
