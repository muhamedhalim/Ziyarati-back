import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';

import { SubscriptionController } from './subscription.controller';
import { PlatformBillingAdminController } from './platform-billing-admin.controller';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';

/**
 * The authorization shape of the trial-messaging routes, pinned so a refactor
 * cannot silently loosen it. The behavioural proof (a real 403 for a real
 * role) is `test/trial-engagement.e2e-spec.ts`; this one is cheap and runs in
 * the unit suite.
 */
describe('free-trial routes — authorization metadata', () => {
  const proto = SubscriptionController.prototype as unknown as Record<
    string,
    object
  >;
  const perms = (name: string) =>
    Reflect.getMetadata(PERMISSIONS_KEY, proto[name]);
  const throttle = (name: string) =>
    Reflect.getMetadata('THROTTLER:LIMITdefault', proto[name]);
  const route = (name: string) => ({
    path: Reflect.getMetadata('path', proto[name]),
    method: Reflect.getMetadata('method', proto[name]),
  });

  it('the owner routes sit behind PermissionsGuard at class level', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, SubscriptionController),
    ).toContain(PermissionsGuard);
  });

  it('eligibility is readable with subscription.read', () => {
    expect(route('getTrialEligibility')).toEqual({
      path: 'trial-eligibility',
      method: RequestMethod.GET,
    });
    expect(perms('getTrialEligibility')).toEqual([
      PERMISSION.SUBSCRIPTION_READ,
    ]);
  });

  it('reading and submitting feedback both need subscription.manage', () => {
    expect(route('getTrialFeedback')).toEqual({
      path: 'trial-feedback',
      method: RequestMethod.GET,
    });
    expect(route('submitTrialFeedback')).toEqual({
      path: 'trial-feedback',
      method: RequestMethod.PUT,
    });
    expect(perms('getTrialFeedback')).toEqual([PERMISSION.SUBSCRIPTION_MANAGE]);
    expect(perms('submitTrialFeedback')).toEqual([
      PERMISSION.SUBSCRIPTION_MANAGE,
    ]);
  });

  it('submitting is throttled, and not at the lenient platform default', () => {
    const limit = throttle('submitTrialFeedback');
    expect(typeof limit).toBe('number');
    // The ceiling is lifted only under NODE_ENV=test; assert the production figure.
    expect(
      jest.requireActual('./trial-feedback.throttle').TRIAL_FEEDBACK_LIMIT,
    ).toBe(10);
  });

  it('the platform trial endpoints inherit the super-admin-only guard', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, PlatformBillingAdminController),
    ).toContain(RolesGuard);
    expect(
      Reflect.getMetadata(ROLES_KEY, PlatformBillingAdminController),
    ).toEqual([ROLE.SUPER_ADMIN]);
    const adminProto =
      PlatformBillingAdminController.prototype as unknown as Record<
        string,
        object
      >;
    for (const name of [
      'listTrialEngagement',
      'listTrialMessages',
      'listTrialFeedback',
    ]) {
      // Not opened up per-method: no method-level roles that could override the class's.
      expect(Reflect.getMetadata(ROLES_KEY, adminProto[name])).toBeUndefined();
    }
  });
});
