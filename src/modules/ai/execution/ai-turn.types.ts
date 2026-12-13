import type { AiAgent } from '../../../entities/AI Agent/AiAgent';
import type { AiExecutionTransport } from '../ai-execution.service';
import type { AiRagService } from '../ai-rag.service';
import type { AiProviderFactory } from '../providers/ai-provider.factory';
import type {
  AiChatMessage,
  AiToolDefinition,
} from '../providers/ai-provider.interface';
import type { AiModelRouterService } from '../routing/ai-model-router.service';
import type { findModel } from '../routing/ai-model-registry';
import type { ToolContext } from '../tools/ai-tool-dispatch.service';
import { PRICING_STATUS } from '../cost/ai-price-catalog.service';
import { AI_FEATURE, type AiFeature } from './ai-execution.constants';
import {
  DEFAULT_PROCESSING_DESCRIPTOR,
  type ProcessingDescriptor,
} from './ai-processing-policy.service';
import { AI_COST_OWNER, AiCostOwner } from '../cost/ai-usage-ledger';

/**
 * CQ-01: the data the two turn transports (`sendMessage`, `streamMessage`)
 * share. The pipeline stages live on `AiExecutionService`; these are the three
 * things they pass between each other.
 *
 *  - `TurnState`  what the FAILURE path needs, filled in as the turn advances.
 *  - `TurnPlan`   everything assembled BEFORE the first provider call.
 *  - `TurnRun`    running totals while the tool loop executes.
 */

/** Running cost/usage accounting for one turn (all provider rounds together). */
export interface TurnAccounting {
  cachedInputTokens: number;
  cachedRequestCount: number;
  providerAttempts: number;
  toolLoops: number;
  costMicrousd: bigint | null;
  pricingStatus: 'PRICED' | 'UNPRICED';
}

/**
 * Facts the catch block needs to unwind a turn correctly. Each field is set at
 * the exact point the old inline `let` was, so a turn that fails early reports
 * the same thing it always did.
 */
export interface TurnState {
  requestClaimed: boolean;
  providerStarted: boolean;
  /** The 1-token quota reservation is held and must be released on failure. */
  quotaReserved: boolean;
  /** Units held by the reservation (an up-front estimate, 1 in the tail of the allowance). */
  quotaReservedUnits: number;
  quotaFundedBy: 'plan' | 'credit' | 'none';
  /**
   * The durable `ai_quota_reservations` row holding the reservation, so a turn
   * whose process dies is still settled by the recovery sweep. Null before
   * admission (and for a reservation this build could not record).
   */
  quotaReservationId: string | null;
  routeForMetric: string;
  /** The logical AI_FEATURE for the turn (coarse, policy-facing). */
  featureForMetric: AiFeature;
  processing: ProcessingDescriptor;
  modelForMetric: string;
  providerForMetric: string;
  /**
   * F-20: WHO the cost/usage rows of this turn are attributed to. The
   * conversation tenant unless a guest has chosen a clinic.
   */
  meterTenantId: string;
  /**
   * Who pays for this turn. PLATFORM for an anonymous visitor on the public
   * booking assistant (its plan meter is the guest-discovery tenant, never the
   * clinic), CLINIC otherwise. Every ledger row of the turn carries it, so the
   * clinic's screens can never include the platform's booking usage, even after
   * F-20 has attributed the turn to the clinic the visitor chose.
   */
  costOwner: AiCostOwner;
  /**
   * Provider-reported tokens (prompt + completion) already recorded in the
   * ledger for this turn. A turn that fails after some rounds still consumed
   * them, so `failTurn` settles the plan meter to this figure instead of
   * releasing it to zero. Otherwise the meter falls below the ledger and the
   * provider's bill.
   */
  providerTokens: number;
}

