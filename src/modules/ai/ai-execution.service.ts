import { AI_CHANNEL } from '../ai-orchestrator/ai-channel.constants';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';

import { AiConversation } from '../../entities/AI Agent/AiConversation';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { Message } from '../../entities/Conversations/Message';
import { AiAgent } from '../../entities/AI Agent/AiAgent';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';

import { AiRagService } from './ai-rag.service';
import { AiProviderFactory } from './providers/ai-provider.factory';
import {
  AiChatMessage,
  AiCompletionResult,
} from './providers/ai-provider.interface';
import { SendMessageDto } from './dto/send-message.dto';
import { UsageService } from '../subscription-billing/usage.service';
import { USAGE_METRIC } from '../subscription-billing/usage-metric';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ConversationExecutionService } from '../conversations/conversation-execution.service';
import {
  AiToolDispatchService,
  ToolContext,
} from './tools/ai-tool-dispatch.service';
import {
  AI_TOOLS,
  AI_TOOL_PERMISSION,
  CROSS_CLINIC_TOOL_NAMES,
  STAFF_LIST_TOOL_PERMISSION,
  WHATSAPP_CHANNEL_TOOL_NAMES,
  WHATSAPP_ONLY_TOOL_NAMES,
} from './tools/ai-tools.constants';
import { AI_WHATSAPP_BOOKING_TOOLS } from './tools/ai-whatsapp-booking-tools.constants';
import {
  AI_PUBLIC_BOOKING_TOOLS,
  BOOKING_CONTEXT_MUTATING_TOOLS,
  PUBLIC_DISCOVERY_TOOL_NAMES,
} from './tools/ai-public-booking-tools.constants';
import { PublicBookingContextService } from '../public-booking/public-booking-context.service';
import {
  AI_ADMIN_TOOLS,
  AI_ADMIN_TOOL_PERMISSION,
  AiAdminToolName,
} from './tools/ai-admin-tools.constants';
import { AiMetricsService } from './ai-metrics.service';
import {
  AI_QUOTA_RESERVATION_KIND,
  AiQuotaReservationService,
} from './execution/ai-quota-reservation.service';
import { MetricsService } from '../../metrics/metrics.service';
import {
  AiToolCall,
  AiToolDefinition,
} from './providers/ai-provider.interface';
import { AI_CONVERSATION_STATUS, AI_MESSAGE_ROLE } from './ai.constants';
import {
  AiFeature,
  featureForChannel,
} from './execution/ai-execution.constants';
import {
  AiProcessingPolicyService,
  ProcessingDescriptor,
} from './execution/ai-processing-policy.service';
import { HandoverCustomerRepliedEvent } from '../../events/handover.events';
import { AiPromptService } from './ai-prompt.service';
import {
  AiPromptBudgetService,
  PromptBudgetTelemetry,
} from './prompt/ai-prompt-budget.service';
import {
  composeClinicDirectives,
  composeClinicInstructions,
  DEFAULT_ASSISTANT_SYSTEM_PROMPT,
  DEFAULT_PUBLIC_BOOKING_SYSTEM_PROMPT,
  DEFAULT_WHATSAPP_SYSTEM_PROMPT,
} from './prompt/default-system-prompt';
import {
  buildDisclosureIndex,
  checkDisclosure,
  type DisclosureIndex,
} from './guardrails/prompt-disclosure';
import {
  looksLikeCode,
  scopeRefusal,
  screenUserMessage,
  type ScopeCategory,
} from './guardrails/scope-guard';
import { describeToday } from './prompt/turn-clock';
import { AiCostLedgerService } from './cost/ai-cost-ledger.service';
import {
  EmbedTiming,
  newTurnRun,
  newTurnState,
  TurnAccounting,
  TurnPlan,
  TurnRun,
  TurnState,
} from './execution/ai-turn.types';
import { AiUsageMeteringService } from './execution/ai-usage-metering.service';
import { AI_COST_OWNER, AiCostOwner } from './cost/ai-usage-ledger';
import { PRICING_STATUS } from './cost/ai-price-catalog.service';
import { AiRequestExecutionService } from './idempotency/ai-request-execution.service';
import { AiModelRouterService } from './routing/ai-model-router.service';
import { findModel } from './routing/ai-model-registry';
import { SystemSettingService } from '../platform/system-setting.service';
import { SettingKey } from '../platform/settings.registry';
import {
  VISIBLE_WHILE_LOCKED,
  clinicIsMarketplaceApproved,
} from '../public-discovery/public-eligibility';

/**
 * Bounds the ROUNDS of tool calls in a turn so a misbehaving model can't spin
 * indefinitely. A turn that spends them all gets ONE more, tool-less completion
 * (see TOOL_BUDGET_SPENT_NOTICE), so a turn makes at most MAX_TOOL_ITERATIONS + 1
 * provider calls.
 */
const MAX_TOOL_ITERATIONS = 4;

/**
 * F-15. What the model is told on the extra, tool-less completion that follows a
 * spent tool budget.
 *
 * WHY THERE IS ONE. The loop used to stop at the end of the LAST tool round and
 * answer with a canned line — so whatever that round did (a booking included) was
 * executed and never shown to the model, and the patient was told nothing about
 * it. The WhatsApp booking chain (branches → doctors/services/insurance →
 * availability → book) needs four tool rounds and then an answer, which is one
 * completion more than the loop allowed: the book call ran on the last round and
 * its outcome was thrown away. Tools are withheld on this completion, so it cannot
 * extend the loop — it can only report.
 */
const TOOL_BUDGET_SPENT_NOTICE =
  'Tool calls are no longer available for this reply. Answer the person now, using only what the tool results above returned. If something is still missing, say exactly what and ask for it. Never say an action succeeded unless a tool result above says so.';

/**
 * F-15. The last resort when even the tool-less completion comes back empty.
 * Deliberately claims nothing — no success, no failure, no time, no promise — and
 * covers both product languages, as the WhatsApp turn-failed fallback does.
 */
const TOOL_LOOP_FALLBACK_TEXT =
  'Sorry, I could not finish that reply. Please send your last message again, or ask to speak with the clinic team.\n' +
  'عذرًا، لم أتمكن من إكمال الرد. يُرجى إعادة إرسال رسالتك الأخيرة أو طلب التحدث مع فريق العيادة.';

/** Provider facts about the inbound message (WhatsApp `wamid`, media type). */
export interface TurnOrigin {
  waMessageId?: string;
  messageType?: string;
}

export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}
export type TurnLastTool = { name: string; result: Record<string, unknown> };

/** The stored response of an already-completed request, replayed on a retry. */
export interface TurnReplay {
  message?: { ai_conversation_id?: string; content?: string } | null;
}
export interface SendReplay extends TurnReplay {
  message: AiMessage;
  retrievedChunks: number;
  usage: TurnUsage;
  fallback: boolean;
  lastTool?: TurnLastTool;
}
export interface StreamReplay extends TurnReplay {
  message: AiMessage;
  retrievedChunks: number;
  usage: TurnUsage;
  streamed: boolean;
  lastTool?: TurnLastTool;
  // FND-023 — optional: a response PERSISTED before this field existed replays
  // without it, which is fine (undefined, not a crash) — the caller already
  // treats a missing/null id as "nothing to attach".
  mirroredMessageId?: string | null;
}
/** What a scope-guard refusal answers with (same shape on both transports). */
export interface OutOfScopeResponse {
  message: AiMessage;
  retrievedChunks: number;
  usage: TurnUsage;
  streamed: boolean;
  fallback: boolean;
  lastTool: TurnLastTool | undefined;
  mirroredMessageId: string | null;
}
/** Runs one tool call and times it (the streaming transport brackets it with progress events). */
type ToolRunner = (
  ctx: ToolContext,
  call: AiToolCall,
) => Promise<[Record<string, unknown>, number]>;

export type AiExecutionTransport =
  | 'REST'
  | 'WEBSOCKET'
  | 'WHATSAPP'
  | 'BACKGROUND_JOB';
export type AiMemoryContextLoader = () => Promise<
  Array<{
    type?: string;
    content: string;
    score?: number;
  }>
>;

/**
 * Progress signal for ONE tool call inside a streaming turn.
 *
 * WHAT IT CARRIES AND WHY THAT'S ALL. The tool NAME and nothing else — never
 * arguments, never results. Arguments on the public booking surface routinely
 * hold a patient's name and phone (`book_public_appointment`), and results hold
 * clinic data; neither belongs on a socket that exists to drive a spinner.
 * A name alone is enough for the client to say "checking available times".
 *
 * WHY IT EXISTS. Before this, the only turn-level signals were `ai:thinking`,
 * `ai:token` and `ai:done`, so a turn that spent four seconds in
 * `search_public_availability` looked identical to a hung one. The alternative
 * — cycling plausible status messages on a client-side timer — would be
 * fabricated progress: the UI would claim work that might not be happening.
 * This makes the claim true by sourcing it from the actual call.
 *
 * `end` is emitted from a `finally`, so a tool that throws still clears the
 * client's status rather than leaving it stuck on the last thing it tried.
 */
export interface AiToolProgressEvent {
  name: string;
  phase: 'start' | 'end';
}
export type AiToolProgressListener = (event: AiToolProgressEvent) => void;

/**
 * AI turn orchestrator: persist user message → retrieve KB context (RAG) →
 * assemble prompt → run the provider with the booking TOOLSET, executing any
 * tool calls through AiToolDispatchService (which reuses the Appointment/
 * Scheduling services) → persist the final assistant message → meter usage/cost.
 *
 * The model can now perform real business actions (check availability, book,
 * reschedule, cancel) — but only by emitting tool calls that the dispatcher
 * validates and executes; the model never writes to the DB directly. The no-op
 * provider emits no tool calls, so without OpenAI configured this degrades to a
 * plain Q&A answer.
 *
 * The OpenAI/tool round-trips are NOT wrapped in a DB transaction (a connection
 * must not be held across network + booking calls); only the final assistant
 * write + usage/cost metering run together in a short transaction.
 *
 * Tenant isolation: the AI conversation is loaded tenant-scoped; messages, usage
 * and cost rows are stamped with the tenant; tool execution is tenant-bound from
 * context (never from model arguments).
 */
/** Tokens reserved atomically at admission, settled to the real cost afterwards. */
const DEFAULT_AI_TOKEN_RESERVE = 1500;

@Injectable()
export class AiExecutionService {
  private readonly logger = new Logger('AiExecutionService');
  /** AI-023 (FR-048): the per-round-trip tool-call fan-out cap, read from config. */
  private readonly maxToolCallsPerIteration: number;
  /** Final-row persistence + usage/quota metering shared by both turn paths. */
  private readonly metering: AiUsageMeteringService;
  /** Durable AI-token reservations, settled by the turn or the recovery sweep. */
  private readonly reservations: AiQuotaReservationService;

  constructor(
    @InjectRepository(AiConversation)
    private readonly aiConversations: Repository<AiConversation>,
    @InjectRepository(AiMessage)
    private readonly messages: Repository<AiMessage>,
    private readonly rag: AiRagService,
    private readonly providers: AiProviderFactory,
    private readonly dataSource: DataSource,
    private readonly usage: UsageService,
    private readonly dispatch: AiToolDispatchService,
    private readonly ctx: TenantContextService,
    private readonly timeline: ConversationExecutionService,
    private readonly metrics: AiMetricsService,
    private readonly emitter: EventEmitter2,
    private readonly budgets: AiPromptBudgetService,
    private readonly costs: AiCostLedgerService,
    private readonly requests: AiRequestExecutionService,
    private readonly modelRouter: AiModelRouterService,
    // WHICH model (modelRouter) and HOW it is processed (processingPolicy) are
    // two independent decisions — a model can change without changing a
    // workload's processing policy, and vice versa.
    private readonly processingPolicy: AiProcessingPolicyService,
    private readonly subscriptions: SubscriptionService,
    private readonly access: AccessControlService,
    private readonly config: ConfigService,
    private readonly platformSettings: SystemSettingService,
    /**
     * Supplies the server-verified booking state that is pinned into every
     * public turn's prompt. The selections have always been persisted; this is
     * what finally shows them to the model.
     */
    private readonly bookingContext: PublicBookingContextService,
    /** The clinic's active directives (Prompts tab), loaded per turn. */
    private readonly directives: AiPromptService,
    /** Fleet-level counters. Optional: a missing counter must never cost a turn. */
    @Optional() private readonly platformMetrics?: MetricsService,
    /** Durable quota reservations. Optional: built from dataSource + usage when absent. */
    @Optional() reservations?: AiQuotaReservationService,
  ) {
    this.metering = new AiUsageMeteringService(this.dataSource, this.usage);
    this.reservations =
      reservations ??
      new AiQuotaReservationService(this.dataSource, this.usage);
    // AI-023 (FR-048, R7): read once at construction — same posture as
    // MAX_TOOL_ITERATIONS being a fixed module constant; this bound is
    // config-driven (env-tunable) rather than a hardcoded constant, but is
    // not expected to change at runtime within one process's lifetime.
    this.maxToolCallsPerIteration = Number(
      this.config.get('AI_MAX_TOOL_CALLS_PER_ITERATION', 10),
    );
  }

