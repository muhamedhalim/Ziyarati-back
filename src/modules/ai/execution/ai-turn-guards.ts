import { AI_CHANNEL } from '../../ai-orchestrator/ai-channel.constants';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppError, ErrorCode } from '../../../common/errors';

import { AccessControlService } from '../../subscription-billing/access-control.service';
import { FeatureKey } from '../../entitlements/feature-registry';
import { TenantContextService } from '../../../core/tenant-context/tenant-context.service';
import { MetricsService } from '../../../metrics/metrics.service';
import {
  AiToolCall,
  AiToolDefinition,
} from '../providers/ai-provider.interface';
import {
  buildDisclosureIndex,
  checkDisclosure,
  type DisclosureIndex,
} from '../guardrails/prompt-disclosure';
import { looksLikeCode, type ScopeCategory } from '../guardrails/scope-guard';
import {
  mentionsFileNumber,
  withoutFileNumberRequest,
} from '../guardrails/file-number-guard';
import { type AiExecutionTransport } from './ai-turn-contracts';

/**
 * The checks a turn must pass: AI entitlement, replay ownership, the scope
 * guard switch, the system-prompt disclosure check (whole reply and streamed),
 * and the per-round tool-call fan-out cap.
 *
 * Part of `AiExecutionService`, moved out verbatim (audit P-01): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AiTurnGuards {
  constructor(
    private readonly ctx: TenantContextService,
    private readonly access: AccessControlService,
    private readonly config: ConfigService,
    private readonly logger: Logger,
    private readonly maxToolCallsPerIteration: number,
    private readonly platformMetrics?: MetricsService,
  ) {}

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
  async assertAiEntitled(tenantId: string): Promise<void> {
    await this.access.assertAccess(tenantId, FeatureKey.AI_ASSISTANT, {
      surface: 'service',
      detail: 'AiExecutionService.turn',
    });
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
  applyPromptDisclosureCheck(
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
    // Patient-facing replies only, like the code check above.
    return {
      content: scopeRedirect ? withoutFileNumberRequest(content) : content,
      blocked: false,
    };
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
  createStreamingDisclosureGate(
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
    // A file number was mentioned: the rest waits for the whole reply, which
    // `finalize` corrects or releases as it is.
    let held = false;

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
        held ||= !!scopeRedirect && mentionsFileNumber(buffer);
      }
      if (held) return;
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
      const corrected = scopeRedirect
        ? withoutFileNumberRequest(fullContent)
        : fullContent;
      if (corrected !== fullContent) {
        // Nothing more is streamed: the corrected reply replaces what was shown.
        return { content: corrected, blocked: false };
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
  capToolCalls(calls: AiToolCall[]): {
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
  fanOutRefusalMessage(): string {
    return JSON.stringify({
      success: false,
      error: `Too many tool calls requested in one turn; only the first ${this.maxToolCallsPerIteration} were executed.`,
    });
  }

  /**
   * F-10: does the scope guard apply to this turn? The two surfaces a stranger
   * reaches — the public widget (a guest principal) and a clinic's WhatsApp number
   * (the bridge-only transport, see F-13) — and never the signed-in staff
   * assistant. `AI_SCOPE_GUARD_ENABLED=false` is the operator's kill switch.
   */
  scopeGuardActive(channel: AiExecutionTransport): boolean {
    if (String(this.config.get('AI_SCOPE_GUARD_ENABLED', 'true')) === 'false') {
      return false;
    }
    return !!this.ctx.getUser()?.guest || channel === AI_CHANNEL.WHATSAPP;
  }

  /** What tripped, never what was said: the message itself stays out of the log. */
  logScopeBlock(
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
  assertReplayBelongsTo(
    replay: { message?: { ai_conversation_id?: string } | null },
    aiConversationId: string,
  ): void {
    if (replay.message?.ai_conversation_id === aiConversationId) return;
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'This idempotency key was already used for a different request.',
    });
  }
}
