import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import { createHash, randomUUID } from 'node:crypto';

import {
  AiEmbeddingProvider,
  AiEmbeddingResult,
  AiEmbeddingContext,
} from './ai-provider.interface';
import { OpenAiRequestPolicy } from './openai-request-policy';
import { OpenAiClientProvider } from './openai-client.provider';
import { QueueService } from '../../../queue/queue.service';
import { cacheKeyPrefix } from '../../../queue/queue.constants';
import { MetricsService } from '../../../metrics/metrics.service';
import { AiCostLedgerService } from '../cost/ai-cost-ledger.service';
import { scrubForEmbedding } from '../minimization/ai-minimizer';
import { AppError, ErrorCode } from '../../../common/errors';
import { UsageService } from '../../subscription-billing/usage.service';
import { USAGE_METRIC } from '../../subscription-billing/usage-metric';
import {
  AI_QUOTA_RESERVATION_KIND,
  AiQuotaReservationService,
} from '../execution/ai-quota-reservation.service';
import { estimateEmbeddingTokens } from './embedding-usage';

/**
 * Binary Float32 encoding for a cached embedding vector (M5 —
 * docs/CACHING_QUEUES_AUDIT.md): ~6KB base64 instead of ~30KB of JSON text
 * per 1536-dim vector, and no `JSON.parse`/`JSON.stringify` cost. Base64
 * (not a raw Buffer) because `QueueService.kvGet/kvSet/kvMget` are the
 * shared STRING-based KV path used by other call sites too (the reaper
 * heartbeat, etc.) — encoding to a string here avoids adding a
 * buffer-mode variant of those methods for this one caller.
 */
function encodeVector(vector: number[]): string {
  return Buffer.from(Float32Array.from(vector).buffer).toString('base64');
}

