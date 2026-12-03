import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { AiKnowledgeController } from './ai-knowledge.controller';
import { AiKnowledgeBaseController } from '../ai-knowledge-base.controller';
import { AiTrainingFileController } from '../ai-training-file.controller';
import { AiAgentController } from '../ai-agent.controller';
import { AiPromptController } from '../ai-prompt.controller';
import { AiConversationController } from '../ai-conversation.controller';
import { AiAnalyticsController } from '../ai-analytics.controller';
import { HandoverRequestController } from '../handover-request.controller';
import { SubscriptionAccessGuard } from '../../subscription-billing/guards/subscription-access.guard';
import { FeatureGuard } from '../../subscription-billing/guards/feature.guard';
import { AccessControlService } from '../../subscription-billing/access-control.service';
import {
  FeatureKey,
  RESOURCE_LIMIT_FEATURE,
} from '../../subscription-billing/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
  TenantAccessDecision,
} from '../../subscription-billing/tenant-access-decision';
import { ErrorCode } from '../../../common/errors';

/**
 * Clinic knowledge is open to EVERY subscription plan; running the AI is not.
 * The real guards run against the real route metadata; only the access
 * decision is stubbed.
 */
type Clinic = 'plan-without-ai' | 'plan-with-ai' | 'locked' | 'ai-grant-only';

function decisionFor(
  clinic: Clinic,
  featureKey: FeatureKey | null,
): TenantAccessDecision {
  const base = {
    tenantId: 't1',
    featureKey,
    subscriptionId: 'sub-1',
    planId: 'plan-1',
  };
  const allowed: TenantAccessDecision = {
    ...base,
    allowed: true,
    source: AccessSource.ACTIVE_SUBSCRIPTION,
    quotaPolicy: QuotaPolicy.PLAN_ENFORCED,
  };
  const denied: TenantAccessDecision = {
    ...base,
    allowed: false,
    source: AccessSource.DENIED,
    quotaPolicy: QuotaPolicy.BLOCKED,
    reason: 'no access',
  };
  const aiKey = featureKey === FeatureKey.AI_ASSISTANT;
  switch (clinic) {
    case 'plan-with-ai':
      return allowed;
    case 'plan-without-ai':
      return aiKey ? { ...denied, notInPlan: true } : allowed;
    case 'locked':
      return denied;
    case 'ai-grant-only':
      return aiKey
        ? { ...allowed, source: AccessSource.FEATURE_OVERRIDE }
        : denied;
  }
}

type Ctor = { name: string; prototype: unknown };

