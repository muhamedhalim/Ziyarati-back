import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  Repository,
} from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { createHash } from 'node:crypto';

import { AiTrainingFile } from '../../entities/AI Agent/AiTrainingFile';
import { AiAgent } from '../../entities/AI Agent/AiAgent';
import { AiBatchJob } from '../../entities/AI Agent/AiBatchJob';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppError, ErrorCode } from '../../common/errors';

import { UploadTrainingFileDto } from './dto/upload-training-file.dto';
import { UpdateTrainingFileDto } from './dto/update-training-file.dto';
import { TrainingFileFilterDto } from './dto/training-file-filter.dto';
import {
  KNOWLEDGE_AWAITING_PLAN_CODE,
  TRAINING_FILE_STATUS,
} from './ai.constants';
import { AiKnowledgeIngestionService } from './ingestion/ai-knowledge-ingestion.service';
import { splitIntoChunks } from './ingestion/text-splitter';
import { AiBatchService } from './batch/ai-batch.service';
import { resolveDefaultAgentId } from './default-agent.util';
import { countResource } from '../subscription-billing/resource-counts';
import { AiExecutionPolicyService } from './execution/ai-execution-policy.service';
import {
  AI_EXECUTION_MODE,
  AI_FEATURE,
  isTerminalBatchStatus,
} from './execution/ai-execution.constants';
import { AiBatchCompletedEvent } from '../../events/ai-batch.events';
import { StorageService } from '../storage/storage.service';
import { AI_TRAINING_UPLOAD_POLICY } from '../storage/storage.constants';
import { UsageService } from '../subscription-billing/usage.service';
import { AccessControlService } from '../subscription-billing/access-control.service';
import { FeatureKey } from '../subscription-billing/feature-registry';
import { KnowledgeContentCipher } from './knowledge/knowledge-content-cipher.service';
import { KnowledgeExtractionService } from './knowledge/knowledge-extraction.service';
import {
  KnowledgeExtractionError,
  type ExtractableType,
} from './knowledge/knowledge-extraction';
import { sanitizeKnowledgeText } from './knowledge/knowledge-sanitizer';
import {
  EMPTY_CATALOG,
  hasLinkedNotes,
  normalizeTemplateAnswers,
  readStoredTemplate,
  renderTemplateDocuments,
  serializeStoredTemplate,
  type ClinicCatalog,
  type StoredTemplate,
  type TemplateAnswers,
} from './knowledge/clinic-knowledge-template';
import { PublicDiscoveryService } from '../public-discovery/public-discovery.service';

/** Source kinds stored in `file_type`. Files keep their format; inline sources are TEXT / TEMPLATE. */
export const KNOWLEDGE_SOURCE_TYPE = {
  TXT: 'TXT',
  MD: 'MD',
  PDF: 'PDF',
  DOCX: 'DOCX',
  TEXT: 'TEXT',
  TEMPLATE: 'TEMPLATE',
} as const;

const INLINE_TYPES = new Set<string>([
  KNOWLEDGE_SOURCE_TYPE.TEXT,
  KNOWLEDGE_SOURCE_TYPE.TEMPLATE,
]);

const MIME_TO_TYPE: Record<string, ExtractableType> = {
  'text/plain': 'TXT',
  'text/markdown': 'MD',
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'DOCX',
};

/** Hard cap on one manual-text source (characters). */
export const MAX_KNOWLEDGE_TEXT_CHARS = 50_000;

/** Cleans + screens each document of a source; documents left empty are dropped. */
function sanitizeDocuments(raw: string | string[]) {
  let removedLines = 0;
  const docs = (Array.isArray(raw) ? raw : [raw])
    .map((d) => {
      const cleaned = sanitizeKnowledgeText(d);
      removedLines += cleaned.removedLines;
      return cleaned.text;
    })
    .filter((d) => d.length > 0);
  return { docs, removedLines };
}

/** pg returns [rows, count] for UPDATE ... RETURNING through TypeORM. */
function returnedRows(result: unknown): number {
  const list =
    Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  return Array.isArray(list) ? list.length : 0;
}

/** What a source's index was built from — stored as `content_hash`. */
const hashDocuments = (docs: string[]): string =>
  createHash('sha256')
    .update(docs.join('\n\u0000\n').normalize('NFKC'))
    .digest('hex');

/**
 * AI training files and their physical private-storage indexing lifecycle.
 *
 * Tenant isolation: every query filters `tenant: { id: tenantId }`; the agent is
 * validated against the tenant. INDEXED is written only after private fetch,
 * extraction, cleaning, chunking, embedding, and transactional persistence
 * succeed.
 *
 * Each row is a clinic KNOWLEDGE SOURCE — an uploaded file (TXT/MD/PDF/DOCX),
 * manual text (TEXT) or the clinic template (TEMPLATE). All three share one
 * lifecycle: receive → extract → clean/screen → chunk → embed → store, with
 * PENDING → PROCESSING → INDEXED | FAILED and retry. Creating or editing a
 * source starts processing in the background; the UI polls the status.
 *
 * Sources can be managed on every plan; embedding them is AI work. Without
 * `ai.assistant` a source is saved and left PENDING (`AI_NOT_IN_PLAN`) with no
 * tokens spent, and `resumeAwaitingPlan` indexes it once the clinic has AI.
 *
 * The template's service and doctor notes are indexed under the live records'
 * current names, so `refreshTemplate` re-indexes it when those records change.
 */
@Injectable()
export class AiTrainingFileService {
  private readonly logger = new Logger(AiTrainingFileService.name);

