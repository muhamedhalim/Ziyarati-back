import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';

import { AiConversation } from '../../entities/AI Agent/AiConversation';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { AiAgent } from '../../entities/AI Agent/AiAgent';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';

import { AiRagService } from './ai-rag.service';
import { AiProviderFactory } from './providers/ai-provider.factory';
import { SendMessageDto } from './dto/send-message.dto';
import { UsageService } from '../subscription-billing/usage.service';
import { USAGE_METRIC } from '../entitlements/usage-metric';
import { SubscriptionService } from '../subscription-billing/subscription.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { ConversationExecutionService } from '../conversations/conversation-execution.service';
import { AiToolDispatchService } from './tools/ai-tool-dispatch.service';
import { PublicBookingContextService } from '../public-booking/public-booking-context.service';
import { AiMetricsService } from './ai-metrics.service';
import {
  AI_QUOTA_RESERVATION_KIND,
  AiQuotaReservationService,
} from './execution/ai-quota-reservation.service';
import { MetricsService } from '../../metrics/metrics.service';
import { AI_CONVERSATION_STATUS, AI_MESSAGE_ROLE } from './ai.constants';
import { AiProcessingPolicyService } from './execution/ai-processing-policy.service';
import { AiPromptService } from './ai-prompt.service';
import { AiPromptBudgetService } from './prompt/ai-prompt-budget.service';
import { screenUserMessage } from './guardrails/scope-guard';
import { AiCostLedgerService } from './cost/ai-cost-ledger.service';
import {
  newTurnRun,
  newTurnState,
  TurnPlan,
  TurnState,
} from './execution/ai-turn.types';
import { AiUsageMeteringService } from './execution/ai-usage-metering.service';
import { PRICING_STATUS } from './cost/ai-price-catalog.service';
import { AiRequestExecutionService } from './idempotency/ai-request-execution.service';
import { AiModelRouterService } from './routing/ai-model-router.service';
import { SystemSettingService } from '../platform/system-setting.service';
import { AI_TOOL_SURFACE, toolSurfaceFor } from './tools/ai-tool-surface';
import {
  extractPatientIdentity,
  sealPatientIdentity,
} from '../public-booking/booking-patient-identity';
import { AiTurnAccounting } from './execution/ai-turn-accounting';
import { AiTimelineMirror } from './execution/ai-timeline-mirror';
import { AiTurnGuards } from './execution/ai-turn-guards';
import { AiTurnContext } from './execution/ai-turn-context';
import { AiTurnPlanner } from './execution/ai-turn-planner';
import { AiToolLoop } from './execution/ai-tool-loop';
import { AiTurnOutcome } from './execution/ai-turn-outcome';
import { AiOutOfScopeReply } from './execution/ai-out-of-scope-reply';
export * from './execution/ai-turn-contracts';
import {
  DEFAULT_AI_TOKEN_RESERVE,
  type AiExecutionTransport,
  type AiMemoryContextLoader,
  type AiToolProgressListener,
  type OutOfScopeResponse,
  type SendReplay,
  type StreamReplay,
  type TurnOrigin,
  type TurnReplay,
  type ToolRunner,
} from './execution/ai-turn-contracts';

@Injectable()
export class AiExecutionService {
  private readonly logger = new Logger('AiExecutionService');
  /** AI-023 (FR-048): the per-round-trip tool-call fan-out cap, read from config. */
  private readonly maxToolCallsPerIteration: number;
  /** Final-row persistence + usage/quota metering shared by both turn paths. */
  private readonly metering: AiUsageMeteringService;
  /** Durable AI-token reservations, settled by the turn or the recovery sweep. */
  private readonly reservations: AiQuotaReservationService;

  private readonly accounting: AiTurnAccounting;
  private readonly mirror: AiTimelineMirror;
  private readonly guards: AiTurnGuards;
  private readonly context: AiTurnContext;
  private readonly planner: AiTurnPlanner;
  private readonly loop: AiToolLoop;
  private readonly outcome: AiTurnOutcome;
  private readonly outOfScope: AiOutOfScopeReply;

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

