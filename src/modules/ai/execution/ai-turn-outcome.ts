import { Logger } from '@nestjs/common';

import { AiMessage } from '../../../entities/AI Agent/AiMessage';
import { AppError, ErrorCode } from '../../../common/errors';

import { AiMetricsService } from '../ai-metrics.service';
import { AiQuotaReservationService } from './ai-quota-reservation.service';
import { AiCostLedgerService } from '../cost/ai-cost-ledger.service';
import { TurnPlan, TurnRun, TurnState } from './ai-turn.types';
import { AiUsageMeteringService } from './ai-usage-metering.service';
import { PRICING_STATUS } from '../cost/ai-price-catalog.service';
import { AiRequestExecutionService } from '../idempotency/ai-request-execution.service';
import { type AiExecutionTransport } from './ai-turn-contracts';
import { AiTurnAccounting } from './ai-turn-accounting';
import { AiTimelineMirror } from './ai-timeline-mirror';

/**
 * Ends a turn: persists the reply, settles quota and cost, records metrics
 * and mirrors to the timeline, or records the failure.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiTurnOutcome {
  constructor(
    private readonly metrics: AiMetricsService,
    private readonly costs: AiCostLedgerService,
    private readonly requests: AiRequestExecutionService,
    private readonly logger: Logger,
    private readonly metering: AiUsageMeteringService,
    private readonly reservations: AiQuotaReservationService,
    private readonly accounting: AiTurnAccounting,
    private readonly mirror: AiTimelineMirror,
  ) {}

  /**
   * Persists the assistant row, settles the quota, mirrors the reply into the
   * timeline and records the turn metric. Returns what the transports need to
   * build their own response.
   */
  async finishTurn(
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
      const mirrored = await this.mirror.mirrorToTimeline(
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
      ...this.accounting.metricActor(),
      processing: state.processing,
    });
    return { assistant, totalTokens, mirroredMessageId };
  }

  /**
   * Unwinds a failed turn and returns the error to throw. Best-effort at every
   * step that must not mask the real error; the failure cost row and failure
   * metric are written whether the failure came before or after the provider.
   */
  async failTurn(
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
      ...this.accounting.metricActor(),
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
}
