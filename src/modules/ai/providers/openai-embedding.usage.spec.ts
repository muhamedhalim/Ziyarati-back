import { ConfigService } from '@nestjs/config';

import { ErrorCode } from '../../../common/errors';
import { USAGE_METRIC } from '../../subscription-billing/usage-metric';
import { estimateEmbeddingTokens } from './embedding-usage';
import { OpenAiEmbeddingProvider } from './openai-embedding.provider';

/**
 * Embedding tokens in the AI-token allowance - the policy in `embedding-usage.ts`:
 * reserve-and-true-up for indexing, after-the-fact for queries, nothing for cached vectors,
 * never twice for a replayed operation key.
 */
describe('OpenAiEmbeddingProvider - AI-token metering', () => {
  const quote = {
    status: 'PRICED',
    provider: 'openai',
    requestedModel: 'text-embedding-3-small',
    executionMode: 'STANDARD',
    costMicrousd: 1n,
  } as const;
  const AI = USAGE_METRIC.AI_TOKENS;

  function setup(
    opts: {
      actualTokens?: number;
      admit?: boolean;
      providerFails?: boolean;
      ledger?: { inserted: boolean; failed?: boolean };
    } = {},
  ) {
    const cache = new Map<string, string>();
    const queue = {
      kvGet: jest.fn(async (k: string) => cache.get(k) ?? null),
      kvMget: jest.fn(async (keys: string[]) =>
        keys.map((k) => cache.get(k) ?? null),
      ),
      kvSet: jest.fn(async (k: string, v: string) => void cache.set(k, v)),
    };
    const costs = {
      quoteEmbedding: jest.fn(() => quote),
      record: jest.fn().mockResolvedValue(opts.ledger ?? { inserted: true }),
    };
    const usage = {
      incrementIfWithinLimit: jest.fn().mockResolvedValue({
        applied: opts.admit ?? true,
        used: 9_990,
        limit: 10_000,
        fundedBy: 'plan',
      }),
      increment: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      settleCreditRemainder: jest.fn().mockResolvedValue(undefined),
    };
    const provider = new OpenAiEmbeddingProvider(
      new ConfigService({
        OPENAI_API_KEY: 'mock-only',
        OPENAI_PROVIDER_MAX_RETRIES: 0,
      }),
      queue as never,
      costs as never,
      undefined,
      undefined,
      usage as never,
    );
    const create = opts.providerFails
      ? jest.fn().mockRejectedValue(new Error('provider down'))
      : jest.fn().mockResolvedValue({
          data: [{ embedding: [0.1, 0.2] }],
          usage: { total_tokens: opts.actualTokens ?? 40 },
        });
    (provider as never as { client: unknown }).client = {
      embeddings: { create },
    };
    return { provider, usage, costs, create };
  }
  // 100 chars -> a reservation of 50 tokens.
  const TEXT = 'x'.repeat(100);

  it('estimates pessimistically and never below 1', () => {
    expect(estimateEmbeddingTokens(['x'.repeat(100)])).toBe(50);
    expect(estimateEmbeddingTokens([])).toBe(1);
    expect(estimateEmbeddingTokens(['ab', 'cd', 'e'])).toBe(3);
  });

  it('indexing: reserves the estimate first, then releases the surplus when fewer tokens were used', async () => {
    const { provider, usage } = setup({ actualTokens: 40 });
    await provider.embed('t1', [TEXT], { kind: 'CONTENT' });
    expect(usage.incrementIfWithinLimit).toHaveBeenCalledWith('t1', AI, 50);
    expect(usage.release).toHaveBeenCalledWith('t1', AI, 10, 'plan');
    expect(usage.increment).not.toHaveBeenCalled(); // net charge = 50 - 10 = 40
  });

  it('indexing: adds the shortfall when the provider used more than the estimate', async () => {
    const { provider, usage } = setup({ actualTokens: 70 });
    await provider.embed('t1', [TEXT], { kind: 'CONTENT' });
    expect(usage.increment).toHaveBeenCalledWith('t1', AI, 20);
    expect(usage.release).not.toHaveBeenCalled();
  });

  it('indexing is refused when the allowance cannot cover it - the provider is never paid', async () => {
    const { provider, usage, create, costs } = setup({ admit: false });
    await expect(
      provider.embed('t1', [TEXT], { kind: 'CONTENT' }),
    ).rejects.toMatchObject({
      code: ErrorCode.USAGE_LIMIT_EXCEEDED,
    });
    expect(create).not.toHaveBeenCalled();
    expect(costs.record).not.toHaveBeenCalled();
    expect(usage.increment).not.toHaveBeenCalled();
    expect(usage.release).not.toHaveBeenCalled(); // nothing was reserved
  });

  it('a provider failure releases the whole reservation', async () => {
    const { provider, usage } = setup({ providerFails: true });
    await expect(
      provider.embed('t1', [TEXT], { kind: 'CONTENT' }),
    ).rejects.toThrow('provider down');
    expect(usage.release).toHaveBeenCalledTimes(1);
    expect(usage.release).toHaveBeenCalledWith('t1', AI, 50, 'plan');
    expect(usage.increment).not.toHaveBeenCalled();
  });

  it('a query is never refused: it is metered after the fact, with no reservation', async () => {
    const { provider, usage } = setup({ admit: false, actualTokens: 7 });
    const out = await provider.embed('t1', [TEXT], { kind: 'QUERY' });
    expect(out.tokens).toBe(7);
    expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
    expect(usage.increment).toHaveBeenCalledWith('t1', AI, 7);
  });

  it('the patient assistant: a query scoped to a clinic is charged to quotaTenantId, never to that clinic', async () => {
    const { provider, usage, costs } = setup({ actualTokens: 7 });
    await provider.embed('clinic-tenant', [TEXT], {
      kind: 'QUERY',
      quotaTenantId: 'guest-discovery-tenant',
    });
    expect(usage.increment).toHaveBeenCalledWith(
      'guest-discovery-tenant',
      AI,
      7,
    );
    expect(usage.increment).not.toHaveBeenCalledWith(
      'clinic-tenant',
      AI,
      expect.anything(),
    );
    // Cost attribution (visibility, not quota) stays with the clinic whose Knowledge was searched.
    expect(costs.record).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'clinic-tenant' }),
    );
  });

  it('memory embeddings are metered like queries', async () => {
    const { provider, usage } = setup({ actualTokens: 5 });
    await provider.embed('t1', [TEXT], { kind: 'MEMORY' });
    expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
    expect(usage.increment).toHaveBeenCalledWith('t1', AI, 5);
  });

  it('a replayed operation key (already in the cost ledger) is not charged twice', async () => {
    const { provider, usage } = setup({
      actualTokens: 40,
      ledger: { inserted: false },
    });
    await provider.embed('t1', [TEXT], {
      kind: 'CONTENT',
      idempotencyKey: 'kb:t1:a:h',
    });
    // The reservation is handed back in full; nothing is added.
    expect(usage.release).toHaveBeenCalledWith('t1', AI, 50, 'plan');
    expect(usage.increment).not.toHaveBeenCalled();

    const q = setup({ actualTokens: 7, ledger: { inserted: false } });
    await q.provider.embed('t1', [TEXT], {
      kind: 'QUERY',
      idempotencyKey: 'rag:1',
    });
    expect(q.usage.increment).not.toHaveBeenCalled();
  });

  it('a failed cost-ledger WRITE does not make the provider’s bill disappear', async () => {
    const { provider, usage } = setup({
      actualTokens: 40,
      ledger: { inserted: false, failed: true },
    });
    await provider.embed('t1', [TEXT], { kind: 'CONTENT' });
    expect(usage.release).toHaveBeenCalledWith('t1', AI, 10, 'plan'); // net 40 charged
  });

  it('cached vectors cost nothing: no reservation, no charge', async () => {
    const { provider, usage, create } = setup();
    await provider.embed('t1', [TEXT], { kind: 'QUERY' });
    usage.increment.mockClear();
    const again = await provider.embed('t1', [TEXT], { kind: 'CONTENT' });
    expect(again.cacheHits).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
    expect(usage.increment).not.toHaveBeenCalled();
    expect(usage.release).not.toHaveBeenCalled();
  });

  it('a settlement failure never loses the vectors that were already paid for', async () => {
    const { provider, usage } = setup({ actualTokens: 70 });
    usage.increment.mockRejectedValue(new Error('db down'));
    await expect(
      provider.embed('t1', [TEXT], { kind: 'CONTENT' }),
    ).resolves.toMatchObject({
      tokens: 70,
    });
  });

  it('without a usage service (unit construction) behaviour is unchanged', async () => {
    const queue = {
      kvGet: jest.fn(async () => null),
      kvMget: jest.fn(async (keys: string[]) => keys.map(() => null)),
      kvSet: jest.fn(),
    };
    const costs = {
      quoteEmbedding: jest.fn(() => quote),
      record: jest.fn().mockResolvedValue({ inserted: true }),
    };
    const provider = new OpenAiEmbeddingProvider(
      new ConfigService({
        OPENAI_API_KEY: 'mock-only',
        OPENAI_PROVIDER_MAX_RETRIES: 0,
      }),
      queue as never,
      costs as never,
    );
    (provider as never as { client: unknown }).client = {
      embeddings: {
        create: jest.fn().mockResolvedValue({
          data: [{ embedding: [1] }],
          usage: { total_tokens: 2 },
        }),
      },
    };
    await expect(
      provider.embed('t1', [TEXT], { kind: 'CONTENT' }),
    ).resolves.toMatchObject({ tokens: 2 });
  });

  it('the booking assistant\'s query embedding is PLATFORM-paid: ledger owner PLATFORM, meter on the platform tenant', async () => {
    const { provider, usage, costs } = setup({ actualTokens: 12 });
    await provider.embed('clinic-x', ['when do you open?'], {
      kind: 'QUERY',
      quotaTenantId: 'guest-discovery',
      costOwner: 'PLATFORM',
      idempotencyKey: 'turn-1:rag',
    });
    // Scope/cache/attribution stay on the clinic whose knowledge was searched ...
    expect(costs.record).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'clinic-x', costOwner: 'PLATFORM', embeddingTokens: 12 }),
    );
    // ... but the clinic's plan meter is never touched.
    expect(usage.increment).toHaveBeenCalledWith('guest-discovery', AI, 12);
    for (const fn of [usage.increment, usage.incrementIfWithinLimit, usage.release]) {
      expect(fn.mock.calls.every((c: unknown[]) => c[0] !== 'clinic-x')).toBe(true);
    }
  });

  it('a clinic\'s own query embedding is CLINIC-paid and metered once on the clinic', async () => {
    const { provider, usage, costs } = setup({ actualTokens: 9 });
    await provider.embed('clinic-x', ['when do you open?'], {
      kind: 'QUERY',
      channel: 'WHATSAPP',
      idempotencyKey: 'wamid.1:rag',
    });
    expect(costs.record).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'clinic-x', costOwner: undefined, embeddingTokens: 9 }),
    );
    expect(usage.increment).toHaveBeenCalledTimes(1);
    expect(usage.increment).toHaveBeenCalledWith('clinic-x', AI, 9);
  });

  describe('with durable reservations', () => {
    function withReservations(opts: Parameters<typeof setup>[0] = {}) {
      const base = setup(opts);
      const reservations = {
        reserve: jest.fn().mockResolvedValue({
          applied: opts.admit ?? true,
          used: 9_990,
          limit: 10_000,
          fundedBy: 'plan',
          units: opts.admit === false ? 0 : 50,
          reservationId: opts.admit === false ? null : 'res-1',
        }),
        settle: jest.fn().mockResolvedValue('settled'),
      };
      (base.provider as never as { reservations: unknown }).reservations =
        reservations;
      return { ...base, reservations };
    }

    it('indexing reserves through the durable record and settles it to the provider count', async () => {
      const { provider, usage, reservations } = withReservations({
        actualTokens: 40,
      });
      await provider.embed('t1', [TEXT], {
        kind: 'CONTENT',
        idempotencyKey: 'op-1',
      });
      expect(reservations.reserve).toHaveBeenCalledWith({
        tenantId: 't1',
        operationKey: 'op-1',
        kind: 'EMBEDDING',
        amounts: [50],
      });
      expect(reservations.settle).toHaveBeenCalledWith(
        expect.objectContaining({ reservationId: 'res-1', actualTokens: 40 }),
      );
      // The meter is moved only by the reservation, never also in memory.
      expect(usage.incrementIfWithinLimit).not.toHaveBeenCalled();
      expect(usage.increment).not.toHaveBeenCalled();
      expect(usage.release).not.toHaveBeenCalled();
    });

    it('a replayed operation (ledger row already there) settles the reservation to zero', async () => {
      const { provider, reservations } = withReservations({
        actualTokens: 40,
        ledger: { inserted: false },
      });
      await provider.embed('t1', [TEXT], {
        kind: 'CONTENT',
        idempotencyKey: 'op-1',
      });
      expect(reservations.settle).toHaveBeenCalledWith(
        expect.objectContaining({ reservationId: 'res-1', actualTokens: 0 }),
      );
    });

    it('a provider failure settles the reservation to zero', async () => {
      const { provider, reservations } = withReservations({
        providerFails: true,
      });
      await expect(
        provider.embed('t1', [TEXT], {
          kind: 'CONTENT',
          idempotencyKey: 'op-1',
        }),
      ).rejects.toThrow('provider down');
      expect(reservations.settle).toHaveBeenCalledWith(
        expect.objectContaining({ reservationId: 'res-1', actualTokens: 0 }),
      );
    });

    it('a refused indexing call records nothing and never reaches the provider', async () => {
      const { provider, reservations, create } = withReservations({
        admit: false,
      });
      await expect(
        provider.embed('t1', [TEXT], { kind: 'CONTENT' }),
      ).rejects.toMatchObject({ code: ErrorCode.USAGE_LIMIT_EXCEEDED });
      expect(create).not.toHaveBeenCalled();
      expect(reservations.settle).not.toHaveBeenCalled();
    });
  });
});
