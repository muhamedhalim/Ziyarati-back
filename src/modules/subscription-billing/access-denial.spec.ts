import { accessDeniedError } from './access-denial';
import { AccessSource } from '../entitlements/tenant-access-decision';
import { FeatureKey } from '../entitlements/feature-registry';
import { ErrorCode } from '../../common/errors';

/**
 * One place decides which error a refused decision becomes (TE-12): a clinic
 * out of good standing, a paying clinic whose plan lacks the capability, and a
 * clinic with no platform access at all must each get a different, accurate code.
 */
describe('accessDeniedError', () => {
  const base = { source: AccessSource.DENIED, reason: 'internal detail' };

  it('FORBIDDEN for a clinic that is not in good standing, whatever else is set', () => {
    const err = accessDeniedError(
      {
        ...base,
        tenantBlock: { approvalStatus: 'SUSPENDED', isActive: false },
        notInPlan: true,
      },
      FeatureKey.CRM,
    );
    expect(err.code).toBe(ErrorCode.FORBIDDEN);
  });

  it('FEATURE_NOT_IN_PLAN for a paying clinic whose plan lacks the capability', () => {
    const err = accessDeniedError({ ...base, notInPlan: true }, FeatureKey.CRM);
    expect(err.code).toBe(ErrorCode.FEATURE_NOT_IN_PLAN);
    expect(err.publicContext).toEqual({
      source: AccessSource.DENIED,
      featureKey: FeatureKey.CRM,
    });
  });

  it('never leaks the internal reason to the client', () => {
    const err = accessDeniedError({ ...base, notInPlan: true }, FeatureKey.CRM);
    expect(JSON.stringify(err.publicContext)).not.toContain('internal detail');
  });

  it('NO_ACTIVE_SUBSCRIPTION when there is no access at all', () => {
    const err = accessDeniedError(base, FeatureKey.CRM);
    expect(err.code).toBe(ErrorCode.NO_ACTIVE_SUBSCRIPTION);
  });

  it('NO_ACTIVE_SUBSCRIPTION for a tenant-wide check even if flagged (no capability to name)', () => {
    const err = accessDeniedError({ ...base, notInPlan: true }, null);
    expect(err.code).toBe(ErrorCode.NO_ACTIVE_SUBSCRIPTION);
  });
});
