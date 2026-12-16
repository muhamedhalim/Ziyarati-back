import { AiMessage } from '../../../entities/AI Agent/AiMessage';

import { ToolContext } from '../tools/ai-tool-dispatch.service';
import { AiToolCall } from '../providers/ai-provider.interface';
/**
 * Bounds the ROUNDS of tool calls in a turn so a misbehaving model can't spin
 * indefinitely. A turn that spends them all gets ONE more, tool-less completion
 * (see TOOL_BUDGET_SPENT_NOTICE), so a turn makes at most MAX_TOOL_ITERATIONS + 1
 * provider calls.
 */
export const MAX_TOOL_ITERATIONS = 4;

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
export const TOOL_BUDGET_SPENT_NOTICE =
  'Tool calls are no longer available for this reply. Answer the person now, using only what the tool results above returned. If something is still missing, say exactly what and ask for it. Never say an action succeeded unless a tool result above says so.';

/**
 * F-15. The last resort when even the tool-less completion comes back empty.
 * Deliberately claims nothing — no success, no failure, no time, no promise — and
 * covers both product languages, as the WhatsApp turn-failed fallback does.
 */
export const TOOL_LOOP_FALLBACK_TEXT =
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
export type ToolRunner = (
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
export const DEFAULT_AI_TOKEN_RESERVE = 1500;
