import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';

import { PlatformBillingAdminController } from './platform-billing-admin.controller';
import { PlatformTenantSubscriptionController } from './platform-tenant-subscription.controller';
import { MfaStepUpGuard } from '../auth/guards/mfa-step-up.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { ROLE } from '../../rbac/rbac.constants';

/**
 * The authorization shape of the platform subscription controls (SUB-07 / SUB-21),
 * pinned so a refactor cannot loosen it: the behavioural proof is
 * `test/platform-subscription-admin.e2e-spec.ts`; this one is cheap and runs in
 * the unit suite.
 *
 * Every route that CHANGES a clinic's access or the plan catalogue needs the
 * second-factor step-up (when `MFA_STEP_UP_ENABLED`), exactly like the existing
 * free-access override and billing-mode routes.
 */
type Ctor = { prototype: object };

function routes(controller: Ctor) {
  const proto = controller.prototype as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
    .map((name) => ({
      name,
      method: Reflect.getMetadata('method', proto[name] as object) as
        | RequestMethod
        | undefined,
      path: Reflect.getMetadata('path', proto[name] as object) as string,
      guards: (Reflect.getMetadata(GUARDS_METADATA, proto[name] as object) ??
        []) as unknown[],
    }))
    .filter((r) => r.method !== undefined);
}

describe('platform subscription controls — authorization metadata', () => {
  it('the clinic subscription controller is super-admin only, at class level', () => {
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        PlatformTenantSubscriptionController,
      ),
    ).toContain(RolesGuard);
    expect(
      Reflect.getMetadata(ROLES_KEY, PlatformTenantSubscriptionController),
    ).toEqual([ROLE.SUPER_ADMIN]);
  });

  it('is mounted under platform/billing/tenants/:tenantId', () => {
    expect(
      Reflect.getMetadata('path', PlatformTenantSubscriptionController),
    ).toBe('platform/billing/tenants/:tenantId');
  });

  it('every mutation of a clinic subscription / trial needs the MFA step-up; the read does not', () => {
    const all = routes(PlatformTenantSubscriptionController);
    expect(
      all.map((r) => `${RequestMethod[r.method!]} ${r.path}`).sort(),
    ).toEqual(
      [
        'GET subscription',
        'POST subscription/assign',
        'POST subscription/cancel',
        'POST subscription/change-plan',
        'POST subscription/renew',
        'POST subscription/suspend',
        'POST subscription/unsuspend',
        'POST trial/extend',
      ].sort(),
    );
    for (const r of all) {
      const mutation = r.method !== RequestMethod.GET;
      expect([r.name, r.guards.includes(MfaStepUpGuard)]).toEqual([
        r.name,
        mutation,
      ]);
    }
  });

  it('creating, editing, activating, deactivating and DELETING a plan need the MFA step-up too (SUB-21)', () => {
    const planRoutes = routes(PlatformBillingAdminController).filter((r) =>
      /^plans/.test(r.path),
    );
    const mutations = planRoutes.filter((r) => r.method !== RequestMethod.GET);
    expect(
      mutations.map((r) => `${RequestMethod[r.method!]} ${r.path}`).sort(),
    ).toEqual(
      [
        'DELETE plans/:id',
        'PATCH plans/:id',
        'POST plans',
        'POST plans/:id/activate',
        'POST plans/:id/deactivate',
      ].sort(),
    );
    for (const r of mutations) {
      expect([r.name, r.guards.includes(MfaStepUpGuard)]).toEqual([
        r.name,
        true,
      ]);
    }
  });
});