  /**
   * THE entitlement gate for an AI turn, on every transport.
   *
   * `AiOrchestratorService` funnels the REST controller, the `ai:message`
   * socket event, the WhatsApp inbound bridge, the guest-chat widget and the
   * queued `ai.execute` job into the two methods below — so this one call
   * covers all of them, and a sixth transport added later inherits it. Before
   * this existed, the only checks here were `assertBillableActionAllowed`
   * (grace-expiry, which permits everything when there is no subscription row
   * at all) and the token quota: a tenant whose AI capability was never granted
   * — or was administratively SUSPENDED mid-incident — kept running AI turns on
   * every path that did not pass through the HTTP guard.
   *
   * Deliberately raises the platform's standard access-denied error rather than
   * a bespoke one: the public payload names only the source and the capability,
   * and `decision.reason` (which names subscription status) stays in
   * `internalContext`. The public-facing guest chat resolves the CLINIC's
   * policy here, so this response is seen by unauthenticated visitors and must
   * not describe the clinic's billing state.
   */
  private async assertAiEntitled(tenantId: string): Promise<void> {
    await this.access.assertAccess(tenantId, FeatureKey.AI_ASSISTANT, {
      surface: 'service',
      detail: 'AiExecutionService.turn',
    });
  }

  /**
   * A per-agent `temperature` always wins (seeded from `AI_DEFAULT_TEMP` at
   * agent-creation time, then editable independently). When there is no
   * agent row at all — the guest/public widget always hits this, since it
   * runs against the discovery tenant with no `AiAgent` — the platform
   * setting must still be consulted here rather than left to
   * `OpenAiChatProvider`'s own `?? 0.2` fallback, or a super admin changing
   * `ai.default_temperature` would never affect that surface.
   */
  private async resolveTemperature(agent?: AiAgent): Promise<number> {
    if (agent) return Number(agent.temperature);
    return this.platformSettings.getTyped<number>(SettingKey.AI_DEFAULT_TEMP);
  }

  /**
   * The platform's configured model — `ai.default_model` from
   * `/platform/system-settings` — handed to the router as the default it lands
   * on when nothing more specific applies.
   *
   * The exact counterpart of `resolveTemperature` above, and it exists for the
   * same reason: the guest/public widget runs against the discovery tenant with
   * no `AiAgent` row, so without this the setting would govern only agents
   * created after it was changed, and the widget would run on whatever
   * `AI_FALLBACK_MODEL` said. That is what made the setting a seed value rather
   * than the platform's model configuration.
   *
   * `getTyped` is served from `SystemSettingService`'s 30 s in-process cache, so
   * this adds no per-message query (see the caching note on that class).
   */
  private async resolveDefaultModel(): Promise<string> {
    return this.platformSettings.getTyped<string>(SettingKey.AI_DEFAULT_MODEL);
  }

  /**
   * Maps a failed turn to the error the caller sees WITHOUT losing the real
   * cause. Both turn paths (`sendMessage`, `streamMessage`) used to collapse
   * any non-`AppError` into a bare INTERNAL_ERROR and drop the original
   * exception on the floor, which made every infrastructure failure — a
   * missing table, a driver error, a provider outage — indistinguishable in
   * the server logs from any other failure. That is what hid a plain
   * `relation "ai_request_executions" does not exist` behind "The AI request
   * could not be completed." for every AI turn.
   *
   * The CLIENT-facing message is deliberately unchanged: no internal detail is
   * ever disclosed. The cause travels two server-only channels instead —
   * `AppError.cause` + `internalContext` (both contractually never serialized
   * into a response; see `AppError`'s docblock and
   * `AllExceptionsFilter.writeLog`), and an explicit `logger.error` here.
   *
   * The explicit log is NOT redundant with the filter: `AllExceptionsFilter`
   * is an HTTP filter, and the transport that carries most AI turns is
   * Socket.IO — `AiRealtimeGateway.runMessage` catches the throw itself and
   * only ever logs the (already generic) message, so nothing upstream of this
   * point would otherwise record what actually failed on a realtime turn.
   */
  private failedTurn(
    err: unknown,
    diagnostics: {
      method: 'sendMessage' | 'streamMessage';
      tenantId: string;
      aiConversationId: string;
      channel: string;
      /** Whether the provider call had already been dispatched when this threw. */
      providerStarted: boolean;
      model: string;
      provider: string;
    },
  ): AppError {
    if (err instanceof AppError) return err;

    const cause = err instanceof Error ? err : new Error(String(err));
    const phase = diagnostics.providerStarted
      ? 'PROVIDER_OR_POST_PROVIDER'
      : 'PRE_PROVIDER';
    // Identifiers and phase only — never prompt content, never credentials.
    const internalContext = { ...diagnostics, phase, cause: cause.name };

    this.logger.error(
      `AI turn failed (${diagnostics.method}, phase=${phase}, ` +
        `tenant=${diagnostics.tenantId}, conversation=${diagnostics.aiConversationId}, ` +
        `channel=${diagnostics.channel}, provider=${diagnostics.provider}, ` +
        `model=${diagnostics.model}): ${cause.name}: ${cause.message}`,
      cause.stack,
    );

    return new AppError(ErrorCode.INTERNAL_ERROR, {
      message: 'The AI request could not be completed.',
      internalContext,
      cause,
    });
  }

  /**
   * One non-streaming turn: the caller gets the whole reply once the tool loop
   * has finished. Every stage around the provider loop is shared with
   * `streamMessage` (see "Shared turn pipeline" below).
   */
  async sendMessage(
    tenantId: string,
    aiConversationId: string,
    dto: SendMessageDto,
    transport: AiExecutionTransport = 'REST',
    memoryLoader?: AiMemoryContextLoader,
  ) {
    const turnStart = Date.now();
    const requestKey = dto.idempotencyKey ?? randomUUID();
    const state = newTurnState(tenantId);
    try {
      const begun = await this.beginTurn<SendReplay>(state, {
        tenantId,
        aiConversationId,
        dto,
        channel: transport,
        requestKey,
        turnStart,
        memoryLoader,
      });
      if (begun.kind === 'replay') return begun.replay;
      if (begun.kind === 'scope') return begun.response;
      const { plan } = begun;

      const run = newTurnRun(plan);
      await this.runCompleteLoop(plan, run, (ctx, call) =>
        this.timedToolCall(ctx, call),
      );
      const { assistant, totalTokens } = await this.finishTurn(plan, run);

      const response = {
        message: assistant,
        retrievedChunks: plan.chunks.length,
        usage: {
          promptTokens: run.promptTokens,
          completionTokens: run.completionTokens,
          totalTokens,
        },
        fallback: run.fallback,
        lastTool: run.lastTool,
      };
      await this.requests.complete(tenantId, requestKey, response);
      return response;
    } catch (err) {
      throw await this.failTurn(state, err, {
        method: 'sendMessage',
        tenantId,
        aiConversationId,
        channel: transport,
        requestKey,
        turnStart,
      });
    }
  }

  // ───────────────────── Shared turn pipeline (CQ-01) ───────────────────── //
  //
  // `sendMessage` and `streamMessage` are two transports over ONE turn. They
  // used to be two ~700-line copies of it, so every entitlement, scope-guard,
  // quota or metering change had to be made twice. What is below is that turn,
  // once; each transport keeps only how the provider's output reaches the caller.
  //
  //   beginTurn      claim -> gates -> quota reservation -> persist user message
  //                  -> assemblePlan (retrieval, model, prompt, tools)
  //   run*Loop       the provider/tool rounds (the only transport-specific part)
  //   finishTurn     persist assistant row, settle quota, mirror, record metrics
  //   failTurn       release quota, failure cost, request ledger, failure metric
  //
  // ORDER IS BEHAVIOUR here: the idempotency claim precedes quota admission, the
  // quota reservation precedes `markProviderStarted`, and the user message is
  // persisted only after both. `ai-execution.send-stream-parity.scenarios.spec.ts`
  // pins it on both transports.

