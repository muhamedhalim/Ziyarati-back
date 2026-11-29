/**
 * The ONE effective-limit formula, shared by enforcement and reporting
 * (`UsageService`) and by the plan-fit check (`plan-fit.ts`).
 *
 * `planRaw` is raised to an active tenant override (never lowered by one), then
 * `additive` is added on top: purchased CAPACITY for count caps, prepaid CREDIT
 * balance for monthly meters. An unlimited plan limit (null / undefined) stays
 * unlimited whatever the override or the purchases say.
 *
 * It lives in its own module so the plan-fit check can use it without depending
 * on `UsageService` (which depends on `AccessControlService`).
 */
export function mergeLimit(
  planRaw: unknown,
  overrideLimit: number | undefined,
  additive = 0,
): number | null | undefined {
  if (planRaw === null || planRaw === undefined) return planRaw;
  return Math.max(Number(planRaw), overrideLimit ?? 0) + additive;
}
