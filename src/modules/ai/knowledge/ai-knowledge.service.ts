import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { AiAgent } from '../../../entities/AI Agent/AiAgent';
import { AiTrainingFileService } from '../ai-training-file.service';
import { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';
import { AiRagService } from '../ai-rag.service';
import { resolveDefaultAgentId } from '../default-agent.util';
import { KNOWLEDGE_AWAITING_PLAN_CODE } from '../ai.constants';
import { AI_EMBEDDING_PROVIDER } from '../providers/ai-provider.interface';
import type { AiEmbeddingProvider } from '../providers/ai-provider.interface';
import { PgVectorBootstrapService } from '../rag/pgvector-bootstrap.service';
import { AI_KB_EMBEDDINGS_TABLE } from '../rag/pgvector.util';
import { KnowledgeContentCipher } from './knowledge-content-cipher.service';
import {
  templateCompletion,
  templateStructure,
} from './clinic-knowledge-template';

/**
 * The clinic-facing view of the knowledge base: one overview (completion,
 * per-status source counts, chunk/vector counts, last update, retrieval mode),
 * the clinic template, and a retrieval preview that shows exactly which stored
 * knowledge a question would pull into the AI's context.
 *
 * Orchestration only — sources and their lifecycle stay in
 * `AiTrainingFileService`, retrieval in `AiRagService`. Every query is scoped by
 * the tenant id taken from the request context, never from the client.
 */
@Injectable()
export class AiKnowledgeService {
  constructor(
    private readonly sources: AiTrainingFileService,
    private readonly rag: AiRagService,
    private readonly dataSource: DataSource,
    private readonly pgvector: PgVectorBootstrapService,
    private readonly cipher: KnowledgeContentCipher,
    @Inject(AI_EMBEDDING_PROVIDER)
    private readonly embedder: AiEmbeddingProvider,
    @InjectRepository(AiAgent) private readonly agents: Repository<AiAgent>,
    private readonly discovery: PublicDiscoveryService,
  ) {}

  async overview(tenantId: string) {
    const [statusRows, chunkRows, updatedRows, answers, assistantEntitled] =
      await Promise.all([
        this.dataSource.query(
          `SELECT status, count(*)::int AS n,
                (count(*) FILTER (WHERE error_code = $2))::int AS awaiting
           FROM ai_training_files
          WHERE "tenantId" = $1 GROUP BY status`,
          [tenantId, KNOWLEDGE_AWAITING_PLAN_CODE],
        ) as Promise<Array<{ status: string; n: number; awaiting?: number }>>,
        this.dataSource.query(
          `SELECT count(*)::int AS n FROM ai_knowledge_bases WHERE "tenantId" = $1`,
          [tenantId],
        ) as Promise<Array<{ n: number }>>,
        this.dataSource.query(
          `SELECT GREATEST(
                  (SELECT max(updated_at) FROM ai_training_files WHERE "tenantId" = $1),
                  (SELECT max(created_at) FROM ai_knowledge_bases WHERE "tenantId" = $1)
                ) AS at`,
          [tenantId],
        ) as Promise<Array<{ at: Date | null }>>,
        this.sources.getTemplateAnswers(tenantId),
        this.sources.isAssistantEntitled(tenantId),
      ]);
    const awaitingPlan =
      statusRows.find((r) => r.status === 'PENDING')?.awaiting ?? 0;
    // AI may have been enabled with no event to say so (a super-admin grant,
    // free mode): index whatever is still parked, in the background.
    if (assistantEntitled && awaitingPlan > 0) {
      void this.sources.resumeAwaitingPlan(tenantId).catch(() => undefined);
    }
    let embedded = 0;
    if (this.pgvector.isAvailable()) {
      const rows = (await this.dataSource.query(
        `SELECT count(*)::int AS n FROM ${AI_KB_EMBEDDINGS_TABLE} WHERE tenant_id = $1`,
        [tenantId],
      )) as Array<{ n: number }>;
      embedded = rows[0]?.n ?? 0;
    }
    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n]));
    return {
      completion: templateCompletion(answers),
      assistantEntitled,
      sources: {
        total: statusRows.reduce((n, r) => n + r.n, 0),
        ready: byStatus.INDEXED ?? 0,
        processing:
          (byStatus.PROCESSING ?? 0) + (byStatus.PENDING ?? 0) - awaitingPlan,
        awaitingPlan,
        failed: byStatus.FAILED ?? 0,
      },
      chunks: chunkRows[0]?.n ?? 0,
      embeddedChunks: embedded,
      lastUpdatedAt: updatedRows[0]?.at ?? null,
      retrieval: {
        semantic: this.embedder.isConfigured() && this.pgvector.isAvailable(),
        encryptedAtRest: this.cipher.active,
      },
    };
  }

  /**
   * What the assistant already reads from the clinic's own records (counts and
   * gaps only), so the owner can see there is nothing to retype here.
   */
  clinicData(tenantId: string) {
    return this.discovery.clinicDataSummary(tenantId);
  }

  async template(tenantId: string) {
    const [{ answers, legacy, catalog }, source] = await Promise.all([
      this.sources.getTemplate(tenantId),
      this.sources.findTemplateSource(tenantId),
    ]);
    return {
      structure: templateStructure(),
      answers,
      /** Version 1 answers no longer used by the assistant (read-only). */
      legacy,
      /** The services and doctors a note can be attached to right now. */
      linkable: catalog,
      completion: templateCompletion(answers),
      source,
    };
  }

  async saveTemplate(
    tenantId: string,
    answers: unknown,
    options: { clearLegacy?: boolean } = {},
  ) {
    await this.sources.saveTemplate(tenantId, answers, options);
    return this.template(tenantId);
  }

  /**
   * Retrieval preview: runs the SAME retriever the assistant uses for a turn
   * and returns what it would inject, attributed to the owning source.
   */
  async search(tenantId: string, query: string) {
    const agentId = await resolveDefaultAgentId(this.agents, tenantId);
    const timing: { retrievalMode?: 'vector' | 'keyword' } = {};
    const chunks = await this.rag.retrieve(tenantId, agentId, query, 5, timing, {
      channel: 'DASHBOARD',
    });
    const ids = [...new Set(chunks.map((c) => c.sourceId).filter(Boolean))];
    const titles = new Map<string, { title: string; type: string | null }>();
    if (ids.length) {
      const rows = (await this.dataSource.query(
        `SELECT id, file_name, file_type FROM ai_training_files
          WHERE "tenantId" = $1 AND id = ANY($2::uuid[])`,
        [tenantId, ids],
      )) as Array<{ id: string; file_name: string; file_type: string | null }>;
      for (const r of rows) titles.set(r.id, { title: r.file_name, type: r.file_type });
    }
    return {
      mode: timing.retrievalMode ?? 'keyword',
      results: chunks.map((c) => ({
        chunkId: c.id,
        sourceId: c.sourceId ?? null,
        sourceTitle: (c.sourceId && titles.get(c.sourceId)?.title) || null,
        sourceType: (c.sourceId && titles.get(c.sourceId)?.type) || c.sourceType || null,
        score: Math.round(c.score * 1000) / 1000,
        snippet: c.content.length > 400 ? `${c.content.slice(0, 400)}…` : c.content,
      })),
    };
  }
}