async function request(
  clinic: Clinic,
  controller: Ctor,
  method: string,
  verb: string,
): Promise<'ok' | ErrorCode> {
  const access = {
    resolve: jest.fn(async (_t: string, key: FeatureKey | null) =>
      decisionFor(clinic, key),
    ),
    shouldBlock: () => true,
    isBillableAllowed: jest.fn().mockResolvedValue(true),
    permitsPlanReconciliation: jest.fn().mockResolvedValue(false),
  } as unknown as AccessControlService;
  const handler = (controller.prototype as Record<string, unknown>)[method];
  expect(typeof handler).toBe('function');
  const req = { method: verb, path: '/', user: { tenantId: 't1' } };
  const context = {
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  const reflector = new Reflector();
  try {
    await new SubscriptionAccessGuard(reflector, access).canActivate(context);
    await new FeatureGuard(reflector, access).canActivate(context);
    return 'ok';
  } catch (err) {
    return (
      (err as { errorCode?: ErrorCode; code?: ErrorCode }).errorCode ??
      (err as { code: ErrorCode }).code
    );
  }
}

const OPEN: Array<[Ctor, string, string]> = [
  [AiKnowledgeController, 'overview', 'GET'],
  [AiKnowledgeController, 'clinicData', 'GET'],
  [AiKnowledgeController, 'template', 'GET'],
  [AiKnowledgeController, 'saveTemplate', 'PUT'],
  [AiTrainingFileController, 'findAll', 'GET'],
  [AiTrainingFileController, 'findOne', 'GET'],
  [AiTrainingFileController, 'getText', 'GET'],
  [AiTrainingFileController, 'uploadContent', 'POST'],
  [AiTrainingFileController, 'createText', 'POST'],
  [AiTrainingFileController, 'updateText', 'PATCH'],
  [AiTrainingFileController, 'upload', 'POST'],
  [AiTrainingFileController, 'update', 'PATCH'],
  [AiTrainingFileController, 'process', 'POST'],
  [AiTrainingFileController, 'reprocess', 'POST'],
  [AiTrainingFileController, 'remove', 'DELETE'],
  [AiKnowledgeBaseController, 'findAll', 'GET'],
  [AiKnowledgeBaseController, 'findOne', 'GET'],
  [AiKnowledgeBaseController, 'remove', 'DELETE'],
];

/** Routes that embed immediately: AI work, so the plan still decides. */
const AI_WORK: Array<[Ctor, string, string]> = [
  [AiKnowledgeController, 'search', 'POST'],
  [AiKnowledgeBaseController, 'create', 'POST'],
  [AiKnowledgeBaseController, 'update', 'PATCH'],
  [AiKnowledgeBaseController, 'rebuild', 'POST'],
];

const OTHER_AI: Array<[Ctor, string, string]> = [
  AiAgentController,
  AiPromptController,
  AiConversationController,
  AiAnalyticsController,
  HandoverRequestController,
].map((c) => [c, 'findAll', 'GET'] as [Ctor, string, string]);

const label = (rows: Array<[Ctor, string, string]>) =>
  rows.map(([c, m, v]) => [`${c.name}.${m}`, c, m, v] as const);

describe('knowledge access by subscription plan', () => {
  describe('a plan WITHOUT ai.assistant', () => {
    it.each(label(OPEN))('allows %s', async (_n, c, m, v) => {
      await expect(request('plan-without-ai', c, m, v)).resolves.toBe('ok');
    });

    it.each(label(AI_WORK))('still refuses %s', async (_n, c, m, v) => {
      await expect(request('plan-without-ai', c, m, v)).resolves.toBe(
        ErrorCode.FEATURE_NOT_IN_PLAN,
      );
    });

    it.each(OTHER_AI.map((r) => [r[0].name, ...r] as const))(
      'still refuses the other AI surface %s',
      async (_n, controller, _method, verb) => {
        // Any route of the controller: the gate is declared on the class.
        const method = Object.getOwnPropertyNames(
          controller.prototype as object,
        ).find((m) => m !== 'constructor')!;
        await expect(
          request('plan-without-ai', controller, method, verb),
        ).resolves.toBe(ErrorCode.FEATURE_NOT_IN_PLAN);
      },
    );
  });

  it.each(label([...OPEN, ...AI_WORK]))(
    'a plan WITH ai.assistant keeps %s',
    async (_n, c, m, v) => {
      await expect(request('plan-with-ai', c, m, v)).resolves.toBe('ok');
    },
  );

  it.each(label([...OPEN, ...AI_WORK]))(
    'a locked or suspended clinic is still refused %s',
    async (_n, c, m, v) => {
      await expect(request('locked', c, m, v)).resolves.not.toBe('ok');
    },
  );

  it.each(label([...OPEN, ...AI_WORK]))(
    'a super-admin AI grant without a subscription keeps %s',
    async (_n, c, m, v) => {
      await expect(request('ai-grant-only', c, m, v)).resolves.toBe('ok');
    },
  );

  it('the knowledge file caps no longer depend on the AI capability', () => {
    expect(RESOURCE_LIMIT_FEATURE.trainingFiles).toBe(
      FeatureKey.CORE_WORKSPACE,
    );
    expect(RESOURCE_LIMIT_FEATURE.knowledgeBaseFiles).toBe(
      FeatureKey.CORE_WORKSPACE,
    );
    expect(RESOURCE_LIMIT_FEATURE.aiRequests).toBe(FeatureKey.AI_ASSISTANT);
  });
});
