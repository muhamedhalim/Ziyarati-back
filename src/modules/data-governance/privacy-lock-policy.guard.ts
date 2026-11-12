import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';

import { ROLE } from '../../rbac/rbac.constants';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { accessDeniedError } from '../subscription-billing/access-denial';

/**
 * Who may use the privacy (data-subject) routes while a clinic is LOCKED for billing
 * (subscription audit 2026-11-11, SUB-06 - owner decision recorded here).
 *
 * THE POLICY
 *  - A locked clinic keeps NO operational access. The privacy routes are the single deliberate
 *    exception, because a patient's right to see, correct, restrict or erase their data is a legal
 *    duty that does not lapse with a subscription.
 *  - The exception is as narrow as it can be made:
 *      1. ONLY the clinic OWNER. While the clinic has access the controller admits owner and manager
 *         (a manager handles requests day to day); a locked clinic is a billing/legal situation and
 *         belongs to the accountable person, so a manager is refused until access is restored.
 *      2. ONLY these routes (`privacy/requests`). They are tenant-scoped, patient-scoped and
 *         audited; nothing else - patient lists, charts, appointments, the dashboard - opens up.
 *      3. ONLY for a billing lock. A clinic that is not in good standing at all (pending, rejected,
 *         suspended, deactivated) is refused exactly as every other route refuses it.
 *  - Nothing here widens what the routes return: they return the request register and, when a
 *    request is fulfilled, that one patient's own data - never clinic-wide operational data.
 *
 * It makes no access decision of its own: it asks `AccessControlService` for the tenant-wide
 * decision (`featureKey` null - a per-feature grant must not stand in for a subscription) and
 * enforces the answer, with the same error every other refusal uses.
 */
@Injectable()
export class PrivacyLockPolicyGuard implements CanActivate {
  constructor(private readonly access: AccessControlService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user as AuthenticatedUser | undefined;
    // No tenant (platform operator) is not this guard's concern; RolesGuard has already
    // decided whether such a principal may use the route at all.
    if (!user?.tenantId) return true;

    const decision = await this.access.resolve(user.tenantId, null);
    if (decision.allowed) return true; // full access: owner and manager, as the controller declares
    if (decision.tenantBlock) throw accessDeniedError(decision, null);
    if (user.roles.includes(ROLE.OWNER)) return true; // billing lock: the owner keeps the legal routes
    throw accessDeniedError(decision, null);
  }
}
