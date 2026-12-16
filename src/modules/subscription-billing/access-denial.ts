import { AppError, ErrorCode } from '../../common/errors';
import { FeatureKey } from '../entitlements/feature-registry';
import { TenantAccessDecision } from '../entitlements/tenant-access-decision';

/**
 * The error a refused decision becomes — in ONE place, for every enforcement
 * point (HTTP guards, `assertAccess`, metering).
 *
 *  - The clinic itself is not in good standing (never approved, rejected,
 *    suspended, deactivated): the same tenant-not-allowed 403 that
 *    `ActiveTenantGuard` has always returned, so a suspended clinic is told
 *    its account is blocked rather than being sent to "choose a plan".
 *  - A clinic that pays but whose plan lacks this capability: FEATURE_NOT_IN_PLAN
 *    (same 403 and the same public payload shape as the next case).
 *  - Otherwise a billing refusal: NO_ACTIVE_SUBSCRIPTION, whose public payload
 *    carries only the access source and the capability — the subscription
 *    state stays in `internalContext` (server logs) and is never returned.
 */
export function accessDeniedError(
  decision: Pick<
    TenantAccessDecision,
    'source' | 'reason' | 'tenantBlock' | 'lapsed' | 'notInPlan'
  >,
  featureKey: FeatureKey | null,
): AppError {
  if (decision.tenantBlock) {
    return new AppError(ErrorCode.FORBIDDEN, {
      message: 'Your clinic is not currently allowed to access this resource.',
      publicContext: {
        tenantStatus: decision.tenantBlock.approvalStatus,
        isActive: decision.tenantBlock.isActive,
      },
      internalContext: { reason: decision.reason },
    });
  }
  if (decision.notInPlan && featureKey) {
    return new AppError(ErrorCode.FEATURE_NOT_IN_PLAN, {
      publicContext: { source: decision.source, featureKey },
      internalContext: { reason: decision.reason },
    });
  }
  return new AppError(ErrorCode.NO_ACTIVE_SUBSCRIPTION, {
    // `lapsed` is only present when a PAID subscription ran out of grace (D2),
    // so the client can say "renew" instead of "choose a plan". Same code, so
    // every existing client handler keeps working.
    publicContext: {
      source: decision.source,
      featureKey,
      ...(decision.lapsed ? { lapsed: true } : {}),
    },
    internalContext: { reason: decision.reason },
  });
}
