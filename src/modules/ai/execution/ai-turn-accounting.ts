import { AiCompletionResult } from '../providers/ai-provider.interface';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { AiFeature } from './ai-execution.constants';
import { ProcessingDescriptor } from './ai-processing-policy.service';
import { AiCostLedgerService } from '../cost/ai-cost-ledger.service';
import { TurnAccounting, TurnPlan, TurnRun } from './ai-turn.types';
import { AI_COST_OWNER, AiCostOwner } from '../cost/ai-usage-ledger';
import { PRICING_STATUS } from '../cost/ai-price-catalog.service';

/**
 * Who a turn is billed to (meter tenant, cost owner), the estimated and settled
 * cost rows, and the per-round accounting of a provider completion.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiTurnAccounting {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly costs: AiCostLedgerService,
  ) {}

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
  meterTenantFor(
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
  costOwnerForTurn(): AiCostOwner {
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
  async recordEstimatedUsage(plan: TurnPlan, run: TurnRun): Promise<void> {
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
   * AI-016/AI-017 (M2, FR-030, FR-033, FR-034): same id as the ai_tool_calls rows
   * for this turn; acting STAFF principal only — explicit null for guests (never
   * their own principal id), a value, not an omission. `getUser()` returns the
   * guest's own synthesized principal during a guest turn (it is set via the same
   * `setPrincipal` staff turns use), so `.guest` must be checked — matching the
   * realtime gateway's identical guard.
   */
  metricActor(): {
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

  /** Cache/attempt accounting and the cost-ledger row for one provider round. */
  async accountRound(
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
}
