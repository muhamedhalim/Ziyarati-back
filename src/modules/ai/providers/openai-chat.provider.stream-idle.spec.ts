import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import {
  AiProviderStreamIdleError,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  OpenAiChatProvider,
} from './openai-chat.provider';
import { OpenAiClientProvider } from './openai-client.provider';

/**
 * A streamed completion whose body goes silent must end the turn.
 *
 * The OpenAI SDK's `timeout` stops at the response headers (`fetchWithTimeout`
 * clears its timer once `fetch` resolves), so before the idle watchdog a stream
 * that opened and then stopped sending hung the turn indefinitely.
 */
describe('OpenAiChatProvider stream idle watchdog', () => {
  const request = {
    tenantId: 't1',
    messages: [{ role: 'user' as const, content: 'hi' }],
  };

  /**
   * A fake SDK stream: yields `parts`, then (if `hang`) waits until the request's
   * abort signal fires and throws the way the SDK does, exactly like a real body
   * read that the abort controller cancels.
   */
  function fakeStream(parts: unknown[], hang: boolean) {
    return jest.fn((_body: unknown, options?: { signal?: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        for (const p of parts) yield p;
        if (!hang) return;
        await new Promise<void>((_resolve, reject) => {
          const signal = options?.signal;
          if (!signal) return; // no signal: hangs forever (the old behaviour)
          signal.addEventListener('abort', () => {
            const e = new Error('Request was aborted.');
            e.name = 'APIUserAbortError';
            reject(e);
          });
        });
      },
    }));
  }

  function provider(config: Record<string, unknown>, create: jest.Mock) {
    const p = new OpenAiChatProvider(
      new ConfigService({ OPENAI_API_KEY: 'k', ...config }),
    );
    (p as unknown as { client: unknown }).client = {
      chat: { completions: { create } },
    };
    return p;
  }

  async function drain(p: OpenAiChatProvider) {
    const out: unknown[] = [];
    for await (const chunk of p.stream(request)) out.push(chunk);
    return out;
  }

  afterEach(() => jest.useRealTimers());

  it('fails a stream that goes silent after its first chunk, with a typed error', async () => {
    jest.useFakeTimers();
    const create = fakeStream(
      [{ model: 'gpt-5.6-terra', choices: [{ delta: { content: 'Hel' } }] }],
      true,
    );
    const p = provider({ OPENAI_STREAM_IDLE_TIMEOUT_MS: 1000 }, create);

    const done = drain(p);
    const settled = done.then(
      () => 'resolved',
      (e: unknown) => e,
    );
    await jest.advanceTimersByTimeAsync(999);
    await jest.advanceTimersByTimeAsync(2);

    const err = await settled;
    expect(err).toBeInstanceOf(AiProviderStreamIdleError);
    expect((err as AiProviderStreamIdleError).idleMs).toBe(1000);
    // The SDK received our abort signal: an abort really closes the body.
    expect(create.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(create.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('never cuts off a stream that keeps sending, however long the whole answer takes', async () => {
    jest.useFakeTimers();
    const parts = Array.from({ length: 5 }, (_, i) => ({
      model: 'gpt-5.6-terra',
      choices: [{ delta: { content: `p${i}` } }],
    }));
    const create = jest.fn(() => ({
      async *[Symbol.asyncIterator]() {
        for (const part of parts) {
          // 800 ms between chunks, 4 s in all: well past the 1 s idle limit in
          // total, never past it between two chunks.
          await new Promise((r) => setTimeout(r, 800));
          yield part;
        }
        yield {
          model: 'gpt-5.6-terra',
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        };
      },
    }));
    const p = provider({ OPENAI_STREAM_IDLE_TIMEOUT_MS: 1000 }, create);

    const done = drain(p);
    await jest.advanceTimersByTimeAsync(5000);
    const chunks = (await done) as Array<{ done: boolean; usage?: unknown }>;

    expect(chunks.at(-1)).toMatchObject({
      done: true,
      usage: { promptTokens: 10, completionTokens: 5 },
    });
  });

  it('leaves no timer behind after a normal stream', async () => {
    jest.useFakeTimers();
    const create = fakeStream(
      [
        { model: 'gpt-5.6-terra', choices: [{ delta: { content: 'ok' } }] },
        {
          model: 'gpt-5.6-terra',
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        },
      ],
      false,
    );
    const p = provider({}, create);
    await drain(p);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('falls back to the default for a missing or nonsensical setting', () => {
    for (const value of [undefined, 'abc', 5]) {
      const p = provider(
        value === undefined ? {} : { OPENAI_STREAM_IDLE_TIMEOUT_MS: value },
        jest.fn(),
      );
      expect((p as unknown as { streamIdleMs: number }).streamIdleMs).toBe(
        DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      );
    }
  });

  it('is built by Nest dependency injection with its ConfigService (decorator stays on the provider)', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        OpenAiChatProvider,
        {
          provide: ConfigService,
          useValue: new ConfigService({ OPENAI_STREAM_IDLE_TIMEOUT_MS: 7000 }),
        },
        {
          provide: OpenAiClientProvider,
          useValue: { forTenant: async () => undefined },
        },
      ],
    }).compile();
    const p = moduleRef.get(OpenAiChatProvider);
    expect((p as unknown as { streamIdleMs: number }).streamIdleMs).toBe(7000);
  });
});
