import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';

import { AiConversation } from '../../entities/AI Agent/AiConversation';
import { AiMessage } from '../../entities/AI Agent/AiMessage';
import { AiAgent } from '../../entities/AI Agent/AiAgent';
import { AiKnowledgeBase } from '../../entities/AI Agent/AiKnowledgeBase';
import { HandoverRequest } from '../../entities/AI Agent/HandoverRequest';
import { AiAnalyticsFilterDto } from './dto/ai-analytics-filter.dto';
import { AI_CONVERSATION_STATUS } from './ai.constants';
import {
  parsePlatformInstant,
  PLATFORM_TIME_ZONE,
} from '../scheduling/timezone.util';
import { UsageService } from '../subscription-billing/usage.service';
import {
  LEDGER_CATEGORY_SQL,
  LEDGER_CLINIC_SQL,
  LEDGER_TOKENS_SQL,
  LEDGER_TURN_SQL,
  planPeriodWindow,
} from './cost/ai-usage-ledger';

/**
 * AI analytics. Every aggregate is scoped to the caller's tenant.
 *
 * Token and cost figures come from the usage ledger (`ai_cost_entries`,
 * CLINIC-paid rows only; see `ai-usage-ledger.ts`). That is the same source the
 * plan meter is settled to and the platform screens read, so the clinic's AI page,
 * its billing meter and the super-admin views cannot disagree about what the
 * clinic used. Conversation metrics read the conversation tables. Knowledge
 * access frequency is not tracked, so knowledge analytics report chunk inventory
 * only.
 */
@Injectable()
export class AiAnalyticsService {
  constructor(
    @InjectRepository(AiConversation)
    private readonly aiConversations: Repository<AiConversation>,
    @InjectRepository(AiMessage) private readonly messages: Repository<AiMessage>,
    @InjectRepository(AiAgent) private readonly agents: Repository<AiAgent>,
    @InjectRepository(AiKnowledgeBase) private readonly kb: Repository<AiKnowledgeBase>,
    @InjectRepository(HandoverRequest) private readonly handovers: Repository<HandoverRequest>,
    private readonly dataSource: DataSource,
    // Optional so a direct construction in a spec needs no billing graph.
    @Optional() private readonly usageService?: UsageService,
  ) {}