  constructor(
    @InjectRepository(AiTrainingFile)
    private readonly files: Repository<AiTrainingFile>,
    @InjectRepository(AiAgent) private readonly agents: Repository<AiAgent>,
    @InjectRepository(AiBatchJob)
    private readonly batchJobs: Repository<AiBatchJob>,
    private readonly ingestion: AiKnowledgeIngestionService,
    private readonly batch: AiBatchService,
    private readonly policy: AiExecutionPolicyService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly usage: UsageService,
    private readonly cipher: KnowledgeContentCipher,
    private readonly extraction: KnowledgeExtractionService,
    private readonly dataSource: DataSource,
    private readonly access: AccessControlService,
    private readonly discovery: PublicDiscoveryService,
  ) {}

  /** Tenants whose parked sources are being indexed right now (this process). */
  private readonly resuming = new Set<string>();

  private autoProcess(): boolean {
    return (
      String(this.config.get('AI_KNOWLEDGE_AUTO_PROCESS', 'true')) !== 'false'
    );
  }

  private isInline(file: AiTrainingFile): boolean {
    return INLINE_TYPES.has((file.file_type ?? '').toUpperCase());
  }

  /**
   * Starts processing without holding the request open. Errors are already
   * recorded on the row by `process()` (FAILED + error_code); a crash mid-way
   * is recovered by `reconcileProcessing` (PROCESSING_INTERRUPTED → retry).
   */
  private kick(tenantId: string, id: string): void {
    if (!this.autoProcess()) return;
    setImmediate(() => {
      this.process(tenantId, id).catch(() => undefined);
    });
  }

  /**
   * `max_training_files` — a real plan cap on a deliberate clinic upload,
   * denominated in BYTES (Pricing Catalog: "AI training files" is priced per
   * GB). Shared by both upload entry points (metadata registration and
   * direct content upload) so neither can bypass it. Scoped to the workspace
   * capability, so it applies on every plan; a clinic with no plan to meter
   * (free mode, trial, grant without a subscription) passes.
   */
  private async assertTrainingFileQuota(
    tenantId: string,
    incomingSize: number,
  ): Promise<void> {
    await this.usage.assertResourceWithinLimit(
      tenantId,
      'trainingFiles',
      await this.usedBytes(tenantId),
      incomingSize,
    );
  }

  /**
   * SUB-14: saves a source whose size grows by `delta` bytes, with the byte cap
   * checked UNDER the per-tenant lock in the same transaction as the write — the
   * old "check, then save" let concurrent edits each pass on the same stale total.
   * A write that does not grow the source (delta <= 0) is never refused: shrinking
   * must stay possible for a clinic that is already over its allowance.
   */
  private saveWithQuota(
    tenantId: string,
    file: AiTrainingFile,
    delta: number,
  ): Promise<AiTrainingFile> {
    if (delta <= 0) return this.files.save(file);
    return this.usage.withCountCap(
      tenantId,
      [{ resource: 'trainingFiles' }],
      (manager) => this.usedBytes(tenantId, manager),
      (manager) => manager.getRepository(AiTrainingFile).save(file),
      delta,
    );
  }

