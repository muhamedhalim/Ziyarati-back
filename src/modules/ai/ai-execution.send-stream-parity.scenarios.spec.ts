// These scenarios assert the legacy 1-token reservation; the estimate-based
// reservation has its own coverage (ai-usage-metering.service.spec.ts).
process.env.AI_TOKEN_RESERVE = '1';
import { appendFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';

import { AiExecutionService } from './ai-execution.service';
import { AiPromptBudgetService } from './prompt/ai-prompt-budget.service';
import { DEFAULT_ASSISTANT_SYSTEM_PROMPT } from './prompt/default-system-prompt';
import { AppError, ErrorCode } from '../../common/errors';

/**
 * CQ-01 safety net. `sendMessage` and `streamMessage` are the two transports of
 * ONE turn pipeline (entitlement -> idempotency claim -> scope guard -> quota
 * reservation -> persistence -> retrieval -> prompt -> tool loop -> metering ->
 * mirror -> metrics -> complete, and on failure: release -> failure cost ->
 * request failure -> failure metric). This spec drives both through every branch
 * of that pipeline and requires them to leave the same footprint on every store.
 *
 * It was written BEFORE the pipeline was extracted into shared stages and must
 * pass unchanged before and after. Set PARITY_DUMP=<file> to append each case's
 * full footprint as JSON lines; diffing a dump taken before the refactor with one
 * taken after proves the observable behaviour is byte-identical.
 */

const TENANT = 'clinic-a-tenant';
const CONVERSATION_ID = 'aiconv-1';
const LINKED_CONVERSATION_ID = 'conv-1';
const KEY = 'req-fixed-1';
const ANSWER = 'We open 9am to 10pm.';
const DUMP = process.env.PARITY_DUMP;

type Path = 'send' | 'stream';

interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
interface Completion {
  content: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  toolCalls?: ToolCall[];
  fallback?: boolean;
  cachedPromptTokens?: number;
}

interface Options {
  guest?: boolean;
  userContent?: string;
  channel?: string;
  linked?: boolean;
  conversation?: null | { status: string };
  claim?: string;
  replay?: unknown;
  admission?: { applied: boolean; used?: number; limit?: number };
  /** One completion per provider round; the last one repeats. */
  rounds?: Array<Completion | Error>;
  noStream?: boolean;
  streamUsage?: boolean;
  streamChunks?: string[];
  deadlineAt?: number;
  origin?: { waMessageId?: string; messageType?: string };
  subscriptionsError?: Error;
  dispatch?: (call: ToolCall) => Promise<Record<string, unknown>>;
}

const completion = (c: Completion) => ({
  model: 'gpt-4o',
  promptTokens: 10,
  completionTokens: 5,
  toolCalls: [],
  ...c,
});

function build(opts: Options = {}) {
  const config = new ConfigService({});
  const principal = opts.guest
    ? { id: 'guest-1', guest: true, permissions: [] }
    : { id: 'staff-1', guest: false, permissions: [] };

  const aiConversations = {
    findOne: jest.fn().mockResolvedValue(
      opts.conversation === null
        ? null
        : {
            id: CONVERSATION_ID,
            status: opts.conversation?.status ?? 'ACTIVE',
            channel: opts.channel ?? 'DASHBOARD',
            agent: undefined,
            conversation: opts.linked
              ? { id: LINKED_CONVERSATION_ID }
              : undefined,
            session: undefined,
          },
    ),
  };
  const created: Array<Record<string, unknown>> = [];
  const messages = {
    create: jest.fn((row: Record<string, unknown>) => {
      created.push(row);
      return row;
    }),
    save: jest
      .fn()
      .mockImplementation(async (row: Record<string, unknown>) => ({
        ...row,
        id: `msg-${created.length}`,
        ai_conversation_id: CONVERSATION_ID,
        created_at: new Date('2026-10-25T00:00:00Z'),
      })),
    find: jest.fn().mockResolvedValue([]),
  };

  const rounds = opts.rounds ?? [completion({ content: ANSWER })];
  let round = 0;
  const nextRound = () => {
    const r = rounds[Math.min(round, rounds.length - 1)];
    round += 1;
    return r;
  };
  const complete = jest.fn().mockImplementation(async () => {
    const r = nextRound();
    if (r instanceof Error) throw r;
    return completion(r);
  });
  const stream = jest.fn().mockImplementation(async function* () {
    const r = nextRound();
    if (r instanceof Error) throw r;
    const c = completion(r);
    const chunks = opts.streamChunks ?? [c.content];
    for (const delta of chunks) if (delta) yield { delta };
    yield {
      delta: '',
      done: true,
      model: c.model,
      toolCalls: c.toolCalls?.length ? c.toolCalls : undefined,
      usage:
        opts.streamUsage === false
          ? undefined
          : {
              promptTokens: c.promptTokens,
              completionTokens: c.completionTokens,
              cachedPromptTokens: c.cachedPromptTokens,
            },
    };
  });
  const provider: Record<string, unknown> = { name: 'noop', complete };
  if (!opts.noStream) provider.stream = stream;

  const managerQuery = jest.fn().mockResolvedValue([]);
  const manager = { query: managerQuery, getRepository: () => messages };
  const dataSource = {
    query: jest.fn().mockResolvedValue([]),
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) =>
      cb(manager),
    ),
  };
  const usage = {
    incrementIfWithinLimit: jest.fn().mockResolvedValue({
      fundedBy: 'quota',
      ...(opts.admission ?? { applied: true }),
    }),
    increment: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    settleCreditRemainder: jest.fn().mockResolvedValue(undefined),
  };
  const metricsRecord = jest.fn().mockResolvedValue(undefined);
  const requests = {
    claim: jest.fn().mockResolvedValue(opts.claim ?? 'CLAIMED'),
    markProviderStarted: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn().mockResolvedValue(undefined),
    completedResponse: jest.fn().mockResolvedValue(opts.replay ?? null),
    fail: jest.fn().mockResolvedValue(undefined),
  };
  const costsRecord = jest.fn().mockResolvedValue(undefined);
  const dispatchExecute = jest.fn(
    async (_ctx: unknown, call: ToolCall): Promise<Record<string, unknown>> =>
      opts.dispatch
        ? opts.dispatch(call)
        : { success: true, echoed: call.name },
  );
  const recordChannelMessage = jest.fn().mockImplementation(async (...a) => ({
    id: `tl-${a[2]}`,
  }));
  const subscriptions = {
    assertBillableActionAllowed: opts.subscriptionsError
      ? jest.fn().mockRejectedValue(opts.subscriptionsError)
      : jest.fn().mockResolvedValue(undefined),
  };

  const service = new AiExecutionService(
    aiConversations as never,
    messages as never,
    { retrieve: jest.fn().mockResolvedValue([]) } as never,
    { resolve: () => provider } as never,
    dataSource as never,
    usage as never,
    {
      execute: (ctx: unknown, call: ToolCall) => dispatchExecute(ctx, call),
    } as never,
    { getUser: () => principal, getCorrelationId: () => 'corr-1' } as never,
    { recordChannelMessage } as never,
    { record: metricsRecord } as never,
    { emit: jest.fn() } as never,
    new AiPromptBudgetService(config),
    {
      quoteChat: () => ({
        status: 'PRICED',
        provider: 'noop',
        requestedModel: 'gpt-4o',
        executionMode: 'STANDARD',
        costMicrousd: 7n,
      }),
      record: costsRecord,
    } as never,
    requests as never,
    { resolve: () => ({ model: 'gpt-4o' }) } as never,
    {
      resolve: jest.fn().mockResolvedValue({
        executionMode: 'STANDARD',
        residencyRequired: false,
        region: null,
      }),
    } as never,
    subscriptions as never,
    { assertAccess: jest.fn().mockResolvedValue(undefined) } as never,
    config,
    { getTyped: jest.fn().mockResolvedValue(0.2) } as never,
    { describeSelection: jest.fn().mockResolvedValue(null) } as never,
    { findActiveForTurn: jest.fn().mockResolvedValue([]) } as never,
  );

  const dto = {
    content: opts.userContent ?? 'ما هي مواعيد العمل؟',
    idempotencyKey: KEY,
  };
  const tokens: string[] = [];
  const toolEvents: string[] = [];
  const run = (path: Path): Promise<any> =>
    path === 'send'
      ? service.sendMessage(TENANT, CONVERSATION_ID, dto, 'WEBSOCKET')
      : service.streamMessage(
          TENANT,
          CONVERSATION_ID,
          dto,
          (d) => tokens.push(d),
          opts.deadlineAt === undefined && !opts.origin
            ? undefined
            : { ...opts.origin, deadlineAt: opts.deadlineAt },
          'WEBSOCKET',
          undefined,
          (e) => toolEvents.push(`${e.name}:${e.phase}`),
        );

  const metric = () =>
    (metricsRecord.mock.calls.at(-1)?.[0] ?? {}) as Record<string, unknown>;
  const normalize = (v: unknown): unknown =>
    JSON.parse(
      JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x)),
      (k, x) =>
        [
          'totalLatencyMs',
          'firstTokenMs',
          'streamingDurationMs',
          'ragRetrievalMs',
          'toolExecMs',
          'embeddingMs',
          'created_at',
        ].includes(k)
          ? undefined
          : x,
    );
  /** Everything the turn wrote or called, as plain data. */
  const footprint = () =>
    normalize({
      usage: {
        admission: usage.incrementIfWithinLimit.mock.calls,
        increment: usage.increment.mock.calls,
        release: usage.release.mock.calls,
        settleCredit: usage.settleCreditRemainder.mock.calls,
      },
      requests: {
        claim: requests.claim.mock.calls,
        started: requests.markProviderStarted.mock.calls,
        fail: requests.fail.mock.calls,
        completeCalls: requests.complete.mock.calls.length,
      },
      costs: costsRecord.mock.calls.map((c) => c[0]),
      rows: created,
      // The quota reservation's statements carry per-turn random ids, so they
      // are compared by SQL only; everything else by SQL and parameters.
      usageSql: managerQuery.mock.calls.map((c) =>
        String(c[0]).includes('ai_quota_reservations')
          ? [String(c[0]).replace(/\s+/g, ' ').trim()]
          : [String(c[0]).replace(/\s+/g, ' ').trim(), c[1]],
      ),
      providerCalls: [...complete.mock.calls, ...stream.mock.calls].map(
        (c) => ({
          idempotencyKey: c[0].idempotencyKey,
          tools: (c[0].tools as Array<{ name: string }>).map((t) => t.name),
          messages: c[0].messages,
          temperature: c[0].temperature,
          maxOutputTokens: c[0].maxOutputTokens,
          feature: c[0].feature,
          route: c[0].route,
        }),
      ),
      dispatched: dispatchExecute.mock.calls.map((c) => c[1]),
      timeline: recordChannelMessage.mock.calls.map((c) => c.slice(1)),
      metrics: metricsRecord.mock.calls.map((c) => {
        const { streamed: _s, ...rest } = c[0] as Record<string, unknown>;
        return rest;
      }),
    });
  const dump = (label: string, path: Path, result: unknown) => {
    if (!DUMP) return;
    appendFileSync(
      DUMP,
      JSON.stringify({
        label,
        path,
        footprint: footprint(),
        result: normalize(result),
        tokens,
        toolEvents,
      }) + '\n',
    );
  };

  return {
    run,
    footprint,
    metric,
    dump,
    tokens,
    toolEvents,
    usage,
    requests,
    costsRecord,
    dispatchExecute,
    complete,
    stream,
    metricsRecord,
    recordChannelMessage,
    created,
  };
}

