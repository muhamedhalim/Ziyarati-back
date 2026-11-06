import { AppError, ErrorCode } from '../../common/errors';
import { FeatureKey } from './feature-registry';
import { TenantAccessDecision } from './tenant-access-decision';

/**
 * The error a refused decision becomes — in ONE place, for every enforcement
 * point (HTTP guards, `assertAccess`, metering).
 *
 *  - The clinic itself is not in good standing (never approved, rejected,
 *    suspended, deactivated): the same tenant-not-allowed 403 that
 *    `ActiveTenantGuard` has always returned, so a suspended clinic is told
 *    its account is blocked rather than being sent to "choose a plan".
 *  - Otherwise a billing refusal: NO_ACTIVE_SUBSCRIPTION, whose public payload
 *    carries only the access source and the capability — the subscription
 *    state stays in `internalContext` (server logs) and is never returned.
 */
export function accessDeniedError(
  decision: Pick<TenantAccessDecision, 'source' | 'reason' | 'tenantBlock'>,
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
  return new AppError(ErrorCode.NO_ACTIVE_SUBSCRIPTION, {
    publicContext: { source: decision.source, featureKey },
    internalContext: { reason: decision.reason },
  });
}