export function newTurnState(tenantId: string): TurnState {
  return {
    requestClaimed: false,
    providerStarted: false,
    quotaReserved: false,
    quotaReservedUnits: 1,
    quotaFundedBy: 'plan',
    quotaReservationId: null,
    routeForMetric: 'ai.chat.api',
    featureForMetric: AI_FEATURE.CHAT,
    processing: DEFAULT_PROCESSING_DESCRIPTOR,
    modelForMetric: 'noop',
    providerForMetric: 'unknown',
    meterTenantId: tenantId,
    costOwner: AI_COST_OWNER.CLINIC,
    providerTokens: 0,
  };
}

export interface EmbedTiming {
  embeddingMs?: number;
  embeddingTokens?: number;
  embeddingCacheHits?: number;
  retrievalMode?: 'vector' | 'keyword';
}

/** Everything assembled before the first provider call. */
export interface TurnPlan {
  state: TurnState;
  tenantId: string;
  aiConversationId: string;
  requestKey: string;
  channel: AiExecutionTransport;
  turnStart: number;
  agent: AiAgent | undefined;
  /** The unified-timeline conversation this AI session mirrors into, if any. */
  linkedConversationId: string | undefined;
  chunks: Awaited<ReturnType<AiRagService['retrieve']>>;
  embedTiming: EmbedTiming;
  ragRetrievalMs: number;
  /** The assembled prompt (system + context + history + user). */
  messages: AiChatMessage[];
  tools: AiToolDefinition[];
  /** Prompt tokens the budget truncated while assembling. */
  truncatedPromptTokens: number;
  model: ReturnType<AiModelRouterService['resolve']>['model'];
  modelDefinition: ReturnType<typeof findModel> | undefined;
  /** `ai.chat.<channel>` — the finer, per-surface key. */
  route: string;
  temperature: number;
  /** Core + clinic text: what the disclosure check must keep from being recited. */
  effectiveSystemPrompt: string;
  /** F-10: the redirect a code reply is swapped for (public/WhatsApp only). */
  scopeRedirect: string | undefined;
  provider: ReturnType<AiProviderFactory['resolve']>;
  toolCtx: ToolContext;
}

/** Running totals while the provider/tool loop executes. */
export interface TurnRun {
  messages: AiChatMessage[];
  truncatedPromptTokens: number;
  promptTokens: number;
  completionTokens: number;
  lastModel: string;
  fallback: boolean;
  /** The final reply text (already disclosure-checked). */
  content: string;
  /** False until a provider reports real usage (streams may not). */
  usageFromProvider: boolean;
  /** AI-009: the disclosure check tripped and redacted this turn's reply. */
  promptDisclosureBlocked: boolean;
  toolCallsCount: number;
  toolSuccessCount: number;
  toolFailureCount: number;
  toolCallsTruncated: number;
  toolExecMs: number;
  lastTool: { name: string; result: Record<string, unknown> } | undefined;
  accounting: TurnAccounting;
  streamed: boolean;
  firstTokenMs: number | undefined;
  streamingDurationMs: number | undefined;
}

export function newTurnRun(plan: TurnPlan): TurnRun {
  return {
    messages: plan.messages,
    truncatedPromptTokens: plan.truncatedPromptTokens,
    promptTokens: 0,
    completionTokens: 0,
    lastModel: plan.model ?? 'noop',
    fallback: false,
    content: '',
    usageFromProvider: false,
    promptDisclosureBlocked: false,
    toolCallsCount: 0,
    toolSuccessCount: 0,
    toolFailureCount: 0,
    toolCallsTruncated: 0,
    toolExecMs: 0,
    lastTool: undefined,
    accounting: {
      cachedInputTokens: 0,
      cachedRequestCount: 0,
      providerAttempts: 0,
      toolLoops: 0,
      costMicrousd: 0n,
      pricingStatus: PRICING_STATUS.PRICED,
    },
    streamed: false,
    firstTokenMs: undefined,
    streamingDurationMs: undefined,
  };
}