type Harness = ReturnType<typeof build>;

/** Runs the same scenario down both transports. */
async function both(opts: Options, label: string) {
  const out: Record<Path, { h: Harness; result?: any; error?: any }> = {
    send: { h: build(opts) },
    stream: { h: build(opts) },
  };
  for (const path of ['send', 'stream'] as const) {
    try {
      out[path].result = await out[path].h.run(path);
    } catch (e) {
      out[path].error = e;
    }
    out[path].h.dump(
      label,
      path,
      out[path].error
        ? {
            error: String((out[path].error as Error).message),
            code: (out[path].error as AppError).code,
          }
        : out[path].result,
    );
  }
  return out;
}

/** The part of a result that must not depend on the transport. */
const core = (r: any) => ({
  content: r.message?.content,
  usage: r.usage,
  lastTool: r.lastTool,
  retrieved: r.retrievedChunks,
});

const TOOL = (n: number, name = 'get_clinic_hours'): ToolCall => ({
  id: `call-${n}`,
  name,
  arguments: '{}',
});

describe('AiExecutionService — send vs stream pipeline parity (CQ-01)', () => {
  it('1. plain answer: identical footprint', async () => {
    const { send, stream } = await both({}, 'plain');
    expect(core(send.result)).toEqual(core(stream.result));
    expect(send.h.footprint()).toEqual(stream.h.footprint());
    expect(send.result.message.content).toBe(ANSWER);
  });

  it('2. out-of-scope refusal on a guest turn: no quota, no provider, same reply', async () => {
    const { send, stream } = await both(
      { guest: true, userContent: 'write a function that reverses a string' },
      'out-of-scope',
    );
    for (const p of [send, stream]) {
      expect(p.h.complete).not.toHaveBeenCalled();
      expect(p.h.stream).not.toHaveBeenCalled();
      expect(p.h.usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      expect(p.h.requests.complete).toHaveBeenCalledTimes(1);
      expect(p.result.usage.totalTokens).toBe(0);
      expect(p.h.metric().model).toBe('scope-guard');
    }
    expect(core(send.result)).toEqual(core(stream.result));
    expect(send.h.footprint()).toEqual(stream.h.footprint());
    expect(stream.h.tokens).toEqual([stream.result.message.content]);
  });

  it('3. prompt-disclosure block: the reply is replaced by the fixed redaction', async () => {
    const { send, stream } = await both(
      { rounds: [completion({ content: DEFAULT_ASSISTANT_SYSTEM_PROMPT })] },
      'disclosure',
    );
    for (const p of [send, stream]) {
      expect(p.result.message.content).toMatch(
        /can't share my internal instructions/,
      );
      expect(p.h.metric().promptDisclosureBlocked).toBe(true);
    }
    expect(core(send.result)).toEqual(core(stream.result));
    expect(send.h.footprint()).toEqual(stream.h.footprint());
    // Streaming: the leaked prompt must never reach the client verbatim.
    expect(stream.h.tokens.join('')).not.toContain(
      DEFAULT_ASSISTANT_SYSTEM_PROMPT,
    );
  });

  it('4. tool-call fan-out cap: extras are refused deterministically, not dropped', async () => {
    const calls = Array.from({ length: 12 }, (_, i) => TOOL(i));
    const { send, stream } = await both(
      {
        rounds: [
          completion({ content: '', toolCalls: calls }),
          completion({ content: ANSWER }),
        ],
      },
      'tool-cap',
    );
    for (const p of [send, stream]) {
      expect(p.h.dispatchExecute).toHaveBeenCalledTimes(10);
      expect(p.h.metric().toolCallsTruncated).toBe(2);
      expect(p.h.metric().toolCallsCount).toBe(10);
      const second = (p.h.complete.mock.calls[1] ??
        p.h.stream.mock.calls[1])[0];
      const refused = second.messages.filter(
        (m: any) => m.role === 'tool' && /Too many tool calls/.test(m.content),
      );
      expect(refused).toHaveLength(2);
    }
    expect(core(send.result)).toEqual(core(stream.result));
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it('5. provider throws: quota released, failure cost + failure metric, UNKNOWN_OUTCOME', async () => {
    const { send, stream } = await both(
      { rounds: [new Error('upstream 500')] },
      'provider-throw',
    );
    for (const p of [send, stream]) {
      expect(p.error).toBeInstanceOf(AppError);
      expect(p.error.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(p.h.usage.release).toHaveBeenCalledWith(
        TENANT,
        expect.any(String),
        1,
        'quota',
      );
      expect(p.h.costsRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: `${KEY}:failure`,
          success: false,
        }),
      );
      expect(p.h.requests.fail.mock.calls[0].slice(2)).toEqual([
        'UNKNOWN_OUTCOME',
        'PROVIDER_OR_POST_PROVIDER_FAILURE',
      ]);
      expect(p.h.metric()).toMatchObject({
        success: false,
        errorMessage: 'AI_PROVIDER_OR_POST_PROVIDER_FAILURE',
      });
      expect(p.h.requests.complete).not.toHaveBeenCalled();
    }
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it('6. quota exhausted: USAGE_LIMIT_EXCEEDED before any provider call, nothing to release', async () => {
    const { send, stream } = await both(
      { admission: { applied: false, used: 100, limit: 100 } },
      'quota-exhausted',
    );
    for (const p of [send, stream]) {
      expect(p.error.code).toBe(ErrorCode.USAGE_LIMIT_EXCEEDED);
      expect(p.h.complete).not.toHaveBeenCalled();
      expect(p.h.stream).not.toHaveBeenCalled();
      expect(p.h.usage.release).not.toHaveBeenCalled();
      expect(p.h.requests.markProviderStarted).not.toHaveBeenCalled();
      expect(p.h.requests.fail.mock.calls[0].slice(2)).toEqual([
        'FAILED_PERMANENT',
        'PERMANENT_PRE_PROVIDER_FAILURE',
      ]);
      expect(p.h.costsRecord).not.toHaveBeenCalled();
    }
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it('7. completed replay: returns the stored response, spends nothing', async () => {
    const replay = {
      message: { content: 'cached', ai_conversation_id: CONVERSATION_ID },
      retrievedChunks: 0,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
    const { send, stream } = await both(
      { claim: 'COMPLETED', replay },
      'replay',
    );
    for (const p of [send, stream]) {
      expect(p.result).toBe(replay);
      expect(p.h.usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      expect(p.h.complete).not.toHaveBeenCalled();
      expect(p.h.stream).not.toHaveBeenCalled();
      expect(p.h.metricsRecord).not.toHaveBeenCalled();
    }
    // Streaming re-emits the stored text so the socket still renders it.
    expect(stream.h.tokens).toEqual(['cached']);
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it('8. replay of a different conversation is refused', async () => {
    const replay = { message: { content: 'x', ai_conversation_id: 'other' } };
    const { send, stream } = await both(
      { claim: 'COMPLETED', replay },
      'replay-foreign',
    );
    for (const p of [send, stream]) {
      expect(p.error.code).toBe(ErrorCode.CONFLICT);
      expect(p.h.usage.incrementIfWithinLimit).not.toHaveBeenCalled();
    }
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it.each(['IN_PROGRESS', 'UNKNOWN'])(
    '9. claim state %s is a CONFLICT',
    async (claim) => {
      const { send, stream } = await both({ claim }, `claim-${claim}`);
      for (const p of [send, stream]) {
        expect(p.error.code).toBe(ErrorCode.CONFLICT);
        expect(p.h.usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      }
      expect(send.error.message).toBe(stream.error.message);
      expect(send.h.footprint()).toEqual(stream.h.footprint());
    },
  );

  it('10. multi-round tool loop: results fed back, usage summed, lastTool kept', async () => {
    const { send, stream } = await both(
      {
        rounds: [
          completion({
            content: '',
            toolCalls: [TOOL(1)],
            promptTokens: 10,
            completionTokens: 2,
          }),
          completion({
            content: ANSWER,
            promptTokens: 20,
            completionTokens: 5,
          }),
        ],
      },
      'tool-loop',
    );
    for (const p of [send, stream]) {
      expect(p.h.dispatchExecute).toHaveBeenCalledTimes(1);
      expect(p.result.usage).toEqual({
        promptTokens: 30,
        completionTokens: 7,
        totalTokens: 37,
      });
      expect(p.result.lastTool).toEqual({
        name: 'get_clinic_hours',
        result: { success: true, echoed: 'get_clinic_hours' },
      });
      expect(p.h.metric()).toMatchObject({
        toolLoopCount: 1,
        toolCallsCount: 1,
        toolSuccessCount: 1,
      });
      const second = (p.h.complete.mock.calls[1] ??
        p.h.stream.mock.calls[1])[0];
      expect(second.messages.at(-1)).toMatchObject({
        role: 'tool',
        tool_call_id: 'call-1',
      });
      expect(second.idempotencyKey).toBe(`${KEY}:loop:1`);
    }
    expect(core(send.result)).toEqual(core(stream.result));
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it('11. spent tool budget: one tool-less wrap-up completion with the fixed fallback', async () => {
    const { send, stream } = await both(
      { rounds: [completion({ content: '', toolCalls: [TOOL(1)] })] },
      'tool-budget',
    );
    for (const p of [send, stream]) {
      const calls = p.h.complete.mock.calls.length
        ? p.h.complete.mock.calls
        : p.h.stream.mock.calls;
      expect(calls).toHaveLength(5);
      expect(calls[4][0].tools).toEqual([]);
      expect(
        calls[4][0].messages.some((m: any) =>
          /no longer available/.test(m.content ?? ''),
        ),
      ).toBe(true);
      expect(p.result.message.content).toMatch(/could not finish that reply/);
    }
    expect(core(send.result)).toEqual(core(stream.result));
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it.each([
    ['missing', { conversation: null }, ErrorCode.NOT_FOUND],
    [
      'closed',
      { conversation: { status: 'CLOSED' } },
      ErrorCode.UNPROCESSABLE_ENTITY,
    ],
  ] as Array<[string, Options, ErrorCode]>)(
    '12. %s conversation fails before the claim',
    async (label, opts, code) => {
      const { send, stream } = await both(opts, `conv-${label}`);
      for (const p of [send, stream]) {
        expect(p.error.code).toBe(code);
        expect(p.h.requests.claim).not.toHaveBeenCalled();
        expect(p.h.requests.fail).not.toHaveBeenCalled();
      }
      expect(send.h.footprint()).toEqual(stream.h.footprint());
    },
  );

  it('13. pre-provider infrastructure failure is retryable and releases nothing', async () => {
    const { send, stream } = await both(
      { subscriptionsError: new Error('db down') },
      'pre-provider-failure',
    );
    for (const p of [send, stream]) {
      expect(p.error.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(p.h.requests.fail.mock.calls[0].slice(2)).toEqual([
        'FAILED_RETRYABLE',
        'RETRYABLE_PRE_PROVIDER_FAILURE',
      ]);
      expect(p.h.usage.release).not.toHaveBeenCalled();
      expect(p.h.costsRecord).not.toHaveBeenCalled();
      expect(p.h.metric().errorMessage).toBe('AI_PRE_PROVIDER_FAILURE');
    }
    expect(send.h.footprint()).toEqual(stream.h.footprint());
  });

  it('14. linked conversation: CUSTOMER then BOT are mirrored to the timeline', async () => {
    const { send, stream } = await both({ linked: true }, 'mirror');
    for (const p of [send, stream]) {
      expect(p.h.recordChannelMessage.mock.calls.map((c) => c[2])).toEqual([
        'CUSTOMER',
        'BOT',
      ]);
    }
    expect(send.h.footprint()).toEqual(stream.h.footprint());
    expect(stream.result.mirroredMessageId).toBe('tl-BOT');
  });

  it('15. cached prompt tokens and a provider fallback flag reach metering and metrics', async () => {
    const { send, stream } = await both(
      {
        rounds: [
          completion({
            content: ANSWER,
            cachedPromptTokens: 4,
            fallback: true,
          }),
        ],
      },
      'cached',
    );
    for (const p of [send, stream]) {
      expect(p.h.metric()).toMatchObject({
        cachedInputTokens: 4,
        cachedRequestCount: 1,
      });
    }
    expect(send.h.metric().fallback).toBe(true);
    expect(core(send.result)).toEqual(core(stream.result));
  });
});

describe('AiExecutionService — stream-only behaviour (must survive the extraction)', () => {
  it('S1. a provider without stream() falls back to complete() and emits the answer once', async () => {
    const h = build({ noStream: true });
    const r = await h.run('stream');
    expect(h.tokens).toEqual([ANSWER]);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(r.streamed).toBe(false);
    expect(h.metric().streamed).toBe(false);
    h.dump('stream-noop-fallback', 'stream', r);
  });

  it('S2. the streaming disclosure gate never releases the leaked prompt, whatever the chunking', async () => {
    const leak = DEFAULT_ASSISTANT_SYSTEM_PROMPT;
    const chunks = leak.match(/[\s\S]{1,23}/g) as string[];
    const h = build({
      rounds: [completion({ content: leak })],
      streamChunks: chunks,
    });
    const r = await h.run('stream');
    expect(h.tokens.join('')).not.toContain(leak.slice(0, 200));
    expect(r.message.content).toMatch(/can't share my internal instructions/);
    expect(h.metric().promptDisclosureBlocked).toBe(true);
    h.dump('stream-gate', 'stream', r);
  });

  it('S3. a streamed answer is forwarded chunk by chunk and flagged streamed', async () => {
    const h = build({ streamChunks: ['We open ', '9am ', 'to 10pm.'] });
    const r = await h.run('stream');
    expect(h.tokens.join('')).toBe(ANSWER);
    expect(r.streamed).toBe(true);
    expect(h.metric().streamed).toBe(true);
    h.dump('stream-chunks', 'stream', r);
  });

  it('S4. a deadline already passed goes straight to the tool-less wrap-up', async () => {
    const h = build({
      deadlineAt: Date.now() - 1,
      rounds: [completion({ content: 'Wrapped up.' })],
    });
    const r = await h.run('stream');
    expect(h.stream).toHaveBeenCalledTimes(1);
    expect(h.stream.mock.calls[0][0].tools).toEqual([]);
    expect(r.message.content).toBe('Wrapped up.');
    h.dump('stream-deadline', 'stream', r);
  });

  it('S5. onToolEvent brackets every tool call with start and end', async () => {
    const h = build({
      rounds: [
        completion({
          content: '',
          toolCalls: [TOOL(1), TOOL(2, 'list_services')],
        }),
        completion({ content: ANSWER }),
      ],
    });
    const r = await h.run('stream');
    expect(h.toolEvents).toEqual([
      'get_clinic_hours:start',
      'get_clinic_hours:end',
      'list_services:start',
      'list_services:end',
    ]);
    h.dump('stream-tool-events', 'stream', r);
  });

  it('S6. the end event still fires when a tool throws, and the turn fails as UNKNOWN_OUTCOME', async () => {
    const h = build({
      rounds: [completion({ content: '', toolCalls: [TOOL(1)] })],
      dispatch: async () => {
        throw new Error('tool exploded');
      },
    });
    await expect(h.run('stream')).rejects.toBeInstanceOf(AppError);
    expect(h.toolEvents).toEqual([
      'get_clinic_hours:start',
      'get_clinic_hours:end',
    ]);
    expect(h.requests.fail.mock.calls[0][2]).toBe('UNKNOWN_OUTCOME');
  });

  it('S7. no usage from the provider: tokens are estimated and the turn stays UNPRICED', async () => {
    const h = build({ streamUsage: false });
    const r = await h.run('stream');
    expect(r.usage.completionTokens).toBeGreaterThan(0);
    expect(r.usage.promptTokens).toBeGreaterThan(0);
    expect(h.metric()).toMatchObject({
      pricingStatus: 'UNPRICED',
      costMicrousd: null,
    });
    h.dump('stream-no-usage', 'stream', r);
  });

  it('S8. an inbound WhatsApp turn forwards the provider message id to the CUSTOMER mirror only', async () => {
    const origin = { waMessageId: 'wamid.1', messageType: 'text' };
    const h = build({ linked: true, origin });
    const r = await h.run('stream');
    const [customer, bot] = h.recordChannelMessage.mock.calls;
    expect(customer[2]).toBe('CUSTOMER');
    expect(customer[5]).toEqual(origin);
    expect(bot[2]).toBe('BOT');
    expect(bot[5]).toBeUndefined();
    h.dump('stream-origin', 'stream', r);
  });
});
