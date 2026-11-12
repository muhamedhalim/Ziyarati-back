import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, Repository } from 'typeorm';

import { AiKnowledgeBase } from '../../entities/AI Agent/AiKnowledgeBase';
import { AiAgent } from '../../entities/AI Agent/AiAgent';
import { AppError, ErrorCode } from '../../common/errors';

import { CreateKnowledgeBaseDto } from './dto/create-knowledge-base.dto';
import { UpdateKnowledgeBaseDto } from './dto/update-knowledge-base.dto';
import { KnowledgeBaseFilterDto } from './dto/knowledge-base-filter.dto';
import { AiKnowledgeIngestionService } from './ingestion/ai-knowledge-ingestion.service';
import { UsageService } from '../subscription-billing/usage.service';
import { resolveDefaultAgentId } from './default-agent.util';
import { KnowledgeContentCipher } from './knowledge/knowledge-content-cipher.service';

/** Upper bound of chunks scanned by an in-memory keyword search. */
const SEARCH_SCAN_LIMIT = 5000;

/**
 * AI knowledge base.
 *
 * Schema note: `ai_knowledge_bases` requires `content`; `agent` is optional
 * (agents are Admin-managed platform config, so a tenant may have Knowledge
 * before one is provisioned) and there is no name/status/enabled column
 * (embedding is commented out). So a row is a knowledge CHUNK optionally
 * owned by an agent; statuses/enable-disable are not persisted, and "search"
 * is a content match (keyword) — vector retrieval would replace this without
 * changing callers.
 *
 * Tenant isolation: every query filters `tenant: { id: tenantId }` — this,
 * not `agent`, is the isolation boundary. A caller-supplied agent is
 * additionally validated against the tenant.
 *
 * Encryption: `content` is stored sealed (see KnowledgeContentCipher), so it is
 * decrypted on every read here and keyword search runs over the decrypted
 * text in memory, after the tenant-scoped fetch — never as SQL over ciphertext.
 */
@Injectable()
export class AiKnowledgeBaseService {
  constructor(
    @InjectRepository(AiKnowledgeBase)
    private readonly kb: Repository<AiKnowledgeBase>,
    @InjectRepository(AiAgent) private readonly agents: Repository<AiAgent>,
    private readonly ingestion: AiKnowledgeIngestionService,
    private readonly usage: UsageService,
    private readonly cipher: KnowledgeContentCipher,
  ) {}

  private reveal(entry: AiKnowledgeBase): AiKnowledgeBase {
    entry.content = this.cipher.open(entry.content);
    return entry;
  }

  async create(
    tenantId: string,
    dto: CreateKnowledgeBaseDto,
  ): Promise<AiKnowledgeBase> {
    // `max_knowledge_base_files` is a real plan cap and this is a deliberate
    // clinic action, so it is enforced here. Scoped to AI_ASSISTANT, so a
    // tenant on a super-admin AI grant is UNMETERED_BY_PLAN and passes.
    //
    // SUB-14: counted UNDER the per-tenant lock with the insert in the same
    // transaction (`withCountCap`), so concurrent creates cannot all pass on one
    // stale total. Only entries the clinic wrote by hand count: the chunks of an
    // uploaded training file are bounded by `max_training_files`, and counting
    // them here let one big file fill — or exceed — the knowledge-base allowance.
    // The embedding (a network call) runs after the lock is released.
    const agentId = await this.resolveAgentId(tenantId, dto.agentId);
    const source = { type: dto.sourceType, id: dto.sourceId };
    const { row, created, hash } = await this.usage.withCountCap(
      tenantId,
      [{ resource: 'knowledgeBaseFiles' }],
      (manager) =>
        manager
          .getRepository(AiKnowledgeBase)
          .createQueryBuilder('k')
          .where('k."tenantId" = :tenantId', { tenantId })
          .andWhere("k.source_type IS DISTINCT FROM 'training_file'")
          .getCount(),
      (manager) =>
        this.ingestion.insertChunk(
          manager,
          tenantId,
          agentId,
          dto.content,
          source,
        ),
    );
    if (created) await this.ingestion.embedChunk(tenantId, agentId, row, hash);
    return row;
  }

