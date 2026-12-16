import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import type { AccessControlService } from '../access-control.service';
import type { FeatureKey } from '../../entitlements/feature-registry';
import type { PlanFitResourceKey } from '../plan-fit.resources';
import { ALLOW_FOR_PLAN_RECONCILIATION_KEY } from './reconciliation-key';

/** Symbol-keyed so neither can collide with anything a client can set. */
const MEMO = Symbol('planReconciliationAnswers');
const ADMITTED = Symbol('planReconciliationAdmitted');

interface ReconciliationRequest {
  [MEMO]?: Map<string, Promise<boolean>>;
  [ADMITTED]?: boolean;
}

/**
 * Asked by a guard that is about to refuse a request: may it go through anyway so
 * an over-limit clinic can reduce its usage? Only a handler carrying
 * `@AllowForPlanReconciliation` is ever asked about, and the answer is resolved
 * once per request across both global guards.
 */
export async function admitForPlanReconciliation(
  reflector: Reflector,
  context: ExecutionContext,
  access: AccessControlService,
  tenantId: string,
  featureKey: FeatureKey | null,
): Promise<boolean> {
  // The handler only: a class-level mark would open routes nobody reviewed.
  const resources = reflector.getAllAndOverride<PlanFitResourceKey[]>(
    ALLOW_FOR_PLAN_RECONCILIATION_KEY,
    [context.getHandler()],
  );
  if (!Array.isArray(resources) || resources.length === 0) return false;

  const request = context
    .switchToHttp()
    .getRequest<Request>() as unknown as ReconciliationRequest;
  const memo = (request[MEMO] ??= new Map());
  const key = featureKey ?? '';
  let answer = memo.get(key);
  if (!answer) {
    answer = access.permitsPlanReconciliation(tenantId, resources, featureKey);
    memo.set(key, answer);
  }
  if (!(await answer)) return false;
  request[ADMITTED] = true;
  return true;
}

export function isPlanReconciliationRequest(request: object): boolean {
  return (request as ReconciliationRequest)[ADMITTED] === true;
}
