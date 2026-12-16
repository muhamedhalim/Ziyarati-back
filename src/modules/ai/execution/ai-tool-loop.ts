import {
  AiToolDispatchService,
  ToolContext,
} from '../tools/ai-tool-dispatch.service';
import { AiToolCall } from '../providers/ai-provider.interface';
import { AiPromptBudgetService } from '../prompt/ai-prompt-budget.service';
import { TurnPlan, TurnRun } from './ai-turn.types';
import {
  MAX_TOOL_ITERATIONS,
  TOOL_BUDGET_SPENT_NOTICE,
  TOOL_LOOP_FALLBACK_TEXT,
  type ToolRunner,
} from './ai-turn-contracts';
import { AiTurnAccounting } from './ai-turn-accounting';
import { AiTurnGuards } from './ai-turn-guards';
import { AiTurnContext } from './ai-turn-context';

/**
 * The provider/tool round trips of a turn, for the complete and the streamed
 * reply: fit each round to the budget, call the provider, run the tool calls,
 * account each round, and wrap up when the loop or the deadline runs out.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiToolLoop {
  constructor(
    private readonly dispatch: AiToolDispatchService,
    private readonly budgets: AiPromptBudgetService,
    private readonly accounting: AiTurnAccounting,
    private readonly guards: AiTurnGuards,
    private readonly context: AiTurnContext,
  ) {}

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
    const { accepted, refused } = this.guards.capToolCalls(calls);
    run.toolCallsTruncated += refused.length;
    for (const call of refused) {
      run.messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.name,
        content: this.guards.fanOutRefusalMessage(),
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
    run.messages = await this.context.refreshBookingContext(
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
  async runCompleteLoop(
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
      await this.accounting.accountRound(plan, run, i, completion);

      // A wrap-up completion never runs tools, whatever the provider sent back.
      const calls = wrapUp ? [] : (completion.toolCalls ?? []);
      if (calls.length === 0) {
        // AI-009 (FR-043, FR-045): checked before persistence and before
        // return, so both the persisted message and the client-visible reply
        // carry the redacted form when this trips.
        const checked = this.guards.applyPromptDisclosureCheck(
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
          this.guards.logScopeBlock(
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
   * The streaming tool loop: stream a round, forward deltas through the
   * disclosure gate, and — when the model asked for tools — execute them and go
   * again. The gate is the one thing here with no `sendMessage` counterpart.
   */
  async runStreamLoop(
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
      const disclosureGate = this.guards.createStreamingDisclosureGate(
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
        await this.accounting.accountRound(plan, run, i, {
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
          this.guards.logScopeBlock(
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

  /** Times a single tool-dispatch call for Advanced AI Monitoring. */
  async timedToolCall(
    toolCtx: ToolContext,
    call: AiToolCall,
  ): Promise<[Record<string, unknown>, number]> {
    const start = Date.now();
    const result = await this.dispatch.execute(toolCtx, call);
    return [result, Date.now() - start];
  }
}
