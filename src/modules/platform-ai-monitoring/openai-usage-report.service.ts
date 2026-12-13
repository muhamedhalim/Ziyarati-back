import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** One provider-side usage line: a UTC day x request kind x model x batch flag. */
export interface ProviderUsageLine {
  /** UTC day of the bucket, YYYY-MM-DD. */
  day: string;
  kind: 'CHAT' | 'EMBEDDING';
  model: string;
  /** OpenAI Batch API usage (BATCH) or synchronous calls (STANDARD). */
  mode: 'STANDARD' | 'BATCH';
  /** Includes cached input, as the provider reports it. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  requests: number;
}

export type ProviderUsageReport =
  | {
      status: 'ok';
      projectId: string | null;
      lines: ProviderUsageLine[];
      truncated: boolean;
    }
  | {
      status: 'not_configured' | 'unavailable';
      projectId: string | null;
      reason: string;
    };

const USAGE_BASE = 'https://api.openai.com/v1/organization/usage';
/** The API's own maximum for 1-day buckets per page. */
const DAY_BUCKETS_PER_PAGE = 31;
const MAX_PAGES = 12;

interface UsageBucket {
  start_time: number;
  results?: Array<Record<string, unknown>>;
}
interface UsagePage {
  data?: UsageBucket[];
  has_more?: boolean;
  next_page?: string | null;
}

const num = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

/**
 * Read-only access to OpenAI's organization Usage API, the data behind the
 * OpenAI usage dashboard, so the ledger can be compared with it line by line
 * instead of by eye.
 *
 * - GET only (`/v1/organization/usage/completions` and `/embeddings`). These
 *   endpoints report usage; they run no model and are not billed.
 * - Needs an organization ADMIN key in `OPENAI_ADMIN_KEY`, deliberately separate
 *   from the runtime `OPENAI_API_KEY`. Without it this reports `not_configured`
 *   and nothing is called.
 * - Scoped to `OPENAI_USAGE_PROJECT_ID` when set: the API project the platform's
 *   runtime key belongs to. Without it the figures are organization-wide, which
 *   includes every other project and environment, and the report says so.
 * - Called only when a super admin asks for the comparison; never on a schedule.
 *   The key is sent only to api.openai.com and is never logged or returned.
 */
@Injectable()
export class OpenAiUsageReportService {
  private readonly logger = new Logger('OpenAiUsageReport');

  /** The runtime's global `fetch`; replaced by a stub in tests. */
  http: typeof fetch = (input, init) => fetch(input, init);

  constructor(private readonly config: ConfigService) {}

  projectId(): string | null {
    return this.config.get<string>('OPENAI_USAGE_PROJECT_ID') || null;
  }

  isConfigured(): boolean {
    return !!this.config.get<string>('OPENAI_ADMIN_KEY');
  }

  async usage(from: Date, to: Date): Promise<ProviderUsageReport> {
    const projectId = this.projectId();
    const key = this.config.get<string>('OPENAI_ADMIN_KEY');
    if (!key) {
      return {
        status: 'not_configured',
        projectId,
        reason:
          'OPENAI_ADMIN_KEY is not set: the provider side of the comparison is not fetched.',
      };
    }
    try {
      const chat = await this.fetchAll(key, 'completions', from, to, projectId);
      const embed = await this.fetchAll(key, 'embeddings', from, to, projectId);
      return {
        status: 'ok',
        projectId,
        lines: [
          ...chat.buckets.flatMap((b) => this.lines(b, 'CHAT')),
          ...embed.buckets.flatMap((b) => this.lines(b, 'EMBEDDING')),
        ],
        truncated: chat.truncated || embed.truncated,
      };
    } catch (err) {
      const reason = (err as Error)?.message ?? 'request failed';
      this.logger.warn(`OpenAI usage API unavailable: ${reason}`);
      return { status: 'unavailable', projectId, reason };
    }
  }

  private async fetchAll(
    key: string,
    endpoint: 'completions' | 'embeddings',
    from: Date,
    to: Date,
    projectId: string | null,
  ): Promise<{ buckets: UsageBucket[]; truncated: boolean }> {
    const buckets: UsageBucket[] = [];
    let page: string | null = null;
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const qs = new URLSearchParams({
        start_time: String(Math.floor(from.getTime() / 1000)),
        end_time: String(Math.ceil(to.getTime() / 1000)),
        bucket_width: '1d',
        limit: String(DAY_BUCKETS_PER_PAGE),
      });
      qs.append('group_by', 'model');
      if (endpoint === 'completions') qs.append('group_by', 'batch');
      if (projectId) qs.append('project_ids', projectId);
      if (page) qs.set('page', page);
      const res = await this.http(`${USAGE_BASE}/${endpoint}?${qs}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`usage/${endpoint} answered HTTP ${res.status}`);
      }
      const body = (await res.json()) as UsagePage;
      buckets.push(...(body.data ?? []));
      if (!body.has_more || !body.next_page) {
        return { buckets, truncated: false };
      }
      page = body.next_page;
    }
    return { buckets, truncated: true };
  }

  private lines(
    bucket: UsageBucket,
    kind: 'CHAT' | 'EMBEDDING',
  ): ProviderUsageLine[] {
    const day = new Date(num(bucket.start_time) * 1000)
      .toISOString()
      .slice(0, 10);
    return (bucket.results ?? []).map((r) => ({
      day,
      kind,
      model: String(r.model ?? 'unknown'),
      mode: r.batch === true ? 'BATCH' : 'STANDARD',
      inputTokens: num(r.input_tokens),
      cachedInputTokens: num(r.input_cached_tokens),
      outputTokens: num(r.output_tokens),
      requests: num(r.num_model_requests),
    }));
  }
}
