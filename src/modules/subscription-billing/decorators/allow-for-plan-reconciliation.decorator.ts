import {
  createParamDecorator,
  ExecutionContext,
  SetMetadata,
} from '@nestjs/common';

import type { PlanFitResourceKey } from '../plan-fit.resources';
import { ALLOW_FOR_PLAN_RECONCILIATION_KEY } from '../guards/reconciliation-key';
import { isPlanReconciliationRequest } from '../guards/reconciliation-request';

/**
 * Lets a LOCKED clinic reach this one handler while it is over the limit of any
 * of `resources` for the plan it is trying to activate, so it can get back inside
 * it. Whether it may is `AccessControlService.permitsPlanReconciliation`'s answer;
 * this only marks which handlers may ask.
 *
 * Method-level only, and only for reading and removing (plus the few operations a
 * removal is blocked on). `plan-reconciliation-coverage.spec.ts` pins the list.
 */
export const AllowForPlanReconciliation = (
  ...resources: PlanFitResourceKey[]
): MethodDecorator => SetMetadata(ALLOW_FOR_PLAN_RECONCILIATION_KEY, resources);

/**
 * True when the request was admitted ONLY to reconcile, so the handler narrows
 * what it does.
 */
export const IsPlanReconciliation = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): boolean =>
    isPlanReconciliationRequest(ctx.switchToHttp().getRequest()),
);
