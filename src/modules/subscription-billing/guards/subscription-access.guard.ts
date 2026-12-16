import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { REQUIRE_ACTIVE_SUBSCRIPTION_KEY } from '../../entitlements/decorators/require-active-subscription.decorator';
import { REQUIRE_FEATURE_KEY } from '../../entitlements/decorators/require-feature.decorator';
import { ADMIT_FEATURE_GRANT_KEY } from '../../entitlements/decorators/admit-feature-grant.decorator';
import { AccessControlService } from '../access-control.service';
import { FeatureKey } from '../../entitlements/feature-registry';
import { AccessSource } from '../../entitlements/tenant-access-decision';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { accessDeniedError } from '../access-denial';

import {
  assertBillableWriteAllowed,
  resolveForRequest,
} from './request-access';
import { admitForPlanReconciliation } from './reconciliation-request';

/**
 * Enforces platform access on routes annotated with `@RequireActiveSubscription()`.
 *
 * It makes NO access decision of its own — it asks `AccessControlService` and
 * enforces the answer. That separation is the fix for the original split: this
 * guard used to forward the route's `@RequireFeature()` key only when one
 * happened to be present, which made the super-admin feature-override path
 * reachable on 17 controllers and structurally unreachable on the other 37.
 * Those 37 returned NO_ACTIVE_SUBSCRIPTION to tenants the platform had
 * deliberately granted access to.
 *
 * Registered as a GLOBAL guard (APP_GUARD in AppModule, after JwtAuthGuard so
 * `request.user` is populated): it runs on every request but only acts where
 * the decorator is present, so adding `@RequireActiveSubscription()` to a
 * controller is the entire integration.
 *
 * IMPORTANT: the tenant id is read from `request.user` (set by JwtAuthGuard),
 * NOT from TenantContextService — the ALS principal is only populated by the
 * TenantContextInterceptor, which runs AFTER the guard phase, so a guard
 * reading the ALS context would always see null and silently bypass.
 *
 * No tenant on the principal (super-admin / platform call) is not gated —
 * platform operators are never blocked by tenant billing state.
 */
@Injectable()
export class SubscriptionAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessControlService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<boolean | undefined>(
      REQUIRE_ACTIVE_SUBSCRIPTION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!required) return true; // route not gated

    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user as AuthenticatedUser | undefined;
    // Unauthenticated is handled by JwtAuthGuard; super-admin/no-tenant bypasses.
    if (!user?.tenantId) return true;

    // The same route's declared capability, when it has one. Passing it lets a
    // super-admin per-feature grant stand in for a missing subscription on
    // exactly this route — and only this route.
    const featureKey =
      this.reflector.getAllAndOverride<FeatureKey | undefined>(
        REQUIRE_FEATURE_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? null;

    const decision = await resolveForRequest(
      request,
      this.access,
      user.tenantId,
      featureKey,
    );
    if (
      !decision.allowed &&
      // Rollout switch (plan §18) — in shadow mode the denial is recorded and
      // the request proceeds. See `AccessPolicyModeService`.
      this.access.shouldBlock(decision, {
        surface: 'http',
        detail: `${request.method} ${request.route?.path ?? request.path}`,
      })
    ) {
      // A plan-free route a super-admin grant also opens (@AdmitFeatureGrant).
      if (await this.admittedByGrant(context, request, user.tenantId)) {
        await assertBillableWriteAllowed(request, this.access, user.tenantId);
        return true;
      }
      // A locked, over-limit clinic reducing its usage. No billable-write
      // check: the marked handlers only remove or release.
      if (
        await admitForPlanReconciliation(
          this.reflector,
          context,
          this.access,
          user.tenantId,
          featureKey,
        )
      ) {
        return true;
      }
      throw accessDeniedError(decision, featureKey);
    }

    // FND-031/T082: a lapsed subscription (D2) is already denied above under
    // `enforce`. This is what still refuses its writes when the rollout switch
    // is `shadow` and the denial above was only recorded.
    await assertBillableWriteAllowed(request, this.access, user.tenantId);
    return true;
  }

  private async admittedByGrant(
    context: ExecutionContext,
    request: Request,
    tenantId: string,
  ): Promise<boolean> {
    const grantable = this.reflector.getAllAndOverride<FeatureKey | undefined>(
      ADMIT_FEATURE_GRANT_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!grantable) return false;
    const decision = await resolveForRequest(
      request,
      this.access,
      tenantId,
      grantable,
    );
    return (
      decision.allowed && decision.source === AccessSource.FEATURE_OVERRIDE
    );
  }
}