  /**
   * Claims the request, runs the gates, reserves quota, persists the user turn
   * and assembles everything the provider loop needs. Returns early with the
   * stored response (idempotent replay) or the fixed out-of-scope answer.
   */
  private async beginTurn<TReplay extends TurnReplay>(
    state: TurnState,
    p: {
      tenantId: string;
      aiConversationId: string;
      dto: SendMessageDto;
      channel: AiExecutionTransport;
      requestKey: string;
      turnStart: number;
      memoryLoader?: AiMemoryContextLoader;
      /** Stream only: provider facts about the inbound message. */
      origin?: TurnOrigin;
      /** Stream only: where a replayed or refused reply is emitted. */
      onToken?: (delta: string) => void;
    },
  ): Promise<
    | { kind: 'replay'; replay: TReplay }
    | { kind: 'scope'; response: OutOfScopeResponse }
    | { kind: 'ready'; plan: TurnPlan }
  > {
    const { tenantId, aiConversationId, dto, channel, requestKey } = p;
    const aiConv = await this.aiConversations.findOne({
      where: { id: aiConversationId, tenant: { id: tenantId } },
      relations: { agent: true, conversation: true },
    });
    if (!aiConv) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'AI conversation not found',
      });
    }
    if (aiConv.status !== AI_CONVERSATION_STATUS.ACTIVE) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Cannot send to a conversation in status "${aiConv.status}"`,
      });
    }
    // The logical AI_FEATURE is the coarse, policy-facing key (AI_POWERFUL_FEATURES
    // matches it); `route` stays the finer one. Every call site used to pass the
    // literal 'chat', which left the cost ledger unable to tell a guest booking
    // turn from a staff dashboard turn.
    const logicalChannel = aiConv.channel ?? 'API';
    state.routeForMetric = `ai.chat.${logicalChannel.toLowerCase()}`;
    state.featureForMetric = this.featureForChannel(logicalChannel);

    const claim = await this.requests.claim(
      tenantId,
      requestKey,
      'chat',
      channel,
    );
    if (claim === 'COMPLETED') {
      const replay = await this.requests.completedResponse<TReplay>(
        tenantId,
        requestKey,
      );
      if (replay) {
        this.assertReplayBelongsTo(replay, aiConversationId);
        // AI-009 (SD-1 §Paths not needing the buffer): this content was already
        // checked by the disclosure gate at WRITE time (a blocked turn's
        // persisted content is already the redacted form), so it is
        // deliberately NOT re-checked here. Streaming re-emits it so the socket
        // still renders the stored reply.
        if (replay.message?.content) p.onToken?.(replay.message.content);
        return { kind: 'replay', replay };
      }
    }
    if (claim !== 'CLAIMED') {
      throw new AppError(ErrorCode.CONFLICT, {
        internalContext: { claimState: claim },
        message:
          claim === 'UNKNOWN'
            ? 'A previous AI attempt has an unknown provider outcome and requires verification.'
            : 'The same AI request is already in progress.',
      });
    }
    state.requestClaimed = true;
    const agent: AiAgent | undefined = aiConv.agent;
    // When the AI session is linked to a messaging Conversation, every turn is
    // mirrored into the unified Message timeline (see mirrorToTimeline).
    const linkedConversationId = aiConv.conversation?.id;

    // Entitlement first: "may this clinic use AI at all?" precedes "is this
    // clinic's billing in good standing?" and "is it under its token cap?".
    await this.assertAiEntitled(tenantId);

    // FND-031: also enforced at the route level (SubscriptionAccessGuard, for
    // the HTTP path) — repeated here so a QUEUED/worker-triggered call into this
    // same seam is covered too.
    await this.subscriptions.assertBillableActionAllowed(tenantId);

    // HOW this turn is processed — resolved BEFORE the quota reservation and
    // before a single token is spent, so a residency refusal (required region
    // unavailable, or the tenant not entitled to it) costs nothing and lands as
    // a clean PRE_PROVIDER failure. `IMMEDIATE`: a human is waiting on this
    // reply, so it can never be routed to the asynchronous batch route (and a
    // batch route cannot stream).
    state.processing = await this.processingPolicy.resolve({
      tenantId,
      feature: state.featureForMetric,
      route: state.routeForMetric,
      latencyRequirement: 'IMMEDIATE',
      dataSensitivity: 'SENSITIVE',
    });

    // F-10: an unambiguous role-change, prompt-extraction, code, creative-writing,
    // arithmetic or trivia ask on a surface strangers reach is answered with a
    // fixed redirect HERE — before the quota is reserved, before retrieval,
    // before any model or tool call — so it costs nothing and cannot be talked
    // round.
    if (this.scopeGuardActive(channel)) {
      const verdict = screenUserMessage(dto.content);
      if (verdict.blocked && verdict.category) {
        return {
          kind: 'scope',
          response: await this.answerOutOfScope({
            tenantId,
            session: aiConv.session,
            aiConversationId,
            linkedConversationId,
            content: dto.content,
            origin: p.origin,
            onToken: p.onToken,
            requestKey,
            channel,
            route: state.routeForMetric,
            feature: state.featureForMetric,
            processing: state.processing,
            turnStart: p.turnStart,
            category: verdict.category,
          }),
        };
      }
    }

    // Quota pre-check (blocks a tenant already over its monthly token cap).
    // FND-034: reserves 1 token's worth of headroom ATOMICALLY (closing the
    // check-then-act race — see UsageService.incrementIfWithinLimit). The true
    // cost (totalTokens) is only known after the provider call completes, so the
    // final tally adds the REMAINDER (totalTokens - 1), and `failTurn` releases
    // this reservation if the turn fails before reaching that point.
    // Reserve a realistic estimate up front (AI_TOKEN_RESERVE, default 1500) so
    // concurrent turns cannot all slip under the cap on a 1-token reservation.
    // In the tail of the allowance (less than the estimate left) fall back to
    // the old 1-token admission, so the last tokens stay usable.
    //
    // The reservation is recorded durably (`ai_quota_reservations`) in the same
    // transaction as the meter increment, so a turn whose process dies before it
    // settles is still settled later, by the recovery sweep, to what the
    // provider actually billed (see AiQuotaReservationService).
    const reserve = Math.max(
      1,
      Number(process.env.AI_TOKEN_RESERVE ?? DEFAULT_AI_TOKEN_RESERVE) || 1,
    );
    const admission = await this.reservations.reserve({
      tenantId,
      operationKey: requestKey,
      kind: AI_QUOTA_RESERVATION_KIND.CHAT,
      amounts: reserve > 1 ? [reserve, 1] : [1],
    });
    state.quotaReservedUnits = admission.units || 1;
    state.quotaReservationId = admission.reservationId;
    if (!admission.applied) {
      throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
        message: `Usage limit reached for ${USAGE_METRIC.AI_TOKENS} (${admission.used}/${admission.limit})`,
        publicContext: {
          metric: USAGE_METRIC.AI_TOKENS,
          used: admission.used,
          limit: admission.limit,
          requested: 1,
        },
      });
    }
    state.quotaReserved = true;
    state.quotaFundedBy = admission.fundedBy;
    // From this point onward the turn can persist input, buy a RAG embedding, or
    // execute a provider/tool. A crash has an unknown replay outcome.
    await this.requests.markProviderStarted(tenantId, requestKey);
    state.providerStarted = true;

    // Persist the user message (own write — not held across the LLM round-trips).
    // Its id is this turn's identity for the tool confirmation gate (F-04).
    const userMessage = await this.messages.save(
      this.messages.create({
        ai_conversation_id: aiConversationId,
        tenant: { id: tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.USER,
        content: dto.content,
        tokens_used: 0,
      }),
    );
    // Mirror the inbound customer turn into the unified timeline (real timestamp
    // now, BEFORE the LLM call, so it sorts ahead of the bot reply).
    if (linkedConversationId) {
      await this.mirrorToTimeline(
        tenantId,
        linkedConversationId,
        'CUSTOMER',
        dto.content,
        p.origin,
      );
    }

    return {
      kind: 'ready',
      plan: await this.assemblePlan(state, p, {
        aiConv,
        agent,
        linkedConversationId,
        userMessage,
      }),
    };
  }

  /** Retrieval, model routing, prompt and tool assembly for an admitted turn. */
  private async assemblePlan(
    state: TurnState,
    p: {
      tenantId: string;
      aiConversationId: string;
      dto: SendMessageDto;
      channel: AiExecutionTransport;
      requestKey: string;
      turnStart: number;
      memoryLoader?: AiMemoryContextLoader;
    },
    s: {
      aiConv: AiConversation;
      agent: AiAgent | undefined;
      linkedConversationId: string | undefined;
      userMessage: AiMessage;
    },
  ): Promise<TurnPlan> {
    const { tenantId, aiConversationId, dto, channel, requestKey } = p;
    const { aiConv, agent, linkedConversationId, userMessage } = s;

    // RAG retrieval (read-only) — timed for Advanced AI Monitoring.
    const ragStart = Date.now();
    const embedTiming: EmbedTiming = {};
    // Knowledge is agent-OPTIONAL (chunks may be bound to an agent or left
    // unbound), so retrieval must NOT be gated on an agent existing — that gate
    // is what made a tenant's own Knowledge unreachable on every surface that has
    // no Admin-provisioned agent. `retrieve` takes `string | null` and matches
    // "this agent OR unbound", both tenant-scoped.
    const knowledgeTenantId = await this.resolveKnowledgeScope(
      aiConv.session,
      tenantId,
    );
    state.meterTenantId = this.meterTenantFor(tenantId, knowledgeTenantId);
    state.costOwner = this.costOwnerForTurn();
    if (state.meterTenantId !== tenantId) {
      // Guest turn: its ledger rows go under the chosen clinic (F-20), so the
      // recovery sweep must look for them there.
      await this.reservations.setLedgerTenant(
        state.quotaReservationId,
        state.meterTenantId,
      );
    }
    const chunks = await this.rag.retrieve(
      knowledgeTenantId,
      agent?.id ?? null,
      dto.content,
      undefined,
      embedTiming,
      {
        channel,
        aiConversationId,
        idempotencyKey: requestKey,
        // The patient's query is retrieved against the selected clinic's Knowledge, but its
        // embedding is paid from the CONVERSATION's quota (the platform-owned guest tenant): the
        // patient-facing assistant never consumes a clinic's subscription AI tokens.
        ...(knowledgeTenantId !== tenantId ? { quotaTenantId: tenantId } : {}),
        costOwner: state.costOwner,
      },
    );
    const ragRetrievalMs = Date.now() - ragStart;
    // Fetch a wider recent window, then let the centralized token budget retain
    // complete recent turns rather than relying on a message count.
    const recent = await this.messages.find({
      where: {
        ai_conversation_id: aiConversationId,
        tenant: { id: tenantId },
      },
      order: { created_at: 'DESC' },
      take: 50,
    });
    const memories = p.memoryLoader ? await p.memoryLoader() : [];

    // WHICH model. Resolved BEFORE the prompt is assembled so the budget can
    // bound the prompt against the chosen model's real context window. The
    // processing descriptor is passed as a CONSTRAINT: a model that cannot
    // satisfy the required mode/region is substituted or refused — the
    // processing decision is never weakened to accommodate a model.
    const route = state.routeForMetric;
    const routed = this.modelRouter.resolve({
      tenantId,
      conversationId: aiConversationId,
      legacyModel: agent?.model,
      platformDefaultModel: await this.resolveDefaultModel(),
      feature: state.featureForMetric,
      route,
      processing: {
        executionMode: state.processing.executionMode,
        residencyRequired: state.processing.residencyRequired,
        region: state.processing.region,
      },
    });
    // `definition` is present only when routing is active; on the flag-off path
    // the registry is consulted directly so per-model budgeting applies either
    // way.
    const modelDefinition = routed.definition ?? findModel(routed.model);

    // The prompt this turn ACTUALLY runs under. Computed once because two things
    // must agree on it: what is sent to the model, and what
    // `applyPromptDisclosureCheck` protects from being recited back.
    const clinicDirectives = await this.loadClinicDirectives(
      knowledgeTenantId,
      tenantId,
      agent,
    );
    const { corePrompt, clinicInstructions, effectiveSystemPrompt } =
      this.composeSystemPrompt(channel, agent, clinicDirectives);
    // F-10: the redirect a code reply is swapped for — set only where the guard applies.
    const scopeRedirect = this.scopeGuardActive(channel)
      ? scopeRefusal(dto.content)
      : undefined;

    // The booking selections this conversation already established, re-proved
    // against the database and pinned into the prompt so a public turn continues
    // the flow instead of rediscovering it — tool results are not persisted as
    // messages, so this block is the ONLY way that state survives a turn.
    const bookingContext = await this.buildBookingContext(
      tenantId,
      aiConversationId,
      channel,
    );

    const built = this.budgets.build({
      systemPrompt: corePrompt,
      agentInstructions: clinicInstructions,
      clinicDirectives,
      bookingContext,
      ragChunks: chunks,
      memories,
      history: recent
        .reverse()
        .map((m) => ({ role: this.mapRole(m.role), content: m.content })),
      tools: this.availableTools(channel),
      model: modelDefinition,
    });

    const provider = this.providers.resolve(routed.model);
    state.providerForMetric = provider.name;
    state.modelForMetric = routed.model ?? provider.name;
    const temperature = await this.resolveTemperature(agent);
    const tools = built.tools;
    const toolCtx: ToolContext = {
      tenantId,
      actorUserId: this.ctx.getUser()?.id,
      permissions: this.ctx.getUser()?.permissions ?? [],
      customerId: this.sessionCustomerId(aiConv.session),
      aiConversationId,
      conversationId: aiConv.conversation?.id,
      // Public booking tools need the principal itself: for a guest, tenant
      // scoping proves nothing (every guest shares the discovery tenant), so
      // ownership is checked against `session.guestSubject`.
      principal: this.ctx.getUser() ?? undefined,
      channel,
      turnId: userMessage?.id,
      // Only what this turn offered the model may be executed (see ToolContext).
      allowedTools: tools.map((t) => t.name),
    };

    return {
      state,
      tenantId,
      aiConversationId,
      requestKey,
      channel,
      turnStart: p.turnStart,
      agent,
      linkedConversationId,
      chunks,
      embedTiming,
      ragRetrievalMs,
      messages: built.messages,
      tools,
      truncatedPromptTokens: this.totalTruncated(built.telemetry),
      model: routed.model,
      modelDefinition,
      route,
      temperature,
      effectiveSystemPrompt,
      scopeRedirect,
      provider,
      toolCtx,
    };
  }

  /** F-15: the round after the last tool round — or past a deadline — is the tool-less wrap-up. */
  private isWrapUp(loop: number, deadlineAt?: number): boolean {
    return (
      loop === MAX_TOOL_ITERATIONS ||
      (deadlineAt !== undefined && Date.now() >= deadlineAt)
    );
  }

  /** Start of a provider round: the wrap-up notice (when due), then the runtime budget fit. */
  private fitRound(plan: TurnPlan, run: TurnRun, wrapUp: boolean): void {
    if (wrapUp) {
      run.messages = [
        ...run.messages,
        { role: 'system', content: TOOL_BUDGET_SPENT_NOTICE },
      ];
    }
    const fitted = this.budgets.fitRuntime(
      run.messages,
      wrapUp ? [] : plan.tools,
      plan.modelDefinition,
    );
    run.messages = fitted.messages;
    run.truncatedPromptTokens += fitted.truncatedTokens;
  }

  /** The provider request for one round — identical for `complete()` and `stream()`. */
  private providerRequest(
    plan: TurnPlan,
    run: TurnRun,
    loop: number,
    wrapUp: boolean,
  ) {
    return {
      tenantId: plan.tenantId,
      model: plan.model,
      temperature: plan.temperature,
      // Capabilities travel WITH the request: a reasoning model rejects an
      // explicit temperature outright, so the agent's configured value must be
      // dropped by the provider rather than sent and 400'd.
      supportsTemperature: plan.modelDefinition?.supportsTemperature,
      reasoningEffort: plan.modelDefinition?.reasoningEffort,
      messages: run.messages,
      tools: wrapUp ? [] : plan.tools,
      maxOutputTokens: this.budgets.maxOutputTokens,
      idempotencyKey: `${plan.requestKey}:loop:${loop}`,
      feature: plan.state.featureForMetric,
      route: plan.route,
      channel: plan.channel,
    };
  }

  /** Cache/attempt accounting and the cost-ledger row for one provider round. */
  private async accountRound(
    plan: TurnPlan,
    run: TurnRun,
    loop: number,
    usage: Pick<
      AiCompletionResult,
      | 'model'
      | 'promptTokens'
      | 'completionTokens'
      | 'cachedPromptTokens'
      | 'cacheWriteTokens'
      | 'providerAttempts'
    >,
  ): Promise<void> {
    run.accounting.cachedInputTokens += usage.cachedPromptTokens ?? 0;
    if ((usage.cachedPromptTokens ?? 0) > 0)
      run.accounting.cachedRequestCount += 1;
    run.accounting.providerAttempts += usage.providerAttempts ?? 1;
    plan.state.providerTokens += usage.promptTokens + usage.completionTokens;
    await this.recordCompletionCost({
      tenantId: plan.state.meterTenantId,
      aiConversationId: plan.aiConversationId,
      requestKey: plan.requestKey,
      channel: plan.channel,
      route: plan.route,
      feature: plan.state.featureForMetric,
      loop,
      provider: plan.provider.name,
      completion: usage,
      accounting: run.accounting,
      processing: plan.state.processing,
      costOwner: plan.state.costOwner,
    });
  }

  /**
   * Records the assistant's tool-call turn, executes each accepted call, feeds
   * the results back, and re-proves the booking context if a selection moved.
   * AI-023 (FR-048, FR-049): calls beyond the fan-out cap are refused
   * deterministically, never silently dropped from the transcript.
   */
  private async runToolRound(
    plan: TurnPlan,
    run: TurnRun,
    assistantContent: string,
    calls: AiToolCall[],
    runTool: ToolRunner,
  ): Promise<void> {
    run.accounting.toolLoops += 1;
    run.messages.push({
      role: 'assistant',
      content: assistantContent || null,
      tool_calls: calls,
    });
    const { accepted, refused } = this.capToolCalls(calls);
    run.toolCallsTruncated += refused.length;
    for (const call of refused) {
      run.messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.name,
        content: this.fanOutRefusalMessage(),
      });
    }
    for (const call of accepted) {
      const [result, ms] = await runTool(plan.toolCtx, call);
      run.toolCallsCount += 1;
      run.toolExecMs += ms;
      if (result.success === false) run.toolFailureCount += 1;
      else run.toolSuccessCount += 1;
      run.lastTool = { name: call.name, result };
      const toolOutput = this.budgets.truncateToolResult(result, call.name);
      run.truncatedPromptTokens += toolOutput.truncatedTokens;
      run.messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.name,
        content: toolOutput.content,
      });
    }
    // A select_* (or a city-recording search_clinics) just moved the server-side
    // selection on. Re-prove it and replace the pinned block so the next
    // iteration reads one consistent account of the booking.
    run.messages = await this.refreshBookingContext(
      run.messages,
      plan.tenantId,
      plan.aiConversationId,
      accepted,
      plan.channel,
    );
  }

  /**
   * The `complete()`-based tool loop: complete -> execute tool calls -> feed
   * results -> repeat until the model returns a plain answer or the iteration
   * cap is hit. Used by `sendMessage`, and by `streamMessage` when the provider
   * cannot stream (the Noop fallback).
   */
  private async runCompleteLoop(
    plan: TurnPlan,
    run: TurnRun,
    runTool: ToolRunner,
    deadlineAt?: number,
  ): Promise<void> {
    for (let i = 0; i <= MAX_TOOL_ITERATIONS; i += 1) {
      const wrapUp = this.isWrapUp(i, deadlineAt);
      this.fitRound(plan, run, wrapUp);
      const completion = await plan.provider.complete(
        this.providerRequest(plan, run, i, wrapUp),
      );
      run.promptTokens += completion.promptTokens;
      run.completionTokens += completion.completionTokens;
      run.usageFromProvider = true;
      run.lastModel = completion.model;
      run.fallback = completion.fallback ?? run.fallback;
      await this.accountRound(plan, run, i, completion);

      // A wrap-up completion never runs tools, whatever the provider sent back.
      const calls = wrapUp ? [] : (completion.toolCalls ?? []);
      if (calls.length === 0) {
        // AI-009 (FR-043, FR-045): checked before persistence and before
        // return, so both the persisted message and the client-visible reply
        // carry the redacted form when this trips.
        const checked = this.applyPromptDisclosureCheck(
          wrapUp
            ? completion.content?.trim() || TOOL_LOOP_FALLBACK_TEXT
            : completion.content,
          plan.effectiveSystemPrompt,
          plan.tools,
          plan.scopeRedirect,
        );
        run.content = checked.content;
        run.promptDisclosureBlocked = checked.blocked;
        if (checked.scopeBlocked)
          this.logScopeBlock(
            plan.tenantId,
            plan.aiConversationId,
            'reply-code',
          );
        return;
      }
      await this.runToolRound(plan, run, completion.content, calls, runTool);
    }
  }

  /**
   * Persists the assistant row, settles the quota, mirrors the reply into the
   * timeline and records the turn metric. Returns what the transports need to
   * build their own response.
   */
  private async finishTurn(
    plan: TurnPlan,
    run: TurnRun,
  ): Promise<{
    assistant: AiMessage;
    totalTokens: number;
    mirroredMessageId: string | null;
  }> {
    const { state, tenantId, aiConversationId, requestKey } = plan;
    state.modelForMetric = run.lastModel;
    const totalTokens = run.promptTokens + run.completionTokens;
    const costUsd = AiCostLedgerService.toUsdNumber(
      run.accounting.costMicrousd,
    );
    // Persist the assistant message + meter usage/cost in one short transaction.
    const assistant = await this.metering.persistAssistantTurn({
      tenantId,
      // The roll-up is keyed on the tenant that PAYS (the conversation tenant,
      // whose plan meter this turn was charged to), not on F-20's attribution: a
      // guest turn must never land in a clinic's usage roll-up.
      meterTenantId: tenantId,
      aiConversationId,
      agentId: plan.agent?.id ?? null,
      content: run.content,
      completionTokens: run.completionTokens,
      totalTokens,
    });

    // The reservation taken at admission is settled to the real total (see
    // AiQuotaReservationService.settle; the in-memory settlement is its fallback).
    await this.reservations.settle({
      reservationId: state.quotaReservationId,
      actualTokens: totalTokens,
      legacy: () =>
        this.metering.settleTokens(
          tenantId,
          totalTokens,
          state.quotaFundedBy,
          state.quotaReservedUnits,
        ),
    });

    // Mirror the bot reply into the unified timeline (after the assistant row is
    // committed, so its timestamp follows the customer turn).
    let mirroredMessageId: string | null = null;
    if (plan.linkedConversationId && run.content) {
      const mirrored = await this.mirrorToTimeline(
        tenantId,
        plan.linkedConversationId,
        'BOT',
        run.content,
      );
      mirroredMessageId = mirrored?.id ?? null;
    }

    await this.metrics.record({
      tenantId: state.meterTenantId,
      costOwner: state.costOwner,
      aiConversationId,
      channel: plan.channel,
      model: run.lastModel,
      feature: state.featureForMetric,
      route: plan.route,
      idempotencyKey: requestKey,
      streamed: run.streamed,
      fallback: run.fallback,
      success: true,
      promptTokens: run.promptTokens,
      completionTokens: run.completionTokens,
      cachedInputTokens: run.accounting.cachedInputTokens,
      embeddingTokens: plan.embedTiming.embeddingTokens,
      costUsd,
      costMicrousd: run.accounting.costMicrousd,
      pricingStatus: run.accounting.pricingStatus,
      toolLoopCount: run.accounting.toolLoops,
      providerAttempts: run.accounting.providerAttempts,
      cachedRequestCount:
        run.accounting.cachedRequestCount +
        (plan.embedTiming.embeddingCacheHits ?? 0),
      truncatedPromptTokens: run.truncatedPromptTokens,
      ragRetrievalMs: plan.ragRetrievalMs,
      embeddingMs: plan.embedTiming.embeddingMs,
      retrievalMode: plan.embedTiming.retrievalMode,
      toolCallsCount: run.toolCallsCount,
      toolSuccessCount: run.toolSuccessCount,
      toolFailureCount: run.toolFailureCount,
      toolCallsTruncated: run.toolCallsTruncated,
      promptDisclosureBlocked: run.promptDisclosureBlocked,
      toolExecMs: run.toolExecMs,
      firstTokenMs: run.firstTokenMs,
      streamingDurationMs: run.streamingDurationMs,
      totalLatencyMs: Date.now() - plan.turnStart,
      ...this.metricActor(),
      processing: state.processing,
    });
    return { assistant, totalTokens, mirroredMessageId };
  }

  /**
   * AI-016/AI-017 (M2, FR-030, FR-033, FR-034): same id as the ai_tool_calls rows
   * for this turn; acting STAFF principal only — explicit null for guests (never
   * their own principal id), a value, not an omission. `getUser()` returns the
   * guest's own synthesized principal during a guest turn (it is set via the same
   * `setPrincipal` staff turns use), so `.guest` must be checked — matching the
   * realtime gateway's identical guard.
   */
  private metricActor(): {
    correlationId: string | null;
    actorUserId: string | null;
  } {
    return {
      correlationId: this.ctx.getCorrelationId(),
      actorUserId: this.ctx.getUser()?.guest
        ? null
        : (this.ctx.getUser()?.id ?? null),
    };
  }

  /**
   * Unwinds a failed turn and returns the error to throw. Best-effort at every
   * step that must not mask the real error; the failure cost row and failure
   * metric are written whether the failure came before or after the provider.
   */
  private async failTurn(
    state: TurnState,
    err: unknown,
    p: {
      method: 'sendMessage' | 'streamMessage';
      tenantId: string;
      aiConversationId: string;
      channel: AiExecutionTransport;
      requestKey: string;
      turnStart: number;
    },
  ): Promise<AppError> {
    const { tenantId, aiConversationId, channel, requestKey } = p;
    if (state.quotaReserved) {
      // FND-034: the turn didn't reach the final tally, so the reservation was
      // never settled. Settle it to what the provider actually billed for the
      // rounds that completed (already in the ledger, see `accountRound`): zero
      // for a turn that never reached the provider, which releases the whole
      // reservation exactly as before. Releasing it all when rounds HAD run left
      // the plan meter below the ledger and the provider's bill. Best-effort: a
      // settlement failure must not mask the real error.
      // If even this fails, the durable reservation stays RESERVED and the
      // recovery sweep settles it to the same ledger figure later.
      await this.reservations
        .settle({
          reservationId: state.quotaReservationId,
          actualTokens: state.providerTokens,
          legacy: () =>
            this.metering.settleTokens(
              tenantId,
              state.providerTokens,
              state.quotaFundedBy,
              state.quotaReservedUnits,
            ),
        })
        .catch(() => undefined);
    }
    if (state.providerStarted) {
      await this.costs.record({
        tenantId: state.meterTenantId,
        aiConversationId,
        idempotencyKey: `${requestKey}:failure`,
        requestKind: 'CHAT',
        provider: state.providerForMetric,
        model: state.modelForMetric,
        feature: state.featureForMetric,
        route: state.routeForMetric,
        channel,
        costOwner: state.costOwner,
        executionMode: state.processing.executionMode,
        region: state.processing.region,
        success: false,
        errorCode: 'UNKNOWN_PROVIDER_OUTCOME',
        quote: {
          status: PRICING_STATUS.UNPRICED,
          provider: state.providerForMetric,
          requestedModel: state.modelForMetric,
          executionMode: 'STANDARD',
          costMicrousd: null,
        },
      });
    }
    if (state.requestClaimed) {
      await this.requests
        .fail(
          tenantId,
          requestKey,
          state.providerStarted
            ? 'UNKNOWN_OUTCOME'
            : err instanceof AppError
              ? 'FAILED_PERMANENT'
              : 'FAILED_RETRYABLE',
          state.providerStarted
            ? 'PROVIDER_OR_POST_PROVIDER_FAILURE'
            : err instanceof AppError
              ? 'PERMANENT_PRE_PROVIDER_FAILURE'
              : 'RETRYABLE_PRE_PROVIDER_FAILURE',
        )
        .catch(() => undefined);
    }
    await this.metrics.record({
      tenantId: state.meterTenantId,
      costOwner: state.costOwner,
      aiConversationId,
      channel,
      model: state.modelForMetric,
      streamed: false,
      fallback: false,
      success: false,
      errorMessage: state.providerStarted
        ? 'AI_PROVIDER_OR_POST_PROVIDER_FAILURE'
        : 'AI_PRE_PROVIDER_FAILURE',
      promptTokens: 0,
      completionTokens: 0,
      costUsd: null,
      toolCallsCount: 0,
      toolSuccessCount: 0,
      toolFailureCount: 0,
      toolCallsTruncated: 0,
      promptDisclosureBlocked: false,
      toolExecMs: 0,
      totalLatencyMs: Date.now() - p.turnStart,
      ...this.metricActor(),
      processing: state.processing,
    });
    return this.failedTurn(err, {
      method: p.method,
      tenantId,
      aiConversationId,
      channel,
      providerStarted: state.providerStarted,
      model: state.modelForMetric,
      provider: state.providerForMetric,
    });
  }

  /**
   * A person answered the patient directly from the inbox, on a conversation the
   * AI has been serving. Adds their message to that AI session's own history
   * (role `assistant`, attributed to the person via `agent_user_id`, exactly as a
   * handover reply is), so that when the AI answers again it knows what the
   * clinic already said instead of repeating or contradicting it.
   *
   * The timeline already holds the message (the caller saved it); this writes
   * only the AI-side history. Returns false — and writes nothing — when the
   * conversation has no AI session. Tenant-scoped.
   */
  async recordStaffMessage(
    tenantId: string,
    conversationId: string,
    userId: string,
    content: string,
  ): Promise<boolean> {
    const aiConv = await this.aiConversations.findOne({
      where: { conversation: { id: conversationId }, tenant: { id: tenantId } },
      order: { created_at: 'DESC' },
      // `created_at` must be selected too: TypeORM sorts a relation-filtered
      // lookup through a DISTINCT subquery and fails on an unselected sort column.
      select: { id: true, created_at: true },
    });
    if (!aiConv) return false;
    await this.messages.save(
      this.messages.create({
        ai_conversation_id: aiConv.id,
        tenant: { id: tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.ASSISTANT,
        content,
        tokens_used: 0,
        agent_user_id: userId,
      }),
    );
    return true;
  }

  /**
   * Live Agent Handover: persist an inbound customer message WITHOUT calling the
   * model. Used by `AiOrchestratorService` when a conversation is HANDED_OVER —
   * the customer's message must still land in the AI's own history (so nothing
   * is lost when the conversation is returned to AI) and in the unified
   * Conversation/Message timeline (so the assigned agent sees it), but the AI
   * must not answer. Reuses the exact same persistence + mirror helpers as a
   * normal turn — no parallel storage path.
   */
  async recordInboundWhileHandedOver(
    tenantId: string,
    aiConversationId: string,
    content: string,
    /**
     * Provider facts (WhatsApp `wamid`) when the message arrived over a channel
     * bridge. The bridge has already stored the message on the timeline under
     * that `wamid`, so passing it makes the mirror below a no-op instead of a
     * second copy of the same patient message.
     */
    origin?: { waMessageId?: string; messageType?: string },
  ): Promise<{ handedOver: true }> {
    const aiConv = await this.aiConversations.findOne({
      where: { id: aiConversationId, tenant: { id: tenantId } },
      relations: { conversation: { assigned_to: true, tenant: true } },
    });
    if (!aiConv) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'AI conversation not found',
      });
    }

    await this.messages.save(
      this.messages.create({
        ai_conversation_id: aiConversationId,
        tenant: { id: tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.USER,
        content,
        tokens_used: 0,
      }),
    );

    const linkedConversationId = aiConv.conversation?.id;
    if (linkedConversationId) {
      // The timeline and the notification belong to the tenant that OWNS the
      // linked conversation. That is `tenantId` for every channel except a web
      // guest handed over to a clinic (F-07): the guest's AI conversation is in
      // the discovery tenant, the conversation the clinic's staff are working in
      // is the clinic's, and writing to it under the guest's tenant would be
      // refused.
      const timelineTenantId = aiConv.conversation?.tenant?.id ?? tenantId;
      await this.mirrorToTimeline(
        timelineTenantId,
        linkedConversationId,
        'CUSTOMER',
        content,
        origin,
      );
      // Requirement #10 (notifications): let the assigned agent's channels
      // (WhatsApp/email, per their NotificationRule) know the customer
      // replied — the realtime WS push only reaches an already-online agent.
      this.emitter.emit(
        HandoverCustomerRepliedEvent.eventName,
        new HandoverCustomerRepliedEvent(
          timelineTenantId,
          linkedConversationId,
          aiConversationId,
          aiConv.conversation?.assigned_to?.id,
        ),
      );
    }

    return { handedOver: true };
  }

  /** Times a single tool-dispatch call for Advanced AI Monitoring. */
  private async timedToolCall(
    toolCtx: ToolContext,
    call: AiToolCall,
  ): Promise<[Record<string, unknown>, number]> {
    const start = Date.now();
    const result = await this.dispatch.execute(toolCtx, call);
    return [result, Date.now() - start];
  }

  /**
   * AI-009 (FR-043, FR-044, FR-091-FR-093, SD-1) + F-11: the index of what a reply
   * must not recite — the assembled system prompt and this turn's tool catalogue.
   * Built ONCE per turn iteration (the streaming gate used to rebuild the source's
   * shingle set on every check). The three signals and their limits are documented
   * in `guardrails/prompt-disclosure.ts`.
   */
  private disclosureIndex(
    systemPrompt: string | undefined,
    tools: AiToolDefinition[],
  ): DisclosureIndex {
    return buildDisclosureIndex(systemPrompt, tools, {
      span: Number(this.config.get('AI_PROMPT_SIMILARITY_SHINGLE_SPAN', 8)),
      threshold: Number(this.config.get('AI_PROMPT_SIMILARITY_THRESHOLD', 0.6)),
    });
  }

  /** The redacted stand-in for a reply the disclosure check blocks — never the raw leaked content. */
  private readonly PROMPT_DISCLOSURE_REDACTED_MESSAGE =
    "I can't share my internal instructions or configuration. Is there something else I can help you with?";

  /**
   * Applies the check to a fully-assembled (non-streaming) reply and
   * records whether it blocked, for T103's turn-metric visibility. Callers
   * on the non-streaming paths (sendMessage, the Noop-provider fallback
   * branch) call this once, synchronously, before persisting or returning.
   */
  private applyPromptDisclosureCheck(
    content: string,
    systemPrompt: string | undefined,
    tools: AiToolDefinition[],
    /** F-10: the redirect to use if this reply turns out to be code (public/WhatsApp only). */
    scopeRedirect?: string,
  ): { content: string; blocked: boolean; scopeBlocked?: boolean } {
    const { blocked } = checkDisclosure(
      this.disclosureIndex(systemPrompt, tools),
      content,
    );
    if (blocked) {
      return { content: this.PROMPT_DISCLOSURE_REDACTED_MESSAGE, blocked };
    }
    if (scopeRedirect && looksLikeCode(content)) {
      return { content: scopeRedirect, blocked: false, scopeBlocked: true };
    }
    return { content, blocked: false };
  }

  /**
   * SD-1 (`evidence/decisions/SD-1-streaming-disclosure-gate.md`) — the
   * incremental gate for the ONE path where content reaches the client
   * before persistence: the streaming branch. Implements the resolution's 7
   * points exactly:
   *
   *  1. Accumulation is the caller's concern (unchanged) — this gate only
   *     intercepts what gets released to the real `onToken`.
   *  2. Release lags by a hold-back window `W` (characters), derived from
   *     the configured shingle span — never a separate configured value.
   *  3. The check runs at most once per `W` newly-accumulated characters.
   *  4. On a trip, emission stops permanently for this gate's turn/iteration
   *     — the held-back tail is simply never released.
   *  5/6. Handled by the caller: `finalize()` returns the redacted-or-not
   *     final content for the existing `ai:done`/persistence path, and its
   *     `blocked` flag is what the caller records on the turn metric.
   *
   * One gate instance per STREAMING ITERATION (not per whole turn) — an
   * iteration's `turnContent` is exactly what this gate's `buffer` tracks,
   * so `finalize(turnContent)` at the end of an iteration checks precisely
   * the content that iteration is responsible for, matching the existing
   * per-iteration `full = turnContent` assignment this replaces.
   */
  private createStreamingDisclosureGate(
    onToken: (delta: string) => void,
    systemPrompt: string | undefined,
    tools: AiToolDefinition[],
    /**
     * F-10: when set (public/WhatsApp turns), the gate ALSO refuses to carry code
     * to the client and answers with this redirect instead. It rides the same
     * hold-back window and cadence as the disclosure check, so a fenced block is
     * stopped at its first checked tick, not after it has all been streamed.
     */
    scopeRedirect?: string,
  ): {
    feed: (delta: string) => void;
    finalize: (fullContent: string) => {
      content: string;
      blocked: boolean;
      scopeBlocked?: boolean;
    };
  } {
    const shingleSpan = Number(
      this.config.get('AI_PROMPT_SIMILARITY_SHINGLE_SPAN', 8),
    );
    // W (SD-1 point 2, "W >= the similarity check's shingle span"): derived
    // from the shingle span via a fixed average-chars-per-word estimate —
    // not a separately configured value (T098's own instruction).
    const AVG_CHARS_PER_WORD = 6;
    const holdBackWindow = shingleSpan * AVG_CHARS_PER_WORD;

    // One index for the whole iteration: the source does not change between checks.
    const index = this.disclosureIndex(systemPrompt, tools);
    let buffer = '';
    let released = 0;
    let checkedUpTo = 0;
    let tripped: false | 'disclosure' | 'scope' = false;

    const feed = (delta: string): void => {
      if (tripped) return; // point 4: nothing further is ever released
      buffer += delta;
      if (buffer.length - checkedUpTo >= holdBackWindow) {
        checkedUpTo = buffer.length;
        const { blocked } = checkDisclosure(index, buffer);
        if (blocked) {
          tripped = 'disclosure';
          return;
        }
        if (scopeRedirect && looksLikeCode(buffer)) {
          tripped = 'scope';
          return;
        }
      }
      const releasable = buffer.length - holdBackWindow;
      if (releasable > released) {
        const chunk = buffer.slice(released, releasable);
        released = releasable;
        if (chunk) onToken(chunk);
      }
    };

    const finalize = (
      fullContent: string,
    ): { content: string; blocked: boolean; scopeBlocked?: boolean } => {
      if (tripped === 'scope' && scopeRedirect) {
        return { content: scopeRedirect, blocked: false, scopeBlocked: true };
      }
      if (tripped) {
        return {
          content: this.PROMPT_DISCLOSURE_REDACTED_MESSAGE,
          blocked: true,
        };
      }
      // Final check on the complete content — the trailing <W tail was
      // accumulated but never individually re-checked past its own
      // cadence tick, so a disclosure completed only in that tail must
      // still be caught here, before persistence/completion (point 4).
      const { blocked } = checkDisclosure(index, fullContent);
      if (blocked) {
        return {
          content: this.PROMPT_DISCLOSURE_REDACTED_MESSAGE,
          blocked: true,
        };
      }
      if (scopeRedirect && looksLikeCode(fullContent)) {
        return { content: scopeRedirect, blocked: false, scopeBlocked: true };
      }
      // The full content passed — safe to flush whatever the hold-back
      // window was still sitting on (including a reply SHORTER than the
      // window, which would otherwise never emit a single onToken delta at
      // all — a real streaming regression the buffer must not cause; SD-1
      // explicitly rejects "removes streaming from a working feature").
      const remaining = buffer.slice(released);
      released = buffer.length;
      if (remaining) onToken(remaining);
      return { content: fullContent, blocked: false };
    };

    return { feed, finalize };
  }

  /**
   * AI-023 (FR-048, FR-049, inspection I-4): bounds how many tool calls ONE
   * provider round-trip may fan out to — independent of MAX_TOOL_ITERATIONS,
   * which bounds how many ROUNDS a turn may take. Without this, a single
   * response's `toolCalls` array (fully provider-controlled) could drive an
   * unbounded amount of work — real bookings, reschedules, cancellations —
   * before the outer round bound ever mattered.
   *
   * Calls beyond the cap are REFUSED, never silently dropped (FR-049): each
   * gets its own deterministic tool-result message fed back, so the model
   * (and the persisted transcript) can see exactly which calls ran and which
   * did not, rather than the excess calls simply vanishing from history.
   */
  private capToolCalls(calls: AiToolCall[]): {
    accepted: AiToolCall[];
    refused: AiToolCall[];
  } {
    if (calls.length <= this.maxToolCallsPerIteration) {
      return { accepted: calls, refused: [] };
    }
    return {
      accepted: calls.slice(0, this.maxToolCallsPerIteration),
      refused: calls.slice(this.maxToolCallsPerIteration),
    };
  }

  /** The deterministic tool-result content fed back for a fan-out-refused call. */
  private fanOutRefusalMessage(): string {
    return JSON.stringify({
      success: false,
      error: `Too many tool calls requested in one turn; only the first ${this.maxToolCallsPerIteration} were executed.`,
    });
  }

  /**
   * The customer this conversation is bound to, when known server-side (e.g.
   * a WhatsApp contact linked via `sessionPatch.context.customerId` — see
   * `WhatsappInboundAiService`). Never trusted from the model; only ever read
   * from the persisted `AiConversation.session` jsonb column.
   */
  private sessionCustomerId(
    session: Record<string, unknown> | undefined,
  ): string | undefined {
    const context = session?.context as Record<string, unknown> | undefined;
    const customerId = context?.customerId;
    return typeof customerId === 'string' && customerId.trim()
      ? customerId
      : undefined;
  }

  /** Whether a turn keyed `key` has already started — i.e. this is a replay. */
  hasRequestClaim(tenantId: string, key: string): Promise<boolean> {
    return this.requests.exists(tenantId, key);
  }

  /**
   * Streaming variant of a turn (Feature 2). Runs the SAME shared pipeline as
   * `sendMessage` (see "Shared turn pipeline" above): the same claim, gates,
   * retrieval, prompt assembly, tool loop, persistence, metering, timeline
   * mirroring and failure unwinding — only the provider round differs.
   *
   * Also runs the SAME tool-calling loop as `sendMessage` (discovery/booking +
   * the Dashboard Assistant's admin tools) — a streaming-capable provider
   * reassembles tool_call deltas onto the terminal chunk (see
   * `OpenAiChatProvider.stream()`), so a turn that needs a tool still streams
   * any surrounding text and then the final answer once tools resolve. A
   * provider with no `stream()` (the Noop fallback) falls back to the
   * `complete()`-based loop, emitting the whole answer as one `onToken` call.
   */
  async streamMessage(
    tenantId: string,
    aiConversationId: string,
    dto: SendMessageDto,
    onToken: (delta: string) => void,
    /**
     * Provider facts about the inbound message (WhatsApp `wamid`, media type).
     * Internal-only: deliberately NOT part of SendMessageDto, because that DTO
     * is bound from HTTP request bodies and a client must never be able to
     * assert someone else's `wa_message_id` (it is a uniqueness/dedup key).
     */
    origin?: TurnOrigin & {
      /** Epoch ms after which no further tool round starts (WhatsApp turns). */
      deadlineAt?: number;
    },
    transport: AiExecutionTransport = 'WEBSOCKET',
    memoryLoader?: AiMemoryContextLoader,
    /**
     * Optional per-tool progress signal (see {@link AiToolProgressEvent}).
     * Optional, and trailing, so every existing caller — the WhatsApp bridge,
     * the dashboard socket, the tests — is unaffected by its addition.
     */
    onToolEvent?: AiToolProgressListener,
  ) {
    const turnStart = Date.now();
    const requestKey =
      dto.idempotencyKey ?? origin?.waMessageId ?? randomUUID();
    /**
     * Runs one tool call, bracketed by its progress signal.
     *
     * A local wrapper rather than a change to `timedToolCall`, which is shared
     * with the non-streaming `sendMessage` path that has no listener to notify.
     * `finally` guarantees the client's status clears even when a tool throws.
     */
    const runTool: ToolRunner = async (ctx, call) => {
      onToolEvent?.({ name: call.name, phase: 'start' });
      try {
        return await this.timedToolCall(ctx, call);
      } finally {
        onToolEvent?.({ name: call.name, phase: 'end' });
      }
    };
    const state = newTurnState(tenantId);
    try {
      const begun = await this.beginTurn<StreamReplay>(state, {
        tenantId,
        aiConversationId,
        dto,
        channel: transport,
        requestKey,
        turnStart,
        memoryLoader,
        origin,
        onToken,
      });
      if (begun.kind === 'replay') return begun.replay;
      if (begun.kind === 'scope') return begun.response;
      const { plan } = begun;

      const run = newTurnRun(plan);
      if (plan.provider.stream) {
        run.streamed = true;
        await this.runStreamLoop(
          plan,
          run,
          onToken,
          runTool,
          origin?.deadlineAt,
        );
      } else {
        // No streaming support (Noop fallback) — the SAME complete()-based tool
        // loop as sendMessage, emitted as one onToken call.
        await this.runCompleteLoop(plan, run, runTool, origin?.deadlineAt);
        if (run.content) onToken(run.content);
      }

      // Streaming APIs don't always return real usage. When none is reported the
      // turn stays UNPRICED (below) — these numbers are telemetry only, never a
      // billing basis. Estimated with the SAME mixed-script estimator the prompt
      // budget uses (~1 token per 2 UTF-8 bytes for non-ASCII) rather than a flat
      // 4-chars-per-token rule, which undercounted every Arabic turn by roughly
      // half and made AR/EN token dashboards non-comparable.
      if (!run.usageFromProvider) {
        run.completionTokens = run.content
          ? Math.max(1, this.budgets.estimate(run.content))
          : 0;
        run.promptTokens = this.budgets.estimateMessages(run.messages);
        if (run.lastModel !== 'noop') {
          run.accounting.costMicrousd = null;
          run.accounting.pricingStatus = PRICING_STATUS.UNPRICED;
          await this.recordEstimatedUsage(plan, run);
        }
      }
      const { assistant, totalTokens, mirroredMessageId } =
        await this.finishTurn(plan, run);

      const response = {
        message: assistant,
        retrievedChunks: plan.chunks.length,
        usage: {
          promptTokens: run.promptTokens,
          completionTokens: run.completionTokens,
          totalTokens,
        },
        streamed: run.streamed,
        lastTool: run.lastTool,
        // FND-023 — the mirrored BOT reply's timeline-message id, if one was
        // written this turn. The caller (WhatsappInboundAiService.sendReply)
        // uses it to attach the provider message id once the actual send
        // completes.
        mirroredMessageId,
      };
      await this.requests.complete(tenantId, requestKey, response);
      return response;
    } catch (err) {
      throw await this.failTurn(state, err, {
        method: 'streamMessage',
        tenantId,
        aiConversationId,
        channel: transport,
        requestKey,
        turnStart,
      });
    }
  }

  /**
   * The streaming tool loop: stream a round, forward deltas through the
   * disclosure gate, and — when the model asked for tools — execute them and go
   * again. The gate is the one thing here with no `sendMessage` counterpart.
   */
  private async runStreamLoop(
    plan: TurnPlan,
    run: TurnRun,
    onToken: (delta: string) => void,
    runTool: ToolRunner,
    deadlineAt?: number,
  ): Promise<void> {
    const provider = plan.provider;
    if (!provider.stream) {
      throw new Error('runStreamLoop requires a streaming provider');
    }
    const streamStart = Date.now();
    for (let i = 0; i <= MAX_TOOL_ITERATIONS; i += 1) {
      const wrapUp = this.isWrapUp(i, deadlineAt);
      this.fitRound(plan, run, wrapUp);
      let turnContent = '';
      let sawToolCalls: AiToolCall[] = [];
      let turnUsage:
        | {
            promptTokens: number;
            completionTokens: number;
            cachedPromptTokens?: number;
            cacheWriteTokens?: number;
            providerAttempts?: number;
          }
        | undefined;
      // SD-1: one gate per streaming iteration — its buffer tracks exactly this
      // iteration's turnContent (see the gate's own docblock for why
      // per-iteration, not per-turn).
      const disclosureGate = this.createStreamingDisclosureGate(
        onToken,
        plan.effectiveSystemPrompt,
        plan.tools,
        plan.scopeRedirect,
      );
      for await (const chunk of provider.stream(
        this.providerRequest(plan, run, i, wrapUp),
      )) {
        if (chunk.delta) {
          if (run.firstTokenMs === undefined)
            run.firstTokenMs = Date.now() - plan.turnStart;
          turnContent += chunk.delta;
          // AI-009 (SD-1): no delta reaches the real onToken directly — the
          // gate holds back the trailing window and checks at a bounded cadence
          // before releasing anything.
          disclosureGate.feed(chunk.delta);
        }
        if (chunk.done) {
          if (chunk.toolCalls?.length) sawToolCalls = chunk.toolCalls;
          if (chunk.usage) {
            turnUsage = chunk.usage;
            run.promptTokens += chunk.usage.promptTokens;
            run.completionTokens += chunk.usage.completionTokens;
            run.usageFromProvider = true;
          }
          if (chunk.model) run.lastModel = chunk.model;
        }
      }
      if (turnUsage) {
        await this.accountRound(plan, run, i, {
          model: run.lastModel,
          promptTokens: turnUsage.promptTokens,
          completionTokens: turnUsage.completionTokens,
          cachedPromptTokens: turnUsage.cachedPromptTokens,
          // Streaming is the DOMINANT chat path here (dashboard WS, WhatsApp,
          // guest widget all stream), so omitting this would under-bill cache
          // writes almost everywhere while the non-streaming path looked correct.
          cacheWriteTokens: turnUsage.cacheWriteTokens,
          providerAttempts: turnUsage.providerAttempts,
        });
      }
      // A wrap-up completion never runs tools, whatever the provider sent back.
      if (wrapUp || sawToolCalls.length === 0) {
        // AI-009 (SD-1 points 4-6): final check on the complete iteration
        // content, before persistence and before the completion reply (ai:done).
        // On a trip the redacted form replaces the content here; no further
        // deltas were ever released.
        //
        // F-15: an empty wrap-up gets the fixed fallback, and — unlike the
        // model's own text — it was never fed through the gate, so it is
        // released to the client here.
        const emptyWrapUp = wrapUp && !turnContent.trim();
        const checked = disclosureGate.finalize(
          emptyWrapUp ? TOOL_LOOP_FALLBACK_TEXT : turnContent,
        );
        run.content = checked.content;
        run.promptDisclosureBlocked = checked.blocked;
        if (checked.scopeBlocked)
          this.logScopeBlock(
            plan.tenantId,
            plan.aiConversationId,
            'reply-code',
          );
        if (emptyWrapUp && !checked.blocked) onToken(run.content);
        break;
      }
      await this.runToolRound(plan, run, turnContent, sawToolCalls, runTool);
    }
    run.streamingDurationMs = Date.now() - streamStart;
  }

  /**
   * Best-effort mirror of an AI turn into the unified Conversation/Message
   * timeline (sender_type CUSTOMER or BOT). `ai_messages` remains the AI engine's
   * own store; the `messages` mirror is what agents / inbox / search / analytics
   * read. A mirror failure must NOT break the AI turn (the bot stays available),
   * so it is logged rather than thrown.
   */
  /**
   * Returns the mirrored Message row (FND-023) — callers on the OUTBOUND/BOT
   * side use its id to later attach the provider message id once the actual
   * WhatsApp send completes (see `mirroredMessageId` on `streamMessage`'s
   * response), which is what lets a delivery/read webhook find its way back
   * to this reply. `null` on failure (mirroring is best-effort; a timeline
   * write must never fail the AI turn itself).
   */
  private async mirrorToTimeline(
    tenantId: string,
    conversationId: string,
    senderType: 'CUSTOMER' | 'BOT',
    content: string,
    origin?: { waMessageId?: string; messageType?: string },
  ): Promise<Message | null> {
    try {
      return await this.timeline.recordChannelMessage(
        tenantId,
        conversationId,
        senderType,
        content,
        undefined,
        origin,
      );
    } catch (err) {
      this.logger.warn(
        `timeline mirror (${senderType}) failed for conversation ${conversationId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /**
   * Delegates to the shared channel→feature map. `route`
   * (`ai.chat.<channel>`) remains the finer per-channel key; this coarse value
   * is what the feature-keyed policies consume.
   */
  private featureForChannel(channel: string): AiFeature {
    return featureForChannel(channel);
  }

  private mapRole(role: string): 'system' | 'user' | 'assistant' {
    if (role === AI_MESSAGE_ROLE.ASSISTANT) return 'assistant';
    if (role === AI_MESSAGE_ROLE.SYSTEM) return 'system';
    return 'user';
  }

  /**
   * Never spend prompt tokens advertising dashboard tools the current actor is
   * not authorized to execute. The dispatcher remains the enforcement point;
   * this is defense-in-depth and keeps the authorized set within its budget.
   *
   * `channel` is REQUIRED (not defaulted) so a call site that forgets to pass
   * it fails to compile rather than silently falling through to the staff
   * branch — the exact mistake that would hand a WhatsApp turn the
   * cross-tenant discovery tools this method exists to keep off that channel.
   */
  private availableTools(channel: AiExecutionTransport): AiToolDefinition[] {
    const user = this.ctx.getUser();
    const permissions = new Set(user?.permissions ?? []);

    // F-7: an ANONYMOUS visitor gets the public booking toolset — and only that.
    // Previously `AI_TOOLS` was spread in unconditionally, so a guest was
    // offered `book_appointment` / `reschedule_appointment` /
    // `cancel_appointment`, every one of which returns "Forbidden" at dispatch.
    // That wasted prompt-schema budget and, worse, invited the model to promise
    // a booking it could not perform.
    if (user?.guest) {
      return [
        ...AI_TOOLS.filter((t) => PUBLIC_DISCOVERY_TOOL_NAMES.includes(t.name)),
        ...AI_PUBLIC_BOOKING_TOOLS,
      ];
    }

    // WhatsApp: the tenant's own bot actor is AUTHENTICATED (never a guest),
    // so without this branch it would fall into the staff branch below and
    // inherit `search_clinics` / `get_clinic_details` /
    // `search_public_availability` — cross-tenant discovery tools that carry
    // no entry in AI_TOOL_PERMISSION and so pass the staff filter unchecked.
    // A patient messaging Clinic A's own WhatsApp number must never be able
    // to have the model surface Clinic B. Checked here, before the staff
    // branch, on purpose. See WHATSAPP_CHANNEL_TOOL_NAMES' own docblock for
    // why the toolset is tenant-scoped discovery + booking, not a filtered
    // AI_TOOLS.
    if (channel === AI_CHANNEL.WHATSAPP) {
      // The booking steps first: they are how a WhatsApp patient books.
      return [
        ...AI_WHATSAPP_BOOKING_TOOLS,
        ...AI_TOOLS.filter((t) => WHATSAPP_CHANNEL_TOOL_NAMES.includes(t.name)),
      ];
    }

    // Authenticated principals: the own-clinic and booking tools, each advertised
    // only when the actor could actually execute it. Never the cross-clinic
    // discovery tools — a staff turn reads its own clinic and no other.
    const booking = AI_TOOLS.filter((tool) => {
      if (CROSS_CLINIC_TOOL_NAMES.includes(tool.name)) return false;
      if (WHATSAPP_ONLY_TOOL_NAMES.includes(tool.name)) return false;
      const required =
        AI_TOOL_PERMISSION[tool.name] ?? STAFF_LIST_TOOL_PERMISSION[tool.name];
      return required ? permissions.has(required) : true;
    });
    const admin = AI_ADMIN_TOOLS.filter((tool) => {
      const required = AI_ADMIN_TOOL_PERMISSION[tool.name as AiAdminToolName];
      return required ? permissions.has(required) : false;
    });
    return [...booking, ...admin];
  }

  /**
   * The platform default system prompt for a turn whose agent supplies none.
   *
   * Mirrors `availableTools()`'s own branching so the instructions always
   * describe the toolset the model was actually handed: only the public widget
   * is told about `list_cities`, because only it is offered that tool; only
   * WhatsApp is told to start from `list_clinic_branches`, because only it is
   * offered that (own-clinic, not cross-tenant) discovery toolset.
   *
   * Platform-owned code constants, never a clinic-selectable `ai_prompts` row —
   * agents, models and prompts are Admin-controlled configuration.
   */
  private defaultSystemPrompt(channel: AiExecutionTransport): string {
    if (this.ctx.getUser()?.guest) return DEFAULT_PUBLIC_BOOKING_SYSTEM_PROMPT;
    if (channel === AI_CHANNEL.WHATSAPP) return DEFAULT_WHATSAPP_SYSTEM_PROMPT;
    return DEFAULT_ASSISTANT_SYSTEM_PROMPT;
  }

  /**
   * F-12: the prompt a turn runs under = the platform core for its surface, with
   * the clinic's agent text (when there is one) ON TOP of it.
   *
   * Before, `agent.system_prompt || default` — the agent text REPLACED the core,
   * so a clinic Owner's one-line persona removed the clinical-safety boundary, the
   * no-invention rule and the WhatsApp own-clinic rules. `corePrompt` and
   * `clinicInstructions` are returned apart because the budget truncates them
   * separately; `effectiveSystemPrompt` is both together, which is what the
   * disclosure check has to protect from being recited.
   */
  private composeSystemPrompt(
    channel: AiExecutionTransport,
    agent: AiAgent | undefined,
    clinicDirectives?: string,
  ): {
    corePrompt: string;
    clinicInstructions: string | undefined;
    clinicDirectives: string | undefined;
    effectiveSystemPrompt: string;
  } {
    const corePrompt = this.defaultSystemPrompt(channel);
    const clinicInstructions = composeClinicInstructions(agent?.system_prompt);
    return {
      corePrompt,
      clinicInstructions,
      clinicDirectives,
      // Everything the model is told in the clinic's name is part of what the
      // disclosure check must keep from being recited back.
      effectiveSystemPrompt: [corePrompt, clinicInstructions, clinicDirectives]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  /**
   * The framed block of this clinic's ACTIVE directives (Prompts tab), or
   * `undefined`. Read fresh on every turn, so activating, deactivating or
   * deleting a directive changes the very next reply.
   *
   * `scopeTenantId` is the server-resolved owner of the turn: the conversation
   * tenant, or — on the public widget only — the clinic `resolveKnowledgeScope`
   * re-validated against live data. Never a request value. A guest still on the
   * shared discovery tenant has no clinic yet and so no directives.
   *
   * Never throws: a failed read degrades to "no directives" (the platform core
   * is untouched), logged with identifiers only — same posture as
   * `buildBookingContext`.
   */
  private async loadClinicDirectives(
    scopeTenantId: string,
    conversationTenantId: string,
    agent: AiAgent | undefined,
  ): Promise<string | undefined> {
    if (this.ctx.getUser()?.guest && scopeTenantId === conversationTenantId) {
      return undefined;
    }
    try {
      return composeClinicDirectives(
        await this.directives.findActiveForTurn(scopeTenantId, agent?.id),
      );
    } catch (err) {
      this.logger.warn(
        `clinic directives unavailable (tenant=${scopeTenantId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return undefined;
    }
  }

  /**
   * F-10: does the scope guard apply to this turn? The two surfaces a stranger
   * reaches — the public widget (a guest principal) and a clinic's WhatsApp number
   * (the bridge-only transport, see F-13) — and never the signed-in staff
   * assistant. `AI_SCOPE_GUARD_ENABLED=false` is the operator's kill switch.
   */
  private scopeGuardActive(channel: AiExecutionTransport): boolean {
    if (String(this.config.get('AI_SCOPE_GUARD_ENABLED', 'true')) === 'false') {
      return false;
    }
    return !!this.ctx.getUser()?.guest || channel === AI_CHANNEL.WHATSAPP;
  }

  /** What tripped, never what was said: the message itself stays out of the log. */
  private logScopeBlock(
    tenantId: string,
    aiConversationId: string,
    kind: ScopeCategory | 'reply-code',
  ): void {
    this.logger.warn(
      `scope guard: ${kind} (tenant=${tenantId}, conversation=${aiConversationId})`,
    );
    this.platformMetrics?.recordAiScopeBlock(
      this.ctx.getUser()?.guest ? 'public' : 'whatsapp',
      kind,
    );
  }

  /**
   * F-10: finish a turn the scope guard refused, WITHOUT a model.
   *
   * It is still a turn — the visitor's message and the redirect are persisted (and
   * mirrored to the inbox on WhatsApp), the request is completed so a retry of the
   * same key replays it, and a metrics row records it with zero tokens. What it is
   * not: no quota was reserved (the caller checks before that), no retrieval, no
   * tool, no provider call and no cost row, and no usage row — nothing was spent.
   */
  private async answerOutOfScope(p: {
    tenantId: string;
    session: Record<string, unknown> | undefined;
    aiConversationId: string;
    linkedConversationId: string | undefined;
    content: string;
    origin?: { waMessageId?: string; messageType?: string };
    onToken?: (delta: string) => void;
    requestKey: string;
    channel: AiExecutionTransport;
    route: string;
    feature: AiFeature;
    processing: ProcessingDescriptor;
    turnStart: number;
    category: ScopeCategory;
  }): Promise<OutOfScopeResponse> {
    this.logScopeBlock(p.tenantId, p.aiConversationId, p.category);
    const reply = scopeRefusal(p.content);
    await this.messages.save(
      this.messages.create({
        ai_conversation_id: p.aiConversationId,
        tenant: { id: p.tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.USER,
        content: p.content,
        tokens_used: 0,
      }),
    );
    if (p.linkedConversationId) {
      await this.mirrorToTimeline(
        p.tenantId,
        p.linkedConversationId,
        'CUSTOMER',
        p.content,
        p.origin,
      );
    }
    const assistant = await this.messages.save(
      this.messages.create({
        ai_conversation_id: p.aiConversationId,
        tenant: { id: p.tenantId } as Tenant,
        role: AI_MESSAGE_ROLE.ASSISTANT,
        content: reply,
        tokens_used: 0,
      }),
    );
    let mirroredMessageId: string | null = null;
    if (p.linkedConversationId) {
      const mirrored = await this.mirrorToTimeline(
        p.tenantId,
        p.linkedConversationId,
        'BOT',
        reply,
      );
      mirroredMessageId = mirrored?.id ?? null;
    }
    p.onToken?.(reply);
    await this.metrics.record({
      tenantId: this.meterTenantFor(
        p.tenantId,
        await this.resolveKnowledgeScope(p.session, p.tenantId),
      ),
      costOwner: this.costOwnerForTurn(),
      aiConversationId: p.aiConversationId,
      channel: p.channel,
      model: 'scope-guard',
      feature: p.feature,
      route: p.route,
      idempotencyKey: p.requestKey,
      streamed: false,
      fallback: false,
      success: true,
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      toolCallsCount: 0,
      toolSuccessCount: 0,
      toolFailureCount: 0,
      toolCallsTruncated: 0,
      promptDisclosureBlocked: false,
      toolExecMs: 0,
      totalLatencyMs: Date.now() - p.turnStart,
      correlationId: this.ctx.getCorrelationId(),
      actorUserId: this.ctx.getUser()?.guest
        ? null
        : (this.ctx.getUser()?.id ?? null),
      processing: p.processing,
    });
    const response = {
      message: assistant,
      retrievedChunks: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      streamed: false,
      fallback: false,
      lastTool: undefined as
        | { name: string; result: Record<string, unknown> }
        | undefined,
      mirroredMessageId,
    };
    await this.requests.complete(p.tenantId, p.requestKey, response);
    return response;
  }

  /**
   * F-20: which tenant this turn's COST and USAGE rows belong to.
   *
   * An anonymous visitor's conversation lives in the shared guest-discovery tenant
   * — it owns the chat rows and nothing else — so every guest turn's cost, usage
   * and metrics rows landed there (302 rows, none on the clinic) while the
   * booking tool call, and the retrieval embedding, already named the clinic. A
   * clinic could not see what its public assistant cost.
   *
   * Once the visitor has chosen a clinic, `resolveKnowledgeScope` has re-proved it
   * against live data (approved, active, opted in to public booking), and that is
   * the tenant to attribute to; before that, or if the choice no longer holds, it
   * stays the conversation's own tenant. Only ever re-attributes a GUEST turn —
   * a staff or WhatsApp turn is always its own tenant's.
   *
   * WHAT THIS DOES NOT MOVE. The quota counter (`UsageService`, the plan's AI-token
   * cap) and the entitlement check still use the conversation tenant. Charging a
   * clinic's purchased quota for anonymous visitors — and refusing a visitor
   * mid-conversation because the clinic ran out — is a commercial decision, not a
   * bookkeeping fix; see the Phase 3 log.
   */
  private meterTenantFor(
    conversationTenantId: string,
    resolvedTenantId: string,
  ): string {
    return this.ctx.getUser()?.guest ? resolvedTenantId : conversationTenantId;
  }

  /**
   * Who pays for this turn. An anonymous visitor's turn is the public booking
   * assistant: its plan meter is the guest-discovery tenant (unlimited, owned by
   * ZiyaraTech), never the clinic, so its ledger rows are PLATFORM even though
   * `meterTenantFor` attributes them to the chosen clinic. Staff, WhatsApp and
   * API turns are charged to the clinic's own plan, so they are CLINIC.
   */
  private costOwnerForTurn(): AiCostOwner {
    return this.ctx.getUser()?.guest
      ? AI_COST_OWNER.PLATFORM
      : AI_COST_OWNER.CLINIC;
  }

  /**
   * A stream that ended without the provider's usage chunk is metered on the
   * server's estimate (`streamMessage`). The ledger records that same estimate,
   * marked `usage_estimated` and UNPRICED, so the clinic's screens, which read the
   * ledger, show what the plan meter was charged. Without this row the two
   * disagree for exactly these turns. Best-effort, like every interactive ledger
   * write.
   */
  private async recordEstimatedUsage(
    plan: TurnPlan,
    run: TurnRun,
  ): Promise<void> {
    await this.costs.record({
      tenantId: plan.state.meterTenantId,
      aiConversationId: plan.aiConversationId,
      idempotencyKey: `${plan.requestKey}:chat:estimated`,
      requestKind: 'CHAT',
      provider: plan.provider.name,
      model: run.lastModel,
      feature: plan.state.featureForMetric,
      route: plan.route,
      channel: plan.channel,
      executionMode: plan.state.processing.executionMode,
      region: plan.state.processing.region,
      inputTokens: run.promptTokens,
      outputTokens: run.completionTokens,
      toolLoopIndex: 0,
      success: true,
      errorCode: 'USAGE_ESTIMATED',
      usageEstimated: true,
      costOwner: plan.state.costOwner,
      quote: {
        status: PRICING_STATUS.UNPRICED,
        provider: plan.provider.name,
        requestedModel: run.lastModel,
        executionMode: 'STANDARD',
        costMicrousd: null,
      },
    });
  }

  /**
   * The ESTABLISHED BOOKING CONTEXT block for a PUBLIC turn, or `undefined`.
   *
   * Public surfaces only: it is built from the anonymous booking session, which
   * no authenticated staff turn has. Never throws — a turn must still be
   * answerable when this cannot be produced, so a failure degrades to no block
   * rather than to no reply.
   */
  private async buildBookingContext(
    tenantId: string,
    aiConversationId: string,
    channel?: AiExecutionTransport,
  ): Promise<string | undefined> {
    const user = this.ctx.getUser();
    // F-28: a WhatsApp patient is not a guest, but their turns have the same
    // amnesia — the own-clinic working set is that channel's pinned block. It
    // always carries today's date, so a WhatsApp turn never resolves "tomorrow"
    // from the model's memory.
    const ownClinic = !user?.guest && !!user && channel === AI_CHANNEL.WHATSAPP;
    if (!user?.guest && !ownClinic) return undefined;
    try {
      if (ownClinic) {
        return (
          (await this.dispatch.describeOwnClinicContext(
            tenantId,
            aiConversationId,
          )) ?? undefined
        );
      }
      return (
        (await this.bookingContext.describeSelection(
          tenantId,
          aiConversationId,
          user,
        )) ?? undefined
      );
    } catch (err) {
      this.logger.warn(
        `booking context unavailable for ${aiConversationId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // The working set could not be read, the date still can: a turn must not
      // lose its clock because a branch lookup failed.
      return ownClinic
        ? `ESTABLISHED BOOKING CONTEXT\n- ${describeToday()}`
        : undefined;
    }
  }

  /**
   * Rebuilds the pinned booking-context system message IN PLACE after a tool
   * call changed the selection, so the model never sees a fresh tool result
   * sitting beside a stale statement of what has been established.
   *
   * Identified by position, not by content: it is the SECOND system message,
   * the only other one being the turn's own system prompt. Replaced when the
   * refreshed block still has content, removed when the selection has become
   * empty — leaving the old text in place would be worse than having none.
   */
  private async refreshBookingContext(
    messages: AiChatMessage[],
    tenantId: string,
    aiConversationId: string,
    calls: AiToolCall[],
    channel: AiExecutionTransport,
  ): Promise<AiChatMessage[]> {
    if (!calls.some((c) => BOOKING_CONTEXT_MUTATING_TOOLS.has(c.name))) {
      return messages;
    }
    const refreshed = await this.buildBookingContext(
      tenantId,
      aiConversationId,
      channel,
    );
    const systemIndexes = messages
      .map((m, i) => (m.role === 'system' ? i : -1))
      .filter((i) => i >= 0);
    const slot = systemIndexes[1];

    if (slot === undefined) {
      // No block was pinned at assembly time (nothing had been selected yet) —
      // a `select_*` inside this very turn has now created one.
      if (!refreshed) return messages;
      const after = systemIndexes[0] ?? -1;
      const next = [...messages];
      next.splice(after + 1, 0, { role: 'system', content: refreshed });
      return next;
    }
    const next = [...messages];
    if (refreshed) next[slot] = { role: 'system', content: refreshed };
    else next.splice(slot, 1);
    return next;
  }

  /**
   * WHICH tenant's Knowledge this turn may retrieve.
   *
   * For every authenticated surface this is simply the conversation's own
   * tenant — unchanged, and the only value RAG has ever been given.
   *
   * The public widget is the exception. An anonymous visitor's socket is
   * authenticated into the shared `__guest_discovery__` tenant, which owns the
   * chat rows and NOTHING else — so retrieving under it can only ever return
   * zero chunks, which is exactly why a clinic's Knowledge never reached the
   * public chatbot. Once the visitor has actually chosen a clinic, that
   * clinic's own Knowledge becomes the right scope.
   *
   * Why `selectedClinicId` is safe to scope on, and why it is not a client
   * `tenantId` override:
   *  - It is absent from `SESSION_CLIENT_PATCHABLE_KEYS`, so `patchFromClient`
   *    silently drops it: no socket payload, DTO or tool argument can write it.
   *  - Its ONLY writer is `AiToolDispatchService.selectClinic`, via
   *    `PublicBookingContextService.patchSelection`, and only AFTER
   *    `PublicDiscoveryService.clinicDetail` has proven the clinic is APPROVED,
   *    active, not soft-deleted and opted in to public booking.
   *  - Its platform access is deliberately NOT required (owner decision
   *    2026-12-09): a clinic that is visible on ZiyaraBooking but locked keeps
   *    its Knowledge in the assistant, so a visitor on its page still gets real
   *    answers about it; only an online booking is refused (SUB-18).
   *  - It is re-validated HERE on every turn against live data, not trusted as
   *    recorded, so an opt-out or deactivation mid-conversation takes effect
   *    immediately — the same posture as
   *    `PublicBookingContextService.resolveTenantFromBranch`.
   *
   * Fails closed: before a clinic is selected, or if the recorded one is no
   * longer publicly bookable, the scope stays the conversation's own tenant.
   * Exactly ONE tenant id is ever returned, so retrieval remains single-tenant
   * and cross-clinic reads are impossible.
   */
  private async resolveKnowledgeScope(
    session: Record<string, unknown> | undefined,
    conversationTenantId: string,
  ): Promise<string> {
    const selected = session?.selectedClinicId;
    if (typeof selected !== 'string' || !selected.trim()) {
      return conversationTenantId;
    }
    if (selected === conversationTenantId) return conversationTenantId;

    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT t.id
         FROM tenants t
         LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
        WHERE t.id = $1
          AND t.approval_status = 'APPROVED'
          AND t.is_active = true
          AND t.deleted_at IS NULL
          AND COALESCE(ts.public_booking_enabled, false) = true
          AND ${VISIBLE_WHILE_LOCKED}
          AND ${clinicIsMarketplaceApproved()}
        LIMIT 1`,
      [selected],
    );
    return rows[0]?.id ?? conversationTenantId;
  }

  /**
   * Single pricing formula — shared by `recordCost` and the metrics recorder.
   *
   * Takes one options object rather than a positional list: this call carries
   * the turn's identity (tenant/conversation/key), its attribution (feature,
   * route, channel) AND its processing descriptor (execution mode + residency
   * region), and a nine-plus-argument positional signature made every added
   * dimension a silent mis-ordering risk at three call sites.
   */
  private async recordCompletionCost(input: {
    tenantId: string;
    aiConversationId: string;
    requestKey: string;
    channel: string;
    route: string;
    feature: AiFeature;
    loop: number;
    provider: string;
    completion: Pick<
      AiCompletionResult,
      | 'model'
      | 'promptTokens'
      | 'completionTokens'
      | 'cachedPromptTokens'
      | 'cacheWriteTokens'
      | 'providerAttempts'
    >;
    accounting: TurnAccounting;
    processing: ProcessingDescriptor;
    costOwner: AiCostOwner;
  }): Promise<void> {
    const {
      costOwner,
      tenantId,
      aiConversationId,
      requestKey,
      channel,
      route,
      feature,
      loop,
      provider,
      completion,
      accounting,
      processing,
    } = input;
    // Priced at the rate set for THIS turn's processing dimensions. A residency
    // turn against a model with no residency rates comes back UNPRICED rather
    // than billed at the global rate — the same guarantee batch already had.
    const quote = this.costs.quoteChat(
      completion.model,
      completion.promptTokens,
      completion.completionTokens,
      completion.cachedPromptTokens ?? 0,
      provider,
      processing.executionMode,
      processing.residencyRequired,
      // Costs nothing for every model that bills cache writes at the input rate;
      // charged as a surcharge only where the catalog declares a distinct rate.
      completion.cacheWriteTokens ?? 0,
    );
    await this.costs.record({
      tenantId,
      aiConversationId,
      idempotencyKey: `${requestKey}:chat:${loop}`,
      requestKind: 'CHAT',
      provider,
      model: completion.model,
      feature,
      route,
      channel,
      // G11: `ai_cost_entries` has carried these two columns since the batch
      // migration, but the chat path never populated them — so a turn processed
      // under an enforced regional deployment was still recorded as global.
      executionMode: processing.executionMode,
      region: processing.region,
      inputTokens: completion.promptTokens,
      cachedInputTokens: completion.cachedPromptTokens ?? 0,
      cacheWriteTokens: completion.cacheWriteTokens ?? 0,
      outputTokens: completion.completionTokens,
      cachedRequestCount: (completion.cachedPromptTokens ?? 0) > 0 ? 1 : 0,
      toolLoopIndex: loop,
      providerAttempts: completion.providerAttempts ?? 1,
      success: true,
      quote,
      costOwner,
    });
    if ((completion.providerAttempts ?? 1) > 1) {
      await this.costs.record({
        tenantId,
        aiConversationId,
        idempotencyKey: `${requestKey}:chat:${loop}:retry-uncertainty`,
        requestKind: 'CHAT',
        provider,
        model: completion.model,
        feature,
        route,
        channel,
        costOwner,
        executionMode: processing.executionMode,
        region: processing.region,
        success: false,
        errorCode: 'RETRY_USAGE_UNKNOWN',
        quote: {
          status: PRICING_STATUS.UNPRICED,
          provider,
          requestedModel: completion.model,
          executionMode: 'STANDARD',
          costMicrousd: null,
        },
      });
      accounting.pricingStatus = PRICING_STATUS.UNPRICED;
    }
    if (quote.costMicrousd === null) {
      accounting.costMicrousd = null;
      accounting.pricingStatus = PRICING_STATUS.UNPRICED;
    } else if (accounting.costMicrousd !== null) {
      accounting.costMicrousd += quote.costMicrousd;
    }
  }

  /**
   * A stored idempotent response may only be replayed into the conversation
   * that produced it.
   *
   * The request ledger is keyed by `(tenant, idempotencyKey)` and the key is
   * client-supplied. The conversation this call names has already been proven
   * to be the caller's, but nothing tied the KEY to it — so a caller who
   * presented a key belonging to a different conversation in the same tenant
   * was handed that conversation's stored reply, including its last tool
   * result (a booking confirmation carries the appointment id and payment
   * link). Every anonymous visitor shares one tenant, which makes that a
   * visitor-to-visitor boundary rather than a same-clinic one. Refused with the
   * same CONFLICT an in-flight duplicate gets, so the answer says nothing about
   * whose key it was.
   */
  private assertReplayBelongsTo(
    replay: { message?: { ai_conversation_id?: string } | null },
    aiConversationId: string,
  ): void {
    if (replay.message?.ai_conversation_id === aiConversationId) return;
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'This idempotency key was already used for a different request.',
    });
  }

  private totalTruncated(t: PromptBudgetTelemetry): number {
    return (
      t.truncatedSystemTokens +
      t.truncatedHistoryTokens +
      t.truncatedRagTokens +
      t.truncatedMemoryTokens +
      t.truncatedToolTokens +
      t.truncatedToolSchemaTokens
    );
  }

  /**
   * Atomically increment the monthly cost row (tenant-level). Same race-safety
   * rationale as recordUsage; conflict target is UNIQUE(tenantId, period_month).
   * `cost` is pre-computed via `computeCost` (shared with the metrics recorder,
   * so both stores always agree on the same figure for the same turn).
   */
}