  /**
   * The clinic's AI consumption, from the usage ledger (`ai_cost_entries`), the
   * same rows and the same token formula the plan meter is settled to.
   *
   * CLINIC-paid rows only. The public booking assistant is attributed to the
   * clinic a visitor picked (F-20), but ZiyaraTech pays for it and it is never
   * charged to the clinic's plan, so it must not appear here. The same goes for
   * the platform's own upgrade-estimate tool. (This used to read `ai_usage_logs`,
   * which included both.)
   *
   * `from`/`to` are applied to the exact row timestamp. Before, they were rounded
   * to whole months, and with no range the page showed an all-time total next to
   * a monthly plan meter. `currentPeriod` is the plan month the meter enforces,
   * returned next to the meter's own figure so the two can be read together.
   */
  async usage(tenantId: string, filter: AiAnalyticsFilterDto) {
    const { where, params } = this.ledgerScope(tenantId, filter);

    const [totals] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
              COALESCE(SUM(input_tokens),0)::bigint AS input,
              COALESCE(SUM(cached_input_tokens),0)::bigint AS cached,
              COALESCE(SUM(output_tokens),0)::bigint AS output,
              COALESCE(SUM(embedding_tokens),0)::bigint AS embedding,
              COUNT(*) FILTER (WHERE ${LEDGER_TURN_SQL})::bigint AS requests,
              COUNT(*) FILTER (WHERE usage_estimated)::bigint AS estimated_rows
         FROM ai_cost_entries WHERE ${where}`,
      params,
    )) as Array<Record<string, string>>;

    const trends = (await this.dataSource.query(
      `SELECT to_char(created_at AT TIME ZONE '${PLATFORM_TIME_ZONE}', 'YYYY-MM') AS period,
              COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
              COUNT(*) FILTER (WHERE ${LEDGER_TURN_SQL})::bigint AS requests
         FROM ai_cost_entries WHERE ${where}
        GROUP BY 1 ORDER BY 1 ASC`,
      params,
    )) as Array<{ period: string; tokens: string; requests: string }>;

    const byCategory = (await this.dataSource.query(
      `SELECT ${LEDGER_CATEGORY_SQL} AS category,
              COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens,
              COUNT(*) FILTER (WHERE ${LEDGER_TURN_SQL})::bigint AS requests
         FROM ai_cost_entries WHERE ${where}
        GROUP BY 1 ORDER BY 2 DESC`,
      params,
    )) as Array<{ category: string; tokens: string; requests: string }>;

    const topAgents = await this.agentUsage(where, params, 10);

    return {
      tenantId,
      totalTokens: Number(totals?.tokens ?? 0),
      totalRequests: Number(totals?.requests ?? 0),
      inputTokens: Number(totals?.input ?? 0),
      cachedInputTokens: Number(totals?.cached ?? 0),
      outputTokens: Number(totals?.output ?? 0),
      embeddingTokens: Number(totals?.embedding ?? 0),
      /** Rows metered on the server's estimate because the provider sent no usage. */
      estimatedUsageRows: Number(totals?.estimated_rows ?? 0),
      byCategory: byCategory.map((c) => ({
        category: c.category,
        tokens: Number(c.tokens),
        requests: Number(c.requests),
      })),
      trends: trends.map((t) => ({ period: t.period, tokens: Number(t.tokens), requests: Number(t.requests) })),
      topAgents,
      currentPeriod: await this.currentPeriod(tenantId),
    };
  }

  /**
   * The plan month the meter enforces. Shows the ledger's figure for that month
   * next to the meter's own `used`/`limit`, so the screen shows exactly what grants
   * or refuses the next AI turn. The meter also holds the reservation of any turn
   * still in flight, so the two can differ by that amount for a few seconds.
   */
  private async currentPeriod(tenantId: string) {
    // The meter's own month (UTC calendar month), so both figures cover exactly
    // the same window; see `planPeriodWindow`.
    const { periodMonth, start, end } = planPeriodWindow();
    const [row] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(${LEDGER_TOKENS_SQL}),0)::bigint AS tokens
         FROM ai_cost_entries
        WHERE tenant_id = $1 AND ${LEDGER_CLINIC_SQL} AND created_at >= $2 AND created_at < $3`,
      [tenantId, start, end],
    )) as Array<{ tokens: string }>;
    let meter: { used: number; limit: number | null; remaining: number | null } | null = null;
    if (this.usageService) {
      const breakdown = await this.usageService
        .getBreakdown(tenantId, periodMonth)
        .catch(() => null);
      const line = breakdown?.metrics?.aiTokens as
        | { used: number; limit: number | null; remaining: number | null }
        | undefined;
      if (line) meter = { used: line.used, limit: line.limit, remaining: line.remaining };
    }
    return {
      periodMonth,
      ledgerTokens: Number(row?.tokens ?? 0),
      planUsed: meter?.used ?? null,
      planLimit: meter?.limit ?? null,
      planRemaining: meter?.remaining ?? null,
    };
  }

  /** Total + monthly spend of the clinic's own (CLINIC-paid) AI usage. */
  async cost(tenantId: string, filter: AiAnalyticsFilterDto) {
    const { where, params } = this.ledgerScope(tenantId, filter);
    const [totals] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(cost_microusd),0)::bigint AS microusd,
              COALESCE(SUM(input_tokens),0)::bigint AS input,
              COALESCE(SUM(output_tokens),0)::bigint AS output,
              COALESCE(SUM(cached_input_tokens),0)::bigint AS cached,
              COALESCE(SUM(embedding_tokens),0)::bigint AS embedding,
              COUNT(*) FILTER (WHERE pricing_status = 'UNPRICED')::bigint AS unpriced
         FROM ai_cost_entries WHERE ${where}`,
      params,
    )) as Array<Record<string, string>>;
    const monthly = (await this.dataSource.query(
      `SELECT to_char(created_at AT TIME ZONE '${PLATFORM_TIME_ZONE}', 'YYYY-MM') AS period,
              COALESCE(SUM(cost_microusd),0)::bigint AS microusd
         FROM ai_cost_entries WHERE ${where}
        GROUP BY 1 ORDER BY 1 ASC`,
      params,
    )) as Array<{ period: string; microusd: string }>;
    const usd = (micro: string | undefined) => +(Number(micro ?? 0) / 1_000_000).toFixed(6);
    return {
      tenantId,
      totalSpendUsd: usd(totals?.microusd),
      inputTokens: Number(totals?.input ?? 0),
      outputTokens: Number(totals?.output ?? 0),
      cachedInputTokens: Number(totals?.cached ?? 0),
      embeddingTokens: Number(totals?.embedding ?? 0),
      costMicrousd: totals?.microusd ?? '0',
      unpricedRequests: Number(totals?.unpriced ?? 0),
      pricingComplete: Number(totals?.unpriced ?? 0) === 0,
      monthly: monthly.map((m) => ({ period: m.period, spendUsd: usd(m.microusd) })),
    };
  }

  // `costAttribution()` (AI-021, PD-3) was removed 2026-08-17 — it backed a
  // documented `GET /ai/analytics/cost-attribution` route that was never
  // wired to a controller (404 in every environment) and had no other
  // caller. Per the recorded product decision
  // (specs/012-ai-security-remediation/evidence/decisions/PD-3-cost-attribution.md),
  // the dead method was removed and the documentation corrected rather than
  // wiring a new public API surface with no identified product need. See
  // ai-analytics.cost-isolation.spec.ts's removal in the same change (I-7,
  // FR-070) — it existed solely to exercise this method.

  /** Conversation metrics: totals, status mix, handover & resolution rates. */
  async conversations(tenantId: string, filter: AiAnalyticsFilterDto) {
    const statusRows = await this.scopedConversations(tenantId, filter)
      .select('c.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('c.status')
      .getRawMany<{ status: string | null; count: string }>();

    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const r of statusRows) {
      const n = Number(r.count);
      byStatus[r.status ?? 'UNKNOWN'] = n;
      total += n;
    }
    const completed = byStatus[AI_CONVERSATION_STATUS.COMPLETED] ?? 0;
    const handedOver = byStatus[AI_CONVERSATION_STATUS.HANDED_OVER] ?? 0;

    const totalMessages = await this.scopedMessages(tenantId, filter).getCount();
    const activeAgents = await this.agents.count({ where: { tenant: { id: tenantId }, is_active: true } });

    const rate = (n: number) => (total === 0 ? 0 : +((n / total) * 100).toFixed(2));

    return {
      tenantId,
      totalConversations: total,
      byStatus,
      totalMessages,
      activeAgents,
      handoverRate: rate(handedOver),
      aiResolutionRate: rate(completed),
      avgMessagesPerConversation: total === 0 ? 0 : +(totalMessages / total).toFixed(2),
    };
  }

  /** Per-agent usage (tokens/requests) + active-agent count, from the same ledger rows. */
  async agents_(tenantId: string, filter: AiAnalyticsFilterDto) {
    const { where, params } = this.ledgerScope(tenantId, filter);
    const agents = await this.agentUsage(where, params, null);
    const activeAgents = await this.agents.count({ where: { tenant: { id: tenantId }, is_active: true } });
    return { tenantId, activeAgents, agents };
  }

  /**
   * Ledger usage grouped by the agent of the conversation each row belongs to.
   * Rows with no conversation (knowledge indexing) or no agent are not an
   * agent's usage and are left out, as `ai_usage_logs` left out NULL agents.
   */
  private async agentUsage(where: string, params: unknown[], limit: number | null) {
    const rows = (await this.dataSource.query(
      `SELECT c."agentId" AS "agentId",
              COALESCE(SUM(${LEDGER_TOKENS_SQL.replace(/(\w+_tokens)/g, 'e.$1')}),0)::bigint AS tokens,
              COUNT(*) FILTER (WHERE e.request_kind = 'CHAT' AND e.tool_loop_index = 0 AND e.success = true)::bigint AS requests
         FROM (SELECT * FROM ai_cost_entries WHERE ${where}) e
         JOIN ai_conversations c ON c.id = e.ai_conversation_id
        WHERE c."agentId" IS NOT NULL
        GROUP BY c."agentId"
        ORDER BY 2 DESC${limit ? ` LIMIT ${Math.trunc(limit)}` : ''}`,
      params,
    )) as Array<{ agentId: string; tokens: string; requests: string }>;
    return rows.map((r) => ({ agentId: r.agentId, tokens: Number(r.tokens), requests: Number(r.requests) }));
  }

  /** Knowledge inventory per agent (retrieval frequency is not tracked in schema). */
  async knowledge(tenantId: string) {
    const rows = await this.kb
      .createQueryBuilder('k')
      .leftJoin('k.tenant', 't')
      .leftJoin('k.agent', 'a')
      .where('t.id = :tenantId', { tenantId })
      .select('a.id', 'agentId')
      .addSelect('COUNT(*)', 'chunks')
      .groupBy('a.id')
      .orderBy('"chunks"', 'DESC')
      .getRawMany<{ agentId: string | null; chunks: string }>();

    const totalChunks = rows.reduce((s, r) => s + Number(r.chunks), 0);
    return {
      tenantId,
      totalChunks,
      byAgent: rows.map((r) => ({ agentId: r.agentId, chunks: Number(r.chunks) })),
      note: 'Retrieval frequency / search effectiveness are not tracked at the schema level (no access counters).',
    };
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  private scopedConversations(
    tenantId: string,
    filter: AiAnalyticsFilterDto,
  ): SelectQueryBuilder<AiConversation> {
    const qb = this.aiConversations
      .createQueryBuilder('c')
      .leftJoin('c.tenant', 'tenant')
      .where('tenant.id = :tenantId', { tenantId });
    if (filter.from) qb.andWhere('c.created_at >= :from', { from: parsePlatformInstant(filter.from) });
    if (filter.to) qb.andWhere('c.created_at < :to', { to: parsePlatformInstant(filter.to) });
    return qb;
  }

  private scopedMessages(
    tenantId: string,
    filter: AiAnalyticsFilterDto,
  ): SelectQueryBuilder<AiMessage> {
    const qb = this.messages
      .createQueryBuilder('m')
      .leftJoin('m.tenant', 't')
      .where('t.id = :tenantId', { tenantId });
    if (filter.from) qb.andWhere('m.created_at >= :from', { from: parsePlatformInstant(filter.from) });
    if (filter.to) qb.andWhere('m.created_at < :to', { to: parsePlatformInstant(filter.to) });
    return qb;
  }

  /**
   * WHERE clause for the clinic's own ledger rows: this tenant, CLINIC-paid,
   * optionally one conversation and an exact `created_at` range. The tenant id
   * comes from the authenticated context, never from the request.
   */
  private ledgerScope(
    tenantId: string,
    filter: AiAnalyticsFilterDto,
  ): { where: string; params: unknown[] } {
    const params: unknown[] = [tenantId];
    const clauses = ['tenant_id = $1', LEDGER_CLINIC_SQL];
    if (filter.from) {
      params.push(parsePlatformInstant(filter.from));
      clauses.push(`created_at >= $${params.length}`);
    }
    if (filter.to) {
      params.push(parsePlatformInstant(filter.to));
      clauses.push(`created_at < $${params.length}`);
    }
    if (filter.conversationId) {
      params.push(filter.conversationId);
      clauses.push(`ai_conversation_id = $${params.length}`);
    }
    return { where: clauses.join(' AND '), params };
  }
}