function decodeVector(raw: string): number[] {
  const buf = Buffer.from(raw, 'base64');
  const floats = new Float32Array(
    buf.buffer,
    buf.byteOffset,
    buf.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
  return Array.from(floats);
}

/**
 * OpenAI embeddings provider (`text-embedding-3-small` by default, 1536 dims).
 *
 * Used only by the RAG + ingestion layers. `isConfigured()` lets callers degrade
 * gracefully (keyword fallback / skip-embedding) when no API key is present, so
 * the app boots without OpenAI.
 *
 * NOTE: a query/chunk embedding cache (Redis, keyed by sha256(model|text)) is the
 * recommended next optimization; the `embed` seam is where it plugs in.
 */
@Injectable()
export class OpenAiEmbeddingProvider implements AiEmbeddingProvider {
  private readonly logger = new Logger('OpenAiEmbeddingProvider');
  private readonly client?: OpenAI;
  private readonly model: string;
  private readonly version: string;
  private readonly cacheEnabled: boolean;
  private readonly queryTtl: number;
  private readonly contentTtl: number;
  private readonly policy: OpenAiRequestPolicy;
  readonly dimension: number;

  constructor(
    private readonly config: ConfigService,
    private readonly queue: QueueService,
    private readonly costs: AiCostLedgerService,
    // Optional (unit tests set `.client` directly); Nest injects it. Resolves a
    // per-tenant regional client when Data Residency is enforced.
    private readonly clients?: OpenAiClientProvider,
    // Optional (unit tests construct this provider without it); `MetricsModule`
    // is global, so Nest's real DI container always supplies a real instance.
    private readonly metrics?: MetricsService,
    /**
     * Embedding tokens are AI tokens: they are metered against the clinic's monthly `max_ai_tokens`
     * allowance, in the same counter as chat (see `embedding-usage.ts` for the policy). Optional so
     * unit tests can construct the provider without billing.
     */
    @Optional() private readonly usage?: UsageService,
    /**
     * Durable record of an indexing call's up-front reservation, so a process that
     * dies mid-call leaves nothing on the clinic's meter: the recovery sweep settles
     * it to the ledger. Optional: without it the reservation is settled in memory,
     * as before.
     */
    @Optional() private readonly reservations?: AiQuotaReservationService,
  ) {
    const apiKey = config.get<string>('OPENAI_API_KEY');
    this.model = config.get<string>(
      'OPENAI_EMBEDDING_MODEL',
      'text-embedding-3-small',
    );
    this.dimension = Number(config.get<number>('OPENAI_EMBEDDING_DIM', 1536));
    // Bumped v1 -> v2 (M5 — docs/CACHING_QUEUES_AUDIT.md): the cached VALUE
    // encoding changed from a JSON float array to a compact Float32 binary
    // buffer (base64), so a v1 key must never be read back as v2's format.
    // Read from AI_EMBEDDING_CACHE_VERSION (default v2, validated in
    // env.validation). It used to share AI_EMBEDDING_VERSION with the knowledge
    // content hash, whose validated default v1 silently won over this v2
    // fallback — so the bump never took effect (CQ-06).
    this.version = config.get<string>('AI_EMBEDDING_CACHE_VERSION', 'v2');
    this.cacheEnabled =
      String(config.get('AI_EMBEDDING_CACHE_ENABLED', 'true')) === 'true';
    this.queryTtl = Number(
      config.get('AI_EMBEDDING_QUERY_CACHE_TTL_SECONDS', 86_400),
    );
    this.contentTtl = Number(
      config.get('AI_EMBEDDING_CONTENT_CACHE_TTL_SECONDS', 2_592_000),
    );
    this.policy = new OpenAiRequestPolicy(
      Number(config.get('OPENAI_PROVIDER_MAX_RETRIES', 2)),
      Number(config.get('OPENAI_RETRY_BASE_MS', 500)),
      this.logger,
    );
    if (apiKey) {
      this.client = new OpenAI({
        apiKey,
        timeout: Number(config.get('OPENAI_REQUEST_TIMEOUT_MS', 30_000)),
        maxRetries: 0,
      });
    }
  }

  isConfigured(): boolean {
    return !!this.client;
  }

  async embed(
    tenantId: string,
    texts: string[],
    context: AiEmbeddingContext = {},
  ): Promise<AiEmbeddingResult> {
    if (texts.length === 0) {
      return { vectors: [], model: this.model, tokens: 0 };
    }
    // Regional client when Data Residency is enforced, else the global client.
    // A fail-closed residency throw propagates (never falls back to global).
    const client =
      (this.clients ? await this.clients.forTenant(tenantId) : undefined) ??
      this.client;
    if (!client) {
      throw new Error('OPENAI_API_KEY is not configured');
    }
    const operationKey =
      context.idempotencyKey ??
      `embedding:${createHash('sha256')
        .update(texts.join('\u0000'))
        .digest('hex')}:${randomUUID()}`;
    const vectors: Array<number[] | undefined> = new Array(texts.length);
    let cacheHits = 0;

    // Pass 1 — build every key (no Redis call yet), deduping identical texts
    // within this one batch exactly as before.
    const byHash = new Map<
      string,
      { text: string; indexes: number[]; key: string }
    >();
    for (let i = 0; i < texts.length; i += 1) {
      const { hash, key } = this.cacheKeyFor(tenantId, texts[i]);
      const existing = byHash.get(hash);
      if (existing) existing.indexes.push(i);
      else byHash.set(hash, { text: texts[i], indexes: [i], key });
    }

    // Pass 2 — ONE MGET for every unique key (M5), instead of one GET per
    // text: embedding 100 chunks used to mean 100 sequential Redis round
    // trips before the provider call even started.
    const uniqueEntries = [...byHash.values()];
    const cachedValues = await this.cacheMget(uniqueEntries.map((e) => e.key));

    const misses = new Map<
      string,
      { text: string; indexes: number[]; key: string }
    >();
    uniqueEntries.forEach((entry, i) => {
      const cached = cachedValues[i];
      if (cached) {
        for (const index of entry.indexes) vectors[index] = cached;
        cacheHits += entry.indexes.length;
        this.metrics?.recordCacheOperation('embedding', 'hit');
      } else {
        misses.set(entry.key, entry);
        this.metrics?.recordCacheOperation('embedding', 'miss');
      }
    });

    let tokens = 0;
    let providerAttempts = 0;
    const uniqueMisses = [...misses.values()];

    // Embedding usage policy (see embedding-usage.ts). A clinic-initiated INDEXING call (kind CONTENT)
    // reserves an estimate of its tokens atomically BEFORE the provider is paid, and is refused with
    // USAGE_LIMIT_EXCEEDED when the allowance cannot cover it; the reservation is trued up to the
    // provider's real count afterwards. A QUERY / MEMORY embedding belongs to a turn that was already
    // admitted, so it is never refused - it is metered after the fact.
    let reserved = 0;
    let fundedBy: 'plan' | 'credit' | 'none' = 'plan';
    let reservationId: string | null = null;
    if (uniqueMisses.length && this.usage && context.kind === 'CONTENT') {
      reserved = estimateEmbeddingTokens(uniqueMisses.map((m) => m.text));
      const admission = this.reservations
        ? await this.reservations.reserve({
            tenantId,
            operationKey,
            kind: AI_QUOTA_RESERVATION_KIND.EMBEDDING,
            amounts: [reserved],
          })
        : await this.usage.incrementIfWithinLimit(
            tenantId,
            USAGE_METRIC.AI_TOKENS,
            reserved,
          );
      reservationId =
        'reservationId' in admission
          ? (admission.reservationId as string | null)
          : null;
      if (!admission.applied) {
        throw new AppError(ErrorCode.USAGE_LIMIT_EXCEEDED, {
          message: `Usage limit reached for ${USAGE_METRIC.AI_TOKENS} (${admission.used}/${admission.limit})`,
          publicContext: {
            metric: USAGE_METRIC.AI_TOKENS,
            used: admission.used,
            limit: admission.limit,
            requested: reserved,
          },
        });
      }
      fundedBy = admission.fundedBy;
    }
    const releaseReservation = async (): Promise<void> => {
      if (reserved <= 0 || !this.usage) return;
      const amount = reserved;
      const usage = this.usage;
      reserved = 0;
      await this.settleReservation(reservationId, 0, () =>
        usage.release(tenantId, USAGE_METRIC.AI_TOKENS, amount, fundedBy),
      ).catch((err: unknown) =>
        this.logger.error(
          `embedding reservation release failed: ${(err as Error)?.message}`,
        ),
      );
    };
    if (uniqueMisses.length) {
      let res: Awaited<ReturnType<OpenAI['embeddings']['create']>>;
      let attempts: number;
      try {
        const attempt = await this.policy.execute(
          () =>
            client.embeddings.create(
              {
                model: this.model,
                // QUERY and MEMORY text can carry what a patient typed; identifiers are
                // removed before it leaves the process (residency plan P2). Anything
                // else (the clinic's own knowledge content) is embedded as written. The
                // cache key above is derived from the ORIGINAL text, unchanged.
                input: uniqueMisses.map((m) =>
                  context.kind === 'QUERY' || context.kind === 'MEMORY'
                    ? scrubForEmbedding(m.text)
                    : m.text,
                ),
              },
              context.signal ? { signal: context.signal } : undefined,
            ),
          'embeddings',
        );
        res = attempt.value;
        attempts = attempt.attempts;
      } catch (err) {
        await this.costs.record({
          tenantId,
          aiConversationId: context.aiConversationId,
          idempotencyKey: `${operationKey}:failure`,
          requestKind: 'EMBEDDING',
          provider: 'openai',
          model: this.model,
          feature: context.feature ?? 'embedding',
          route: context.route ?? 'embedding',
          channel: context.channel ?? 'INTERNAL',
          costOwner: context.costOwner,
          success: false,
          errorCode: 'UNKNOWN_PROVIDER_OUTCOME',
          quote: {
            status: 'UNPRICED',
            provider: 'openai',
            requestedModel: this.model,
            executionMode: 'STANDARD',
            costMicrousd: null,
          },
        });
        await releaseReservation();
        throw err;
      }
      tokens = res.usage?.total_tokens ?? 0;
      providerAttempts = attempts;
      for (let i = 0; i < uniqueMisses.length; i += 1) {
        const vector = res.data[i]?.embedding as number[] | undefined;
        if (!vector) {
          await releaseReservation();
          throw new Error('Embedding provider returned an incomplete batch');
        }
        for (const index of uniqueMisses[i].indexes) vectors[index] = vector;
        await this.cacheSet(
          uniqueMisses[i].key,
          vector,
          context.kind === 'QUERY' ? this.queryTtl : this.contentTtl,
        );
      }
    }

    const quote = this.costs.quoteEmbedding(this.model, tokens);
    const ledgerWrite = await this.costs.record({
      tenantId,
      aiConversationId: context.aiConversationId,
      idempotencyKey: operationKey,
      requestKind: 'EMBEDDING',
      provider: 'openai',
      model: this.model,
      feature: context.feature ?? 'embedding',
      route: context.route ?? 'embedding',
      channel: context.channel ?? 'INTERNAL',
      costOwner: context.costOwner,
      embeddingTokens: tokens,
      providerAttempts: Math.max(1, providerAttempts),
      cacheHit: uniqueMisses.length === 0,
      cachedRequestCount: cacheHits,
      success: true,
      quote,
    });
    // `reserved` is only ever non-zero for CONTENT (indexing), which never carries `quotaTenantId`.
    await this.settleUsage(
      context.quotaTenantId ?? tenantId,
      tokens,
      reserved,
      fundedBy,
      ledgerWrite,
      reservationId,
    );
    if (providerAttempts > 1) {
      await this.costs.record({
        tenantId,
        aiConversationId: context.aiConversationId,
        idempotencyKey: `${operationKey}:retry-uncertainty`,
        requestKind: 'EMBEDDING',
        provider: 'openai',
        model: this.model,
        feature: context.feature ?? 'embedding',
        route: context.route ?? 'embedding',
        channel: context.channel ?? 'INTERNAL',
        costOwner: context.costOwner,
        success: false,
        errorCode: 'RETRY_USAGE_UNKNOWN',
        quote: {
          status: 'UNPRICED',
          provider: 'openai',
          requestedModel: this.model,
          executionMode: 'STANDARD',
          costMicrousd: null,
        },
      });
    }

    return {
      vectors: vectors as number[][],
      model: this.model,
      tokens,
      cacheHits,
      cacheMisses: uniqueMisses.length,
      providerAttempts,
    };
  }

  /** Settle a durable reservation; `legacy` when there is none to settle. */
  private async settleReservation(
    reservationId: string | null,
    actualTokens: number,
    legacy: () => Promise<void>,
  ): Promise<void> {
    if (!this.reservations || !reservationId) return legacy();
    await this.reservations.settle({ reservationId, actualTokens, legacy });
  }

  /**
   * Bring the AI-token meter to what this operation really used. The cost ledger is idempotent per
   * operation key, so an operation that was ALREADY recorded (a retried or replayed job with a stable
   * key) is not charged twice; a ledger write that merely FAILED does not make the provider's bill
   * disappear, so that is still charged. Never throws: the vectors are already paid for.
   */
  private async settleUsage(
    tenantId: string,
    tokens: number,
    reserved: number,
    fundedBy: 'plan' | 'credit' | 'none',
    ledgerWrite: { inserted: boolean; failed?: boolean },
    reservationId: string | null = null,
  ): Promise<void> {
    if (!this.usage || (tokens <= 0 && reserved <= 0)) return;
    try {
      const charge = ledgerWrite.inserted || ledgerWrite.failed ? tokens : 0;
      if (reservationId) {
        // The durable reservation moves the meter from what it holds to `charge`.
        await this.settleReservation(reservationId, charge, async () =>
          this.settleUsage(tenantId, tokens, reserved, fundedBy, ledgerWrite),
        );
        return;
      }
      const delta = charge - reserved;
      if (delta > 0) {
        await this.usage.increment(tenantId, USAGE_METRIC.AI_TOKENS, delta);
        if (fundedBy === 'credit') {
          await this.usage
            .settleCreditRemainder(tenantId, USAGE_METRIC.AI_TOKENS, delta)
            .catch(() => undefined);
        }
      } else if (delta < 0) {
        await this.usage.release(
          tenantId,
          USAGE_METRIC.AI_TOKENS,
          -delta,
          fundedBy,
        );
      }
    } catch (err) {
      this.logger.error(
        `embedding usage settlement failed (tenant ${tenantId}, ${tokens} tokens): ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Batched read (M5): one `MGET` for every unique key in the batch, instead
   * of one `GET` per text. Returns `undefined` for a miss/decode failure at
   * each position, positionally aligned with `keys`.
   */
  private async cacheMget(
    keys: string[],
  ): Promise<Array<number[] | undefined>> {
    if (!this.cacheEnabled || keys.length === 0)
      return keys.map(() => undefined);
    try {
      const raw = await this.queue.kvMget(keys);
      return raw.map((value) => {
        if (!value) return undefined;
        try {
          return decodeVector(value);
        } catch {
          // One corrupt/foreign-format entry must not fail the whole batch —
          // treat it as a miss (it gets recomputed and overwritten below).
          return undefined;
        }
      });
    } catch (err) {
      this.logger.warn(
        `Embedding cache batch read unavailable: ${(err as Error).message}`,
      );
      return keys.map(() => undefined);
    }
  }

  private cacheKeyFor(tenantId: string, text: string): { hash: string; key: string } {
    const normalized = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
    const hash = createHash('sha256').update(normalized).digest('hex');
    return {
      hash,
      key: `${cacheKeyPrefix()}ai:emb:${tenantId}:openai:${this.model}:${this.version}:${hash}`,
    };
  }

  /** Secure deletion: drop cached vectors derived from deleted knowledge text. */
  async evict(tenantId: string, texts: string[]): Promise<void> {
    if (!this.cacheEnabled || texts.length === 0) return;
    try {
      await this.queue.kvDel([
        ...new Set(texts.map((t) => this.cacheKeyFor(tenantId, t).key)),
      ]);
    } catch (err) {
      this.logger.warn(
        `Embedding cache eviction unavailable: ${(err as Error).message}`,
      );
    }
  }

  private async cacheSet(
    key: string,
    vector: number[],
    ttl: number,
  ): Promise<void> {
    if (!this.cacheEnabled) return;
    try {
      // Binary encoding (M5): a Float32 buffer, base64-encoded for the
      // existing string-based KV path, instead of a JSON float array — ~6KB
      // instead of ~30KB per 1536-dim vector, and no `JSON.parse` cost on
      // the read side (`decodeVector` reinterprets the buffer directly).
      await this.queue.kvSet(key, encodeVector(vector), ttl);
    } catch (err) {
      this.logger.warn(
        `Embedding cache write unavailable: ${(err as Error).message}`,
      );
    }
  }
}
