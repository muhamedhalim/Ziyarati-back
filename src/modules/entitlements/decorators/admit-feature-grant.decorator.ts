import { SetMetadata } from '@nestjs/common';

import { FeatureKey } from '../feature-registry';

export const ADMIT_FEATURE_GRANT_KEY = 'admitFeatureGrant';

/**
 * For a `@RequireActiveSubscription()` route that belongs to NO plan capability
 * (any plan may use it): a super-admin per-feature grant of `featureKey` also
 * admits a clinic that has no subscription.
 *
 * Unlike `@RequireFeature`, the capability is never REQUIRED — a clinic with
 * platform access passes whether or not its plan includes it. It only keeps the
 * grant-only clinic from losing a route its grant used to open. A clinic that is
 * not in good standing is still refused: grants never apply to it.
 */
export const AdmitFeatureGrant = (featureKey: FeatureKey) =>
  SetMetadata(ADMIT_FEATURE_GRANT_KEY, featureKey);