    // Audit P-01: the turn pipeline lives in these units; this class is the
    // façade (constructor and public API unchanged).
    this.accounting = new AiTurnAccounting(this.ctx, this.costs);
    this.mirror = new AiTimelineMirror(
      this.aiConversations,
      this.messages,
      this.timeline,
      this.emitter,
      this.logger,
      (sender) => this.platformMetrics?.recordAiTimelineMirrorFailure(sender),
    );
    this.guards = new AiTurnGuards(
      this.ctx,
      this.access,
      this.config,
      this.logger,
      this.maxToolCallsPerIteration,
      this.platformMetrics,
    );
    this.context = new AiTurnContext(
      this.dataSource,
      this.dispatch,
      this.ctx,
      this.platformSettings,
      this.bookingContext,
      this.directives,
      this.logger,
    );
    this.planner = new AiTurnPlanner(
      this.messages,
      this.rag,
      this.providers,
      this.ctx,
      this.budgets,
      this.modelRouter,
      this.reservations,
      this.accounting,
      this.guards,
      this.context,
    );
    this.loop = new AiToolLoop(
      this.dispatch,
      this.budgets,
      this.accounting,
      this.guards,
      this.context,
    );
    this.outcome = new AiTurnOutcome(
      this.metrics,
      this.costs,
      this.requests,
      this.logger,
      this.metering,
      this.reservations,
      this.accounting,
      this.mirror,
    );
    this.outOfScope = new AiOutOfScopeReply(
      this.messages,
      this.ctx,
      this.metrics,
      this.requests,
      this.accounting,
      this.mirror,
      this.guards,
      this.context,
    );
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
      await this.loop.runCompleteLoop(plan, run, (ctx, call) =>
        this.loop.timedToolCall(ctx, call),
      );
      const { assistant, totalTokens } = await this.outcome.finishTurn(
        plan,
        run,
      );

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
      throw await this.outcome.failTurn(state, err, {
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
    const { tenantId, aiConversationId, channel, requestKey } = p;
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
    state.featureForMetric = this.context.featureForChannel(logicalChannel);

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
        this.guards.assertReplayBelongsTo(replay, aiConversationId);
        // AI-009 (SD-1 §Paths not needing the buffer): this content was already
        // checked by the disclosure gate at WRITE time (a blocked turn's
        // persisted content is already the redacted form), so it is
        // deliberately NOT re-checked here. Streaming re-emits it so the socket
        // still renders the stored reply.
        if (replay.message?.content) p.onToken?.(replay.message.content);
        return { kind: 'replay', replay };
      }
    }
    // The same request is still running (a client re-sent it after its own
    // watchdog fired, or after a reconnect). Not a failure: that turn's answer
    // is still coming, so the caller is told to wait rather than to retry.
    if (claim === 'IN_FLIGHT') {
      throw new AppError(ErrorCode.AI_TURN_IN_PROGRESS, {
        internalContext: { claimState: claim },
        message: 'The same AI request is already in progress.',
      });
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
    await this.guards.assertAiEntitled(tenantId);

    // FND-031: also enforced at the route level (SubscriptionAccessGuard, for
    // the HTTP path) — repeated here so a QUEUED/worker-triggered call into this
    // same seam is covered too.
    await this.subscriptions.assertBillableActionAllowed(tenantId);

    // From here on the message no longer contains a patient's ID number: it is
    // taken out before anything stores it, retrieves with it or sends it.
    p.dto = await this.capturePatientIdentity(p, logicalChannel);
    const { dto } = p;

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
    if (this.guards.scopeGuardActive(channel)) {
      const verdict = screenUserMessage(dto.content);
      if (verdict.blocked && verdict.category) {
        return {
          kind: 'scope',
          response: await this.outOfScope.answerOutOfScope({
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
      await this.mirror.mirrorToTimeline(
        tenantId,
        linkedConversationId,
        'CUSTOMER',
        dto.content,
        p.origin,
      );
    }

    return {
      kind: 'ready',
      plan: await this.planner.assemblePlan(state, p, {
        aiConv,
        agent,
        linkedConversationId,
        userMessage,
      }),
    };
  }

  /**
   * The National ID / Iqama a patient typed, taken out of their message and kept
   * encrypted on the server-side booking session (`booking-patient-identity.ts`
   * says why the model must never hold it). One place for both patient-facing
   * assistants; a staff turn is left alone.
   *
   * A WhatsApp message is already on the inbox timeline, stored by the bridge
   * before any AI decision, so that copy is masked too — after the number is
   * safely kept, and only when the assistant is the one handling it: with a
   * person handling the chat, staff still see what the patient wrote.
   */
  private async capturePatientIdentity(
    p: {
      tenantId: string;
      aiConversationId: string;
      dto: SendMessageDto;
      origin?: TurnOrigin;
    },
    channel: string,
  ): Promise<SendMessageDto> {
    if (
      toolSurfaceFor(this.ctx.getUser(), channel) ===
      AI_TOOL_SURFACE.CLINIC_STAFF
    ) {
      return p.dto;
    }
    const { text, identity } = extractPatientIdentity(p.dto.content);
    if (text === p.dto.content) return p.dto;
    // Two different numbers in one message: none is kept, the patient is asked.
    if (identity) {
      await this.bookingContext.patchSelection(p.tenantId, p.aiConversationId, {
        patientIdentity: sealPatientIdentity(identity),
      });
    }
    if (p.origin?.waMessageId) {
      await this.timeline
        .maskInboundContent(p.tenantId, p.origin.waMessageId, text)
        .catch(() =>
          this.logger.warn(
            `could not mask an ID number on the timeline (conversation ${p.aiConversationId})`,
          ),
        );
    }
    return { ...p.dto, content: text };
  }

  /**
   * A person answered from the inbox on a conversation the AI serves: adds
   * their reply to the AI session's history. See `AiTimelineMirror`.
   */
  recordStaffMessage(
    tenantId: string,
    conversationId: string,
    userId: string,
    content: string,
  ): Promise<boolean> {
    return this.mirror.recordStaffMessage(
      tenantId,
      conversationId,
      userId,
      content,
    );
  }

  /**
   * Records a customer message on a HANDED_OVER conversation without running
   * the model. See `AiTimelineMirror`.
   */
  recordInboundWhileHandedOver(
    tenantId: string,
    aiConversationId: string,
    content: string,
    origin?: { waMessageId?: string; messageType?: string },
  ): Promise<{ handedOver: true }> {
    return this.mirror.recordInboundWhileHandedOver(
      tenantId,
      aiConversationId,
      content,
      origin,
    );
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
        return await this.loop.timedToolCall(ctx, call);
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
        await this.loop.runStreamLoop(
          plan,
          run,
          onToken,
          runTool,
          origin?.deadlineAt,
        );
      } else {
        // No streaming support (Noop fallback) — the SAME complete()-based tool
        // loop as sendMessage, emitted as one onToken call.
        await this.loop.runCompleteLoop(plan, run, runTool, origin?.deadlineAt);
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
          await this.accounting.recordEstimatedUsage(plan, run);
        }
      }
      const { assistant, totalTokens, mirroredMessageId } =
        await this.outcome.finishTurn(plan, run);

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
      throw await this.outcome.failTurn(state, err, {
        method: 'streamMessage',
        tenantId,
        aiConversationId,
        channel: transport,
        requestKey,
        turnStart,
      });
    }
  }
}