  /** Bytes of this tenant's training sources, by the one counting rule the usage dashboards read too. */
  private usedBytes(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<number> {
    return countResource(
      manager ?? this.files.manager,
      tenantId,
      'trainingFiles',
    );
  }

  async upload(
    tenantId: string,
    dto: UploadTrainingFileDto,
  ): Promise<AiTrainingFile> {
    // Agents/models are Admin-managed platform config, invisible to the
    // clinic owner — the upload UI never sends an `agentId`. When one IS
    // supplied (e.g. a direct API caller), it is validated as before;
    // otherwise the tenant's own default agent is resolved server-side (the
    // same fallback AgentRouterService already uses for chat routing), so
    // the file is never left unbound for processing to reject later.
    if (dto.agentId) await this.assertAgent(tenantId, dto.agentId);
    const agentId =
      dto.agentId ?? (await resolveDefaultAgentId(this.agents, tenantId));
    // The key must be one the training-file upload produced (docType `ai_training`), not any other
    // object under the tenant prefix such as a patient document (CR-40).
    this.storage.assertKeyInDocType(dto.fileUrl, tenantId, 'ai_training');
    // SUB-09: the byte quota is measured against what storage really holds, not the
    // `fileSize` the client declared (it could claim 0 for any object it uploaded).
    const size = await this.storage.objectSize(dto.fileUrl, tenantId);
    const file = this.files.create({
      tenant: { id: tenantId } as Tenant,
      agent: agentId ? ({ id: agentId } as AiAgent) : undefined,
      file_name: dto.fileName,
      file_url: dto.fileUrl,
      file_type: dto.fileType,
      file_size: size,
      status: TRAINING_FILE_STATUS.PENDING,
    });
    // `max_training_files`, counted UNDER a per-tenant lock with the insert in the
    // same transaction (BAO-06), so concurrent uploads cannot all pass on the same
    // stale total. (`uploadContent` additionally pre-checks BEFORE it writes to
    // storage, to avoid an orphaned object — this is the authoritative check.)
    return this.usage.withCountCap(
      tenantId,
      [{ resource: 'trainingFiles' }],
      (manager) => this.usedBytes(tenantId, manager),
      (manager) => manager.getRepository(AiTrainingFile).save(file),
      size,
    );
  }

  async uploadContent(
    tenantId: string,
    file: {
      originalname: string;
      mimetype: string;
      size: number;
      buffer: Buffer;
    },
    agentId?: string,
  ): Promise<AiTrainingFile> {
    // Checked here as well as in `upload` below: this path writes the file to
    // private storage FIRST, and a quota refusal after that would leave an
    // orphaned object nothing references. `file.size` here is the REAL
    // multer-reported byte length (unlike `upload()`'s client-supplied
    // `dto.fileSize` on the metadata-registration path).
    await this.assertTrainingFileQuota(tenantId, file.size);
    if (agentId) await this.assertAgent(tenantId, agentId);
    const maxBytes = Number(
      this.config.get('AI_TRAINING_FILE_MAX_BYTES', 10 * 1024 * 1024),
    );
    if (
      !file.buffer?.length ||
      file.size > maxBytes ||
      file.buffer.length > maxBytes
    ) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Training file is empty or exceeds the indexing size limit.',
      });
    }
    const stored = await this.storage.upload(
      {
        tenantId,
        docType: 'ai_training',
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        buffer: file.buffer,
      },
      AI_TRAINING_UPLOAD_POLICY,
    );
    let row: AiTrainingFile;
    try {
      row = await this.upload(tenantId, {
        // The owner's own file name is kept as the source title; the object
        // key stays the server-generated `stored.storageKey`.
        fileName: (file.originalname || stored.filename).slice(0, 255),
        fileUrl: stored.storageKey,
        fileType: MIME_TO_TYPE[file.mimetype] ?? 'TXT',
        // SUB-09: the size of what was stored, as measured by the storage gateway.
        fileSize: stored.size,
        agentId,
      });
    } catch (err) {
      // Quota re-check, agent check or the save failed: no row references the object.
      await this.storage.discardOrphan(stored.storageKey, tenantId);
      throw err;
    }
    this.kick(tenantId, row.id);
    return row;
  }

  // ─────────────────────────── Manual text sources ─────────────────────────── //

  async createText(
    tenantId: string,
    input: { title: string; content: string },
  ): Promise<AiTrainingFile> {
    const content = this.assertTextContent(input.content);
    const size = Buffer.byteLength(content, 'utf8');
    const agentId = await resolveDefaultAgentId(this.agents, tenantId);
    const row = this.files.create({
      tenant: { id: tenantId } as Tenant,
      agent: agentId ? ({ id: agentId } as AiAgent) : undefined,
      file_name: input.title.trim().slice(0, 255),
      file_url: '',
      file_type: KNOWLEDGE_SOURCE_TYPE.TEXT,
      file_size: size,
      status: TRAINING_FILE_STATUS.PENDING,
      source_text: this.cipher.seal(content),
    });
    const saved = await this.usage.withCountCap(
      tenantId,
      [{ resource: 'trainingFiles' }],
      (manager) => this.usedBytes(tenantId, manager),
      (manager) => manager.getRepository(AiTrainingFile).save(row),
      size,
    );
    delete saved.source_text;
    this.kick(tenantId, saved.id);
    return saved;
  }

  async getText(
    tenantId: string,
    id: string,
  ): Promise<{ id: string; title: string; content: string }> {
    const file = await this.loadWithText(tenantId, id);
    if (file.file_type !== KNOWLEDGE_SOURCE_TYPE.TEXT) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Only text sources can be read back as text',
      });
    }
    return {
      id: file.id,
      title: file.file_name,
      content: this.cipher.open(file.source_text) ?? '',
    };
  }

  async updateText(
    tenantId: string,
    id: string,
    input: { title?: string; content?: string },
  ): Promise<AiTrainingFile> {
    const file = await this.loadWithText(tenantId, id);
    if (file.file_type !== KNOWLEDGE_SOURCE_TYPE.TEXT) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Only text sources can be edited as text',
      });
    }
    if (file.status === TRAINING_FILE_STATUS.PROCESSING) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This source is being processed. Try again in a moment.',
      });
    }
    if (input.title !== undefined)
      file.file_name = input.title.trim().slice(0, 255);
    let delta = 0;
    if (input.content !== undefined) {
      const content = this.assertTextContent(input.content);
      const size = Buffer.byteLength(content, 'utf8');
      delta = size - Number(file.file_size ?? 0);
      file.source_text = this.cipher.seal(content);
      file.file_size = size;
    }
    file.status = TRAINING_FILE_STATUS.PENDING;
    file.error_code = undefined;
    const saved = await this.saveWithQuota(tenantId, file, delta);
    delete saved.source_text;
    this.kick(tenantId, saved.id);
    return saved;
  }

  // ─────────────────────────── Clinic template source ──────────────────────── //

  /** The tenant's template source row (no body), or null when never saved. */
  async findTemplateSource(tenantId: string): Promise<AiTrainingFile | null> {
    return this.files.findOne({
      where: {
        tenant: { id: tenantId },
        file_type: KNOWLEDGE_SOURCE_TYPE.TEMPLATE,
      },
    });
  }

  async getTemplateAnswers(tenantId: string): Promise<TemplateAnswers> {
    return (await this.readTemplate(tenantId)).answers;
  }

  /** The saved template (either stored version) with what its notes can link to. */
  async getTemplate(
    tenantId: string,
  ): Promise<StoredTemplate & { catalog: ClinicCatalog }> {
    const catalog = await this.discovery.catalogNames(tenantId);
    return { ...(await this.readTemplate(tenantId, catalog)), catalog };
  }

  /** The decrypted body of the clinic's template, or empty when never saved. */
  private async openTemplateBody(tenantId: string): Promise<string> {
    const row = await this.files
      .createQueryBuilder('f')
      .addSelect('f.source_text')
      .innerJoin('f.tenant', 't')
      .where('t.id = :tenantId', { tenantId })
      .andWhere('f.file_type = :type', { type: KNOWLEDGE_SOURCE_TYPE.TEMPLATE })
      .getOne();
    return this.cipher.open(row?.source_text) ?? '';
  }

  /** A version 1 body needs the live records to link its carried-over notes. */
  private async readTemplate(
    tenantId: string,
    catalog?: ClinicCatalog,
  ): Promise<StoredTemplate> {
    const body = await this.openTemplateBody(tenantId);
    const stored = readStoredTemplate(body, catalog);
    if (stored.version === 2 || catalog) return stored;
    return readStoredTemplate(
      body,
      await this.discovery.catalogNames(tenantId),
    );
  }

  /** The documents the template contributes to the index right now. */
  private async renderTemplate(
    tenantId: string,
    answers: TemplateAnswers,
  ): Promise<string[]> {
    return renderTemplateDocuments(
      answers,
      hasLinkedNotes(answers)
        ? await this.discovery.catalogNames(tenantId)
        : EMPTY_CATALOG,
    );
  }

  /**
   * Re-indexes the template when what it renders to is no longer what is
   * indexed: a linked service or doctor was renamed, deactivated, removed or
   * offered again. Nothing is written or embedded unless the text differs, so it
   * is safe to call on any catalog change, repeatedly and from several replicas
   * (`claim` lets one caller process). A PENDING run whose kick was lost is run
   * here too. FAILED waits for the owner's retry, parked rows for AI.
   */
  async refreshTemplate(tenantId: string): Promise<boolean> {
    if (!this.autoProcess()) return false;
    const row = await this.findTemplateSource(tenantId);
    if (!row) return false;
    if (row.status === TRAINING_FILE_STATUS.PENDING) {
      if (row.error_code === KNOWLEDGE_AWAITING_PLAN_CODE) return false;
    } else if (
      row.status !== TRAINING_FILE_STATUS.INDEXED ||
      !(await this.markOutdated(tenantId, row))
    ) {
      return false;
    }
    try {
      await this.process(tenantId, row.id);
    } catch {
      // Recorded on the row (FAILED + code, retryable), or claimed elsewhere.
      return false;
    }
    return true;
  }

  /** INDEXED → PENDING, only if the indexed text is out of date. */
  private async markOutdated(
    tenantId: string,
    row: AiTrainingFile,
  ): Promise<boolean> {
    const stored = readStoredTemplate(await this.openTemplateBody(tenantId));
    // A version 1 body is re-indexed when saved or by the upgrade script, not
    // as a side effect of an unrelated catalog edit.
    if (stored.version !== 2 || !hasLinkedNotes(stored.answers)) return false;
    const { docs } = sanitizeDocuments(
      await this.renderTemplate(tenantId, stored.answers),
    );
    if (hashDocuments(docs) === row.content_hash) return false;
    const result: unknown = await this.dataSource.query(
      `UPDATE ai_training_files
          SET status = $3, error_code = NULL, updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND status = $4
        RETURNING id`,
      [
        row.id,
        tenantId,
        TRAINING_FILE_STATUS.PENDING,
        TRAINING_FILE_STATUS.INDEXED,
      ],
    );
    return returnedRows(result) > 0;
  }

  /**
   * Worker sweep: the backstop for changes that announce no event (schedules,
   * branches, categories, a doctor's account name) and for lost background runs.
   */
  async refreshStaleTemplates(): Promise<{
    scanned: number;
    refreshed: number;
  }> {
    if (!this.autoProcess()) return { scanned: 0, refreshed: 0 };
    const file_type = KNOWLEDGE_SOURCE_TYPE.TEMPLATE;
    const rows = await this.files.find({
      where: [
        { file_type, status: TRAINING_FILE_STATUS.INDEXED },
        { file_type, status: TRAINING_FILE_STATUS.PENDING },
      ],
      relations: { tenant: true },
    });
    let refreshed = 0;
    for (const row of rows) {
      const tenantId = row.tenant?.id;
      if (!tenantId) continue;
      try {
        if (await this.refreshTemplate(tenantId)) refreshed += 1;
      } catch (err) {
        // One clinic's bad row must not stop the others; the next sweep retries.
        this.logger.warn(
          `Template refresh failed tenant=${tenantId}: ${(err as Error).message}`,
        );
      }
    }
    return { scanned: rows.length, refreshed };
  }

  /** A change that landed while the template was processing is picked up now. */
  private recheckTemplate(tenantId: string, file: AiTrainingFile): void {
    if (
      !this.autoProcess() ||
      file.file_type !== KNOWLEDGE_SOURCE_TYPE.TEMPLATE ||
      file.status !== TRAINING_FILE_STATUS.INDEXED
    )
      return;
    setImmediate(() => {
      this.refreshTemplate(tenantId).catch(() => undefined);
    });
  }

  /**
   * Validates, encrypts and stores the answers, then re-processes the template.
   * What an upgrade kept from version 1 is preserved unless the owner asks to
   * clear it.
   */
  async saveTemplate(
    tenantId: string,
    answers: unknown,
    options: { clearLegacy?: boolean } = {},
  ): Promise<AiTrainingFile> {
    const normalized = normalizeTemplateAnswers(answers);
    // The byte quota meters what the owner maintains, not the retained legacy
    // copy, so upgrading a template can never push a clinic over its allowance.
    const size = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
    const existing = await this.findTemplateSource(tenantId);
    if (existing?.status === TRAINING_FILE_STATUS.PROCESSING) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The template is being processed. Try again in a moment.',
      });
    }
    const delta = size - Number(existing?.file_size ?? 0);
    const legacy =
      existing && !options.clearLegacy
        ? readStoredTemplate(await this.openTemplateBody(tenantId)).legacy
        : {};
    const body = serializeStoredTemplate(normalized, legacy);

    let saved: AiTrainingFile;
    if (existing) {
      existing.source_text = this.cipher.seal(body);
      existing.file_size = size;
      existing.status = TRAINING_FILE_STATUS.PENDING;
      existing.error_code = undefined;
      saved = await this.saveWithQuota(tenantId, existing, delta);
    } else {
      const agentId = await resolveDefaultAgentId(this.agents, tenantId);
      try {
        saved = await this.saveWithQuota(
          tenantId,
          this.files.create({
            tenant: { id: tenantId } as Tenant,
            agent: agentId ? ({ id: agentId } as AiAgent) : undefined,
            file_name: 'Clinic knowledge template',
            file_url: '',
            file_type: KNOWLEDGE_SOURCE_TYPE.TEMPLATE,
            file_size: size,
            status: TRAINING_FILE_STATUS.PENDING,
            source_text: this.cipher.seal(body),
          }),
          delta,
        );
      } catch (err) {
        // Two first saves raced; the partial unique index kept one row.
        if ((err as { code?: string }).code !== '23505') throw err;
        return this.saveTemplate(tenantId, normalized, options);
      }
    }
    delete saved.source_text;
    this.kick(tenantId, saved.id);
    return saved;
  }

  private assertTextContent(content: string): string {
    const text = String(content ?? '').trim();
    if (!text) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Content is required',
      });
    }
    if (text.length > MAX_KNOWLEDGE_TEXT_CHARS) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Content is limited to ${MAX_KNOWLEDGE_TEXT_CHARS} characters`,
      });
    }
    return text;
  }

  private async loadWithText(
    tenantId: string,
    id: string,
  ): Promise<AiTrainingFile> {
    const file = await this.files
      .createQueryBuilder('f')
      .addSelect('f.source_text')
      .leftJoinAndSelect('f.agent', 'agent')
      .innerJoin('f.tenant', 't')
      .where('f.id = :id', { id })
      .andWhere('t.id = :tenantId', { tenantId })
      .getOne();
    if (!file) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Training file not found',
      });
    }
    return file;
  }

  async findAll(tenantId: string, filter: TrainingFileFilterDto) {
    const where: FindOptionsWhere<AiTrainingFile> = {
      tenant: { id: tenantId },
    };
    if (filter.agentId) where.agent = { id: filter.agentId };
    if (filter.status) where.status = filter.status;

    const [data, total] = await this.files.findAndCount({
      where,
      relations: { agent: true },
      order: { created_at: 'DESC' },
      skip: (filter.page - 1) * filter.limit,
      take: filter.limit,
    });
    return { data, total, page: filter.page, limit: filter.limit };
  }

  async findOne(tenantId: string, id: string): Promise<AiTrainingFile> {
    const file = await this.files.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: { agent: true },
    });
    if (!file)
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Training file not found',
      });
    return file;
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateTrainingFileDto,
  ): Promise<AiTrainingFile> {
    const file = await this.findOne(tenantId, id);
    if (dto.fileName !== undefined) file.file_name = dto.fileName;
    return this.files.save(file);
  }

  /**
   * Atomically moves a source PENDING/FAILED → PROCESSING. Exactly one caller
   * wins, so an automatic background run and an owner's "Retry" can never
   * process (and bill) the same source twice.
   */
  private async claim(tenantId: string, id: string): Promise<boolean> {
    const rows: unknown = await this.dataSource.query(
      `UPDATE ai_training_files
          SET status = $3, error_code = NULL, processing_started_at = now(),
              indexed_at = NULL, attempts = attempts + 1, updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND status IN ($4, $5)
        RETURNING id`,
      [
        id,
        tenantId,
        TRAINING_FILE_STATUS.PROCESSING,
        TRAINING_FILE_STATUS.PENDING,
        TRAINING_FILE_STATUS.FAILED,
      ],
    );
    return returnedRows(rows) > 0;
  }

  /** Reads a source's text: decrypted inline body, or the private file extracted in a worker. */
  private async loadSourceDocuments(
    tenantId: string,
    file: AiTrainingFile,
    type: string,
  ): Promise<string | string[]> {
    if (type === KNOWLEDGE_SOURCE_TYPE.TEMPLATE) {
      // One per clinic, so it is read by tenant.
      const { answers } = await this.readTemplate(tenantId);
      return this.renderTemplate(tenantId, answers);
    }
    if (type === KNOWLEDGE_SOURCE_TYPE.TEXT) {
      const withText = await this.loadWithText(tenantId, file.id);
      const body = this.cipher.open(withText.source_text) ?? '';
      // The title travels with every chunk so a cut chunk still says what it is.
      return `${file.file_name}\n${body}`;
    }
    if (/^https?:\/\//i.test(file.file_url)) {
      throw new KnowledgeExtractionError(
        'UNSUPPORTED_EXTRACTOR',
        'Training files must use a tenant-owned private storage key.',
      );
    }
    const maxBytes = Number(
      this.config.get('AI_TRAINING_FILE_MAX_BYTES', 10 * 1024 * 1024),
    );
    const buffer = await this.storage.downloadObject(
      file.file_url,
      tenantId,
      maxBytes,
    );
    const text = await this.extraction.extract(buffer, type as ExtractableType);
    return `${file.file_name}\n${text}`;
  }

  /** May this clinic spend AI work (embedding) right now? */
  async isAssistantEntitled(tenantId: string): Promise<boolean> {
    const decision = await this.access.resolve(
      tenantId,
      FeatureKey.AI_ASSISTANT,
    );
    return (
      decision.allowed ||
      !this.access.shouldBlock(decision, {
        surface: 'service',
        detail: 'AiTrainingFileService.isAssistantEntitled',
      })
    );
  }

  /**
   * Parks a source for a clinic without AI. Chunks of an earlier version are
   * removed first, so text the owner has since edited out can never be retrieved
   * if AI is enabled before the re-index finishes.
   */
  private async parkForPlan(
    tenantId: string,
    id: string,
  ): Promise<AiTrainingFile> {
    await this.ingestion.cleanupSource(tenantId, id);
    await this.dataSource.query(
      `UPDATE ai_training_files
          SET status = $3, error_code = $4, chunk_count = 0, content_hash = NULL,
              indexed_at = NULL, updated_at = now()
        WHERE id = $1 AND "tenantId" = $2 AND status IN ($3, $5)`,
      [
        id,
        tenantId,
        TRAINING_FILE_STATUS.PENDING,
        KNOWLEDGE_AWAITING_PLAN_CODE,
        TRAINING_FILE_STATUS.FAILED,
      ],
    );
    return this.findOne(tenantId, id);
  }

  /**
   * Indexes the sources that were parked while the clinic had no AI, one at a
   * time. Safe to call repeatedly and from several replicas: `claim` lets exactly
   * one caller process each source. Returns how many were processed.
   *
   * With nothing parked it reads no access decision, so it leaves the access
   * cache as it found it. `accessChanged` drops the cached decision before the
   * check, for a caller reacting to a change of plan.
   */
  async resumeAwaitingPlan(
    tenantId: string,
    options: { accessChanged?: boolean } = {},
  ): Promise<number> {
    if (!this.autoProcess() || this.resuming.has(tenantId)) return 0;
    this.resuming.add(tenantId);
    try {
      const parked = await this.files.find({
        where: {
          tenant: { id: tenantId },
          status: TRAINING_FILE_STATUS.PENDING,
          error_code: KNOWLEDGE_AWAITING_PLAN_CODE,
        },
        select: { id: true },
        order: { created_at: 'ASC' },
      });
      if (parked.length === 0) return 0;
      if (options.accessChanged) this.access.invalidate(tenantId);
      if (!(await this.isAssistantEntitled(tenantId))) return 0;
      let resumed = 0;
      for (const { id } of parked) {
        try {
          await this.process(tenantId, id);
          resumed += 1;
        } catch {
          // Already recorded on the row (FAILED + code, retryable), or another
          // replica claimed it first.
        }
      }
      return resumed;
    } finally {
      this.resuming.delete(tenantId);
    }
  }

  /** Physical PENDING/FAILED → PROCESSING → INDEXED/FAILED transition. */
  async process(tenantId: string, id: string): Promise<AiTrainingFile> {
    const file = await this.runProcessing(tenantId, id);
    this.recheckTemplate(tenantId, file);
    return file;
  }

  private async runProcessing(
    tenantId: string,
    id: string,
  ): Promise<AiTrainingFile> {
    let file = await this.findOne(tenantId, id);
    if (file.status === TRAINING_FILE_STATUS.INDEXED) return file;
    // A run already in flight is left to finish (the claim below refuses it).
    if (
      file.status !== TRAINING_FILE_STATUS.PROCESSING &&
      !(await this.isAssistantEntitled(tenantId))
    ) {
      return this.parkForPlan(tenantId, id);
    }
    if (!(await this.claim(tenantId, id))) {
      file = await this.findOne(tenantId, id);
      if (file.status === TRAINING_FILE_STATUS.INDEXED) return file;
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'Training file is already processing',
      });
    }
    file = await this.findOne(tenantId, id);

    try {
      const type = this.detectType(file);
      if (!(type in KNOWLEDGE_SOURCE_TYPE)) {
        return this.fail(
          file,
          'UNSUPPORTED_EXTRACTOR',
          `No text extractor is configured for ${type}.`,
        );
      }
      let raw: string | string[];
      try {
        raw = await this.loadSourceDocuments(tenantId, file, type);
      } catch (err) {
        if (err instanceof KnowledgeExtractionError) {
          return this.fail(file, err.code, err.message);
        }
        throw err;
      }

      // Clean + screen every document (template sections individually).
      const { docs, removedLines } = sanitizeDocuments(raw);
      file.removed_lines = removedLines;

      if (docs.length === 0) {
        if (type === KNOWLEDGE_SOURCE_TYPE.TEMPLATE) {
          // An emptied template is valid: it simply contributes nothing.
          await this.ingestion.cleanupSource(tenantId, file.id);
          file.status = TRAINING_FILE_STATUS.INDEXED;
          file.error_code = undefined;
          file.chunk_count = 0;
          // A value, not undefined: `save` would keep the previous hash.
          file.content_hash = hashDocuments(docs);
          file.indexed_at = new Date();
          return this.files.save(file);
        }
        return this.fail(
          file,
          'NO_INDEXABLE_CONTENT',
          'The source did not contain any readable text.',
        );
      }
      const input: string | string[] = Array.isArray(raw) ? docs : docs[0];
      const contentHash = hashDocuments(docs);

      // Decide the route via the execution policy. Large sources use the async
      // BATCH route when enabled; small ones index synchronously. When batch is
      // DISABLED the policy applies the per-feature safe behavior — it will NOT
      // silently fan a very large file out synchronously (that FAILS with a clear
      // error rather than risking a huge single request / unexpected cost).
      const chunkCount = docs.reduce(
        (n, d) =>
          n + splitIntoChunks(d, { maxTokens: 500, overlapTokens: 60 }).length,
        0,
      );
      const canBatch =
        this.batch.isConfigured() && this.ingestion.canStoreEmbeddings();
      const decision = this.policy.resolveEmbeddingExecution(
        AI_FEATURE.FILE_INDEXING,
        chunkCount,
      );

      if (decision.action === 'FAIL' || decision.action === 'DEFER') {
        return this.fail(
          file,
          'BATCH_REQUIRED_DISABLED',
          'This source is too large to index synchronously and the batch execution mode is disabled. ' +
            'Enable AI_BATCH_ENABLED to index large files.',
        );
      }

      if (decision.mode === AI_EXECUTION_MODE.BATCH && canBatch) {
        const prepared = await this.ingestion.prepareBatchDocument(
          tenantId,
          file.agent?.id ?? null,
          input,
          file.id,
        );
        if (prepared.chunks <= 0) {
          return this.fail(
            file,
            'NO_INDEXABLE_CONTENT',
            'The source did not contain indexable text.',
          );
        }
        file.content_hash = contentHash;
        file.chunk_count = prepared.chunks;
        if (prepared.pending.length === 0) {
          // Every chunk reused an existing vector — nothing to embed; index now.
          file.status = TRAINING_FILE_STATUS.INDEXED;
          file.error_code = undefined;
          file.indexed_at = new Date();
          return this.files.save(file);
        }
        // Persist PROCESSING BEFORE submitting so a crash during submission leaves
        // the file recoverable by reconcileProcessing (never stuck, never early-INDEXED).
        await this.files.save(file);
        try {
          await this.batch.submitEmbeddingBatch({
            tenantId,
            feature: AI_FEATURE.FILE_INDEXING,
            agentId: file.agent?.id ?? null,
            items: prepared.pending.map((p) => ({ targetRef: p.kbId })),
            idempotencyKey: `training:${tenantId}:${file.id}:${contentHash}`,
            sourceType: 'training_file',
            sourceId: file.id,
          });
        } catch (err) {
          // A transient submission failure does NOT fail the file — the batch
          // submission reconciler retries. The file stays PROCESSING.
          this.logger.warn(
            `Batch submission deferred to reconciler tenant=${tenantId} file=${file.id}: ${(err as Error).message}`,
          );
        }
        return file;
      }

      // STANDARD synchronous indexing (small source, or batch unavailable & small).
      const result = await this.ingestion.ingestDocument(
        tenantId,
        file.agent?.id ?? null,
        input,
        file.id,
        { requireEmbedding: true },
      );
      if (result.chunks + result.deduplicated <= 0) {
        return this.fail(
          file,
          'NO_INDEXABLE_CONTENT',
          'The source did not contain indexable text.',
        );
      }
      file.status = TRAINING_FILE_STATUS.INDEXED;
      file.error_code = undefined;
      file.chunk_count = result.chunks;
      file.content_hash = contentHash;
      file.indexed_at = new Date();
      return this.files.save(file);
    } catch (err) {
      if (
        err instanceof AppError &&
        file.status === TRAINING_FILE_STATUS.FAILED
      )
        throw err;
      await this.ingestion
        .cleanupSource(tenantId, file.id)
        .catch(() => undefined);
      // A provider outage (auth, quota, network, timeout) is retryable and is
      // reported as such; the provider's own message is never stored or shown.
      const providerError =
        typeof (err as { status?: unknown }).status === 'number' ||
        /^(APIError|APIConnection|RateLimit|Authentication|PermissionDenied|InternalServer)/.test(
          (err as Error).constructor?.name ?? '',
        );
      const code =
        (err as Error).message === 'AI_EMBEDDING_UNAVAILABLE' || providerError
          ? 'EMBEDDING_UNAVAILABLE'
          : (err as Error).message === 'AI_EMBEDDING_INCOMPLETE'
            ? 'EMBEDDING_INCOMPLETE'
            : 'INDEXING_FAILED';
      // The code only — never the source text or a provider payload.
      this.logger.warn(
        `Training indexing failed tenant=${tenantId} file=${file.id} code=${code}`,
      );
      return this.fail(file, code, 'Training file indexing failed.');
    }
  }

  /** Reprocess a FAILED file (architecture seam). */
  async reprocess(tenantId: string, id: string): Promise<AiTrainingFile> {
    const file = await this.findOne(tenantId, id);
    if (file.status !== TRAINING_FILE_STATUS.FAILED) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: `Only failed files can be reprocessed (current: "${file.status}")`,
      });
    }
    return this.process(tenantId, id);
  }

  /**
   * Fast-path finalizer: the in-process completion event just TRIGGERS a
   * finalize; the decision is made from the DATABASE (the batch job row), never
   * from the event payload. So if the event is missed (crash/restart) the
   * periodic reconciler (`reconcileProcessing`) finalizes from the same DB state.
   */
  @OnEvent(AiBatchCompletedEvent.eventName)
  async onBatchCompleted(event: AiBatchCompletedEvent): Promise<void> {
    if (event.sourceType !== 'training_file' || !event.sourceId) return;
    await this.finalizeIndexing(event.tenantId, event.sourceId);
  }

  /**
   * DB-sourced, idempotent finalize for one training file. Reads the file's batch
   * job from the database (source of truth) and:
   *  - INDEXED only when the batch is COMPLETED, no request failed, and NO chunk
   *    is left unembedded — never earlier.
   *  - Otherwise FAILED with the partial index deleted (partial-failure policy).
   * Guarded by `status === PROCESSING`, so concurrent/repeated calls are no-ops.
   */
  async finalizeIndexing(tenantId: string, fileId: string): Promise<void> {
    const file = await this.files.findOne({
      where: { id: fileId, tenant: { id: tenantId } },
    });
    if (!file || file.status !== TRAINING_FILE_STATUS.PROCESSING) return;

    const job = await this.batchJobs.findOne({
      where: {
        tenant_id: tenantId,
        source_type: 'training_file',
        source_id: fileId,
      },
      order: { created_at: 'DESC' },
    });
    // No job yet (submission still in flight) or batch not terminal → revisit later.
    if (!job || !isTerminalBatchStatus(job.status as never)) return;

    const unembedded = await this.ingestion.countUnembeddedChunks(
      tenantId,
      fileId,
    );
    const fullySucceeded =
      job.status === 'COMPLETED' &&
      job.failed_requests === 0 &&
      unembedded === 0;

    if (fullySucceeded) {
      file.status = TRAINING_FILE_STATUS.INDEXED;
      file.error_code = undefined;
      file.indexed_at = new Date();
      await this.files.save(file);
      this.recheckTemplate(tenantId, file);
      return;
    }

    // Partial-failure policy: fail the whole file and delete the partial index.
    await this.ingestion.cleanupSource(tenantId, fileId).catch(() => undefined);
    file.status = TRAINING_FILE_STATUS.FAILED;
    file.error_code =
      job.status === 'COMPLETED'
        ? 'EMBEDDING_INCOMPLETE'
        : `BATCH_${job.status}`;
    file.chunk_count = 0;
    file.indexed_at = undefined;
    await this.files.save(file);
    this.logger.warn(
      `Batch indexing finalized as FAILED tenant=${tenantId} file=${fileId} batch_status=${job.status}`,
    );
  }

  /**
   * Reconciliation sweep (worker): finalize any file stuck in PROCESSING whose
   * batch job has since reached a terminal state. This is the durable backstop
   * that makes the DB — not the in-process event — the source of truth, so a
   * crash between "all embeddings saved" and "event handled" cannot leave a file
   * PROCESSING forever.
   */
  async reconcileProcessing(
    limit = 50,
  ): Promise<{ scanned: number; finalized: number }> {
    const graceMin = Number(
      this.config.get('AI_TRAINING_FINALIZE_GRACE_MINUTES', 1),
    );
    const files = await this.files.find({
      where: { status: TRAINING_FILE_STATUS.PROCESSING },
      relations: { tenant: true },
      order: { processing_started_at: 'ASC' },
      take: limit,
    });
    let finalized = 0;
    const staleMin = Number(
      this.config.get('AI_KNOWLEDGE_STALE_PROCESSING_MINUTES', 15),
    );
    for (const file of files) {
      // Give the synchronous path a moment before the reconciler intervenes.
      if (
        file.processing_started_at &&
        Date.now() - new Date(file.processing_started_at).getTime() <
          graceMin * 60_000
      )
        continue;
      const tenantId = file.tenant?.id;
      if (!tenantId) continue;
      await this.finalizeIndexing(tenantId, file.id);
      await this.failIfInterrupted(tenantId, file.id, staleMin);
      const after = await this.files.findOne({
        where: { id: file.id },
        select: { id: true, status: true },
      });
      if (after && after.status !== TRAINING_FILE_STATUS.PROCESSING)
        finalized += 1;
    }
    return { scanned: files.length, finalized };
  }

  /**
   * A synchronous run (no batch job) still PROCESSING long after it started was
   * interrupted (process restart, deploy). Fail it with a retryable code and
   * drop any partial index so it never sits in "Processing" forever.
   */
  private async failIfInterrupted(
    tenantId: string,
    fileId: string,
    staleMinutes: number,
  ): Promise<void> {
    const file = await this.files.findOne({
      where: { id: fileId, tenant: { id: tenantId } },
    });
    if (!file || file.status !== TRAINING_FILE_STATUS.PROCESSING) return;
    if (
      !file.processing_started_at ||
      Date.now() - new Date(file.processing_started_at).getTime() <
        staleMinutes * 60_000
    )
      return;
    const job = await this.batchJobs.findOne({
      where: {
        tenant_id: tenantId,
        source_type: 'training_file',
        source_id: fileId,
      },
    });
    if (job) return;
    await this.ingestion.cleanupSource(tenantId, fileId).catch(() => undefined);
    file.status = TRAINING_FILE_STATUS.FAILED;
    file.error_code = 'PROCESSING_INTERRUPTED';
    file.chunk_count = 0;
    file.indexed_at = undefined;
    await this.files.save(file);
  }

  /**
   * Deletes a source and EVERY copy of its knowledge, in this order: chunks +
   * their vectors (one transaction), the original object in private storage
   * (versions included, see StorageService.deleteObject), then the row itself —
   * which also drops the encrypted inline body. Nothing is soft-deleted.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    const file = await this.findOne(tenantId, id);
    await this.ingestion.cleanupSource(tenantId, id);
    if (
      !this.isInline(file) &&
      file.file_url &&
      !/^https?:\/\//i.test(file.file_url)
    ) {
      await this.storage.deleteObject(file.file_url, tenantId);
    }
    await this.files.remove(file);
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

  private detectType(file: AiTrainingFile): string {
    if (file.file_type) return file.file_type.toUpperCase();
    const ext = file.file_name.split('.').pop()?.toUpperCase();
    return ext === 'MARKDOWN' ? 'MD' : (ext ?? 'UNKNOWN');
  }

  private async fail(
    file: AiTrainingFile,
    code: string,
    message: string,
  ): Promise<AiTrainingFile> {
    file.status = TRAINING_FILE_STATUS.FAILED;
    file.error_code = code;
    file.indexed_at = undefined;
    file.chunk_count = 0;
    await this.files.save(file);
    throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, { message });
  }
}