  async findAll(tenantId: string, filter: KnowledgeBaseFilterDto) {
    const where: FindOptionsWhere<AiKnowledgeBase> = {
      tenant: { id: tenantId },
    };
    if (filter.agentId) where.agent = { id: filter.agentId };

    if (filter.search) {
      const needle = filter.search.toLowerCase();
      const rows = await this.kb.find({
        where,
        relations: { agent: true },
        order: { created_at: 'DESC' },
        take: SEARCH_SCAN_LIMIT,
      });
      const matches = rows
        .map((r) => this.reveal(r))
        .filter((r) => r.content.toLowerCase().includes(needle));
      const start = (filter.page - 1) * filter.limit;
      return {
        data: matches.slice(start, start + filter.limit),
        total: matches.length,
        page: filter.page,
        limit: filter.limit,
      };
    }

    const [data, total] = await this.kb.findAndCount({
      where,
      relations: { agent: true },
      order: { created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return {
      data: data.map((r) => this.reveal(r)),
      total,
      page: filter.page,
      limit: filter.limit,
    };
  }

  async findOne(tenantId: string, id: string): Promise<AiKnowledgeBase> {
    const entry = await this.kb.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { agent: true },
    });
    if (!entry)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Knowledge base entry not found',
      });
    return this.reveal(entry);
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateKnowledgeBaseDto,
  ): Promise<AiKnowledgeBase> {
    const entry = await this.findOne(tenantId, id);
    const contentChanged =
      dto.content !== undefined && dto.content !== entry.content;
    const previousText = entry.content;
    const plaintext = dto.content ?? entry.content;
    entry.content = this.cipher.seal(plaintext);
    if (dto.sourceType !== undefined) entry.source_type = dto.sourceType;
    if (dto.sourceId !== undefined) entry.source_id = dto.sourceId;
    const saved = await this.kb.save(entry);
    saved.content = plaintext;
    // Keep the embedding in sync when the text changes.
    if (contentChanged) {
      await this.ingestion.reembedChunk(
        tenantId,
        entry.agent?.id ?? null,
        saved.id,
        saved.content,
      );
      await this.ingestion.evictTexts(tenantId, [previousText]);
    }
    return saved;
  }

  /** Deletes the chunk; its vector goes with it (`ai_kb_embeddings` ON DELETE CASCADE). */
  async remove(tenantId: string, id: string): Promise<void> {
    const entry = await this.findOne(tenantId, id);
    await this.kb.remove(entry);
    await this.ingestion.evictTexts(tenantId, [entry.content]);
  }

  /**
   * Rebuild-embeddings abstraction. No vector column is active in the schema, so
   * this is an architecture seam: it acknowledges the request and reports the
   * chunk count. A real implementation would enqueue an embedding job.
   */
  async rebuildEmbeddings(tenantId: string, agentId?: string) {
    const resolvedAgentId = await this.resolveAgentId(tenantId, agentId);
    const reencrypted = await this.sealLegacyRows(tenantId);
    const { chunks, embedded } = await this.ingestion.reembedAgent(
      tenantId,
      resolvedAgentId,
    );
    return {
      accepted: true,
      agentId: resolvedAgentId ?? null,
      chunks,
      embedded,
      reencrypted,
      note:
        embedded > 0
          ? 'Embeddings rebuilt into the pgvector store.'
          : 'No embeddings written (OpenAI/pgvector not configured) — keyword retrieval active.',
    };
  }

  /**
   * Seals any of this tenant's chunks still stored as legacy plaintext (rows
   * written before encryption-at-rest). Idempotent; a no-op without a key.
   */
  private async sealLegacyRows(tenantId: string): Promise<number> {
    if (!this.cipher.active) return 0;
    const rows = await this.kb.find({
      where: { tenant: { id: tenantId } },
      select: { id: true, content: true },
    });
    let sealed = 0;
    for (const row of rows) {
      if (this.cipher.isSealed(row.content)) continue;
      await this.kb.update(
        { id: row.id, tenant: { id: tenantId } },
        { content: this.cipher.seal(row.content) },
      );
      sealed += 1;
    }
    return sealed;
  }

  private async assertAgent(tenantId: string, agentId: string): Promise<void> {
    if (
      !(await this.agents.exists({
        where: { id: agentId, tenant: { id: tenantId } },
      }))
    ) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'AI agent not found in this tenant',
      });
    }
  }

  /**
   * Agents/models are Admin-managed platform config, invisible to the clinic
   * owner (`ai.agents.read`/`manage` are not granted to that role) — so the
   * knowledge/training UI never sends an `agentId`, and Knowledge must not
   * require one to exist. When an `agentId` IS supplied (e.g. a direct API
   * caller), it is validated as before; otherwise this opportunistically
   * binds to the tenant's own default agent (the same fallback
   * `AgentRouterService` uses for chat routing) when one already exists, or
   * else returns `null` — the chunk/rebuild proceeds unbound rather than
   * being blocked. Never creates an agent as a side effect.
   */
  private async resolveAgentId(
    tenantId: string,
    agentId?: string,
  ): Promise<string | null> {
    if (agentId) {
      await this.assertAgent(tenantId, agentId);
      return agentId;
    }
    return resolveDefaultAgentId(this.agents, tenantId);
  }
}
