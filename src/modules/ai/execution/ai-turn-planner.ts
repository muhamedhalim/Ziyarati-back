import { Repository } from 'typeorm';

import { AiConversation } from '../../../entities/AI Agent/AiConversation';
import { AiMessage } from '../../../entities/AI Agent/AiMessage';
import { AiAgent } from '../../../entities/AI Agent/AiAgent';

import { AiRagService } from '../ai-rag.service';
import { AiProviderFactory } from '../providers/ai-provider.factory';
import { SendMessageDto } from '../dto/send-message.dto';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { ToolContext } from '../tools/ai-tool-dispatch.service';
import { AiQuotaReservationService } from './ai-quota-reservation.service';
import { AiPromptBudgetService } from '../prompt/ai-prompt-budget.service';
import { scopeRefusal } from '../guardrails/scope-guard';
import { EmbedTiming, TurnPlan, TurnState } from './ai-turn.types';
import { AiModelRouterService } from '../routing/ai-model-router.service';
import { findModel } from '../routing/ai-model-registry';
import {
  type AiExecutionTransport,
  type AiMemoryContextLoader,
} from './ai-turn-contracts';
import { AiTurnAccounting } from './ai-turn-accounting';
import { AiTurnGuards } from './ai-turn-guards';
import { AiTurnContext } from './ai-turn-context';

/**
 * Builds the `TurnPlan` for a turn: history, retrieval, prompt, tools, model
 * and budgets.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiTurnPlanner {
  constructor(
    private readonly messages: Repository<AiMessage>,
    private readonly rag: AiRagService,
    private readonly providers: AiProviderFactory,
    private readonly ctx: TenantContextService,
    private readonly budgets: AiPromptBudgetService,
    private readonly modelRouter: AiModelRouterService,
    private readonly reservations: AiQuotaReservationService,
    private readonly accounting: AiTurnAccounting,
    private readonly guards: AiTurnGuards,
    private readonly context: AiTurnContext,
  ) {}

  /** Retrieval, model routing, prompt and tool assembly for an admitted turn. */
  async assemblePlan(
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
    const knowledgeTenantId = await this.context.resolveKnowledgeScope(
      aiConv.session,
      tenantId,
    );
    state.meterTenantId = this.accounting.meterTenantFor(
      tenantId,
      knowledgeTenantId,
    );
    state.costOwner = this.accounting.costOwnerForTurn();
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
      platformDefaultModel: await this.context.resolveDefaultModel(),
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
    const clinicDirectives = await this.context.loadClinicDirectives(
      knowledgeTenantId,
      tenantId,
      agent,
    );
    const { corePrompt, clinicInstructions, effectiveSystemPrompt } =
      this.context.composeSystemPrompt(channel, agent, clinicDirectives);
    // F-10: the redirect a code reply is swapped for — set only where the guard applies.
    const scopeRedirect = this.guards.scopeGuardActive(channel)
      ? scopeRefusal(dto.content)
      : undefined;

    // The booking selections this conversation already established, re-proved
    // against the database and pinned into the prompt so a public turn continues
    // the flow instead of rediscovering it — tool results are not persisted as
    // messages, so this block is the ONLY way that state survives a turn.
    const bookingContext = await this.context.buildBookingContext(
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
      history: recent.reverse().map((m) => ({
        role: this.context.mapRole(m.role),
        content: m.content,
      })),
      tools: this.context.availableTools(channel),
      model: modelDefinition,
    });

    const provider = this.providers.resolve(routed.model);
    state.providerForMetric = provider.name;
    state.modelForMetric = routed.model ?? provider.name;
    const temperature = await this.context.resolveTemperature(agent);
    const tools = built.tools;
    const toolCtx: ToolContext = {
      tenantId,
      actorUserId: this.ctx.getUser()?.id,
      permissions: this.ctx.getUser()?.permissions ?? [],
      customerId: this.context.sessionCustomerId(aiConv.session),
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
      truncatedPromptTokens: this.context.totalTruncated(built.telemetry),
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
}
