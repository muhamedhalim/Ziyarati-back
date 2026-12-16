import type { Request } from 'express';

import { AccessControlService } from '../access-control.service';
import { FeatureKey } from '../../entitlements/feature-registry';
import { TenantAccessDecision } from '../../entitlements/tenant-access-decision';
import { AppError, ErrorCode } from '../../../common/errors';

/** Where the per-request memo lives. Symbol-keyed so it cannot collide. */
const MEMO = Symbol('tenantAccessDecisions');

interface MemoisedRequest extends Request {
  [MEMO]?: Map<string, Promise<TenantAccessDecision>>;
  /** The decision that admitted this request, for downstream consumers. */
  accessDecision?: TenantAccessDecision;
}

/**
 * Resolve a tenant access decision ONCE per request.
 *
 * `SubscriptionAccessGuard` and `FeatureGuard` both run on every gated route
 * and both need the same answer. Before this memo they each resolved
 * independently — and `FeatureGuard` did so through an 8-query
 * `resolveTenant()` — so the hottest path in the API paid for the same
 * decision twice, by two different code paths that could disagree.
 *
 * The PROMISE is cached, not the value, so two concurrent callers within a
 * request share one resolution instead of racing to compute it.
 */
export async function resolveForRequest(
  request: Request,
  access: AccessControlService,
  tenantId: string,
  featureKey: FeatureKey | null,
): Promise<TenantAccessDecision> {
  const req = request as MemoisedRequest;
  const memo = (req[MEMO] ??= new Map());
  const cacheKey = featureKey ?? '\u0000tenant-wide';

  let pending = memo.get(cacheKey);
  if (!pending) {
    pending = access.resolve(tenantId, featureKey);
    memo.set(cacheKey, pending);
  }

  const decision = await pending;
  // Last writer wins: the feature-scoped decision is the more specific one and
  // runs later (FeatureGuard is registered after SubscriptionAccessGuard), so
  // downstream code sees the decision that actually admitted the route.
  req.accessDecision = decision;
  return decision;
}

/**
 * DELETE is deliberately NOT gated by the grace-expired billable-action
 * refusal (FND-031/T082): removing something never increases usage or bills
 * the tenant, so blocking it during grace-expired would only make cleanup
 * harder for no protective purpose.
 */
const BILLABLE_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** True for the methods that create or change data (not reads, not DELETE). */
export function isBillableMethod(request: Request): boolean {
  return BILLABLE_METHODS.has((request.method ?? '').toUpperCase());
}

const BILLABLE_MEMO = Symbol('tenantBillableWrite');

interface BillableMemoRequest extends Request {
  [BILLABLE_MEMO]?: Promise<boolean>;
}

/**
 * The ONE grace-expired write refusal (FND-031/T082), shared by every global
 * entitlement guard.
 *
 * It used to live only in `SubscriptionAccessGuard`, so a controller that
 * carried `@RequireFeature(...)` WITHOUT `@RequireActiveSubscription()`
 * (branches, workflows, integrations, API keys, webhook endpoints, WhatsApp
 * onboarding, report export) kept accepting writes from a clinic whose
 * subscription was GRACE_EXPIRED. Both guards now call this, and the memo makes
 * the answer a single read per request when a route carries both decorators.
 *
 * Reads and DELETE are untouched. Not subject to the shadow rollout switch —
 * the write gate never was.
 */
export async function assertBillableWriteAllowed(
  request: Request,
  access: AccessControlService,
  tenantId: string,
): Promise<void> {
  if (!isBillableMethod(request)) return;

  const req = request as BillableMemoRequest;
  req[BILLABLE_MEMO] ??= access.isBillableAllowed(tenantId);
  if (!(await req[BILLABLE_MEMO])) {
    throw new AppError(ErrorCode.SUBSCRIPTION_GRACE_EXPIRED);
  }
}

/** The decision that admitted the current request, if a guard resolved one. */
export function decisionFor(
  request: Request,
): TenantAccessDecision | undefined {
  return (request as MemoisedRequest).accessDecision;
}
