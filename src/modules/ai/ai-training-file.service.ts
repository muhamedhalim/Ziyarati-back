import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, FindOptionsWhere, Repository } from 'typeorm';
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
import { TRAINING_FILE_STATUS } from './ai.constants';
import { AiKnowledgeIngestionService } from './ingestion/ai-knowledge-ingestion.service';
import { splitIntoChunks } from './ingestion/text-splitter';
import { AiBatchService } from './batch/ai-batch.service';
import { resolveDefaultAgentId } from './default-agent.util';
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
<<<<<<< HEAD
=======
import { KnowledgeContentCipher } from './knowledge/knowledge-content-cipher.service';
import { KnowledgeExtractionService } from './knowledge/knowledge-extraction.service';
import {
  KnowledgeExtractionError,
  type ExtractableType,
} from './knowledge/knowledge-extraction';
import { sanitizeKnowledgeText } from './knowledge/knowledge-sanitizer';
import {
  normalizeTemplateAnswers,
  renderTemplateDocuments,
  type TemplateAnswers,
} from './knowledge/clinic-knowledge-template';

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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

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
<<<<<<< HEAD
  ) {}

=======
    private readonly cipher: KnowledgeContentCipher,
    private readonly extraction: KnowledgeExtractionService,
    private readonly dataSource: DataSource,
  ) {}

  private isInline(file: AiTrainingFile): boolean {
    return INLINE_TYPES.has((file.file_type ?? '').toUpperCase());
  }

  /**
   * Starts processing without holding the request open. Errors are already
   * recorded on the row by `process()` (FAILED + error_code); a crash mid-way
   * is recovered by `reconcileProcessing` (PROCESSING_INTERRUPTED → retry).
   */
  private kick(tenantId: string, id: string): void {
    if (String(this.config.get('AI_KNOWLEDGE_AUTO_PROCESS', 'true')) === 'false') {
      return;
    }
    setImmediate(() => {
      this.process(tenantId, id).catch(() => undefined);
    });
  }

>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  /**
   * `max_training_files` — a real plan cap on a deliberate clinic upload,
   * denominated in BYTES (Pricing Catalog: "AI training files" is priced per
   * GB). Shared by both upload entry points (metadata registration and
   * direct content upload) so neither can bypass it. Scoped to AI_ASSISTANT,
   * so a tenant on a super-admin AI grant has no plan cap and passes.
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

  /** Sum of `file_size` across this tenant's training files — mirrors `FileUploadService.usedBytes`. */
<<<<<<< HEAD
  private async usedBytes(tenantId: string): Promise<number> {
    const row = await this.files
=======
  private async usedBytes(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<number> {
    const repo = manager ? manager.getRepository(AiTrainingFile) : this.files;
    const row = await repo
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      .createQueryBuilder('f')
      .innerJoin('f.tenant', 't')
      .where('t.id = :tenantId', { tenantId })
      .select('COALESCE(SUM(f.file_size), 0)', 'bytes')
      .getRawOne<{ bytes: string }>();
    return Number(row?.bytes ?? 0);
  }

  async upload(
    tenantId: string,
    dto: UploadTrainingFileDto,
  ): Promise<AiTrainingFile> {
    const size = dto.fileSize ?? 0;
<<<<<<< HEAD
    await this.assertTrainingFileQuota(tenantId, size);
=======
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    // Agents/models are Admin-managed platform config, invisible to the
    // clinic owner — the upload UI never sends an `agentId`. When one IS
    // supplied (e.g. a direct API caller), it is validated as before;
    // otherwise the tenant's own default agent is resolved server-side (the
    // same fallback AgentRouterService already uses for chat routing), so
    // the file is never left unbound for processing to reject later.
    if (dto.agentId) await this.assertAgent(tenantId, dto.agentId);
    const agentId =
      dto.agentId ?? (await resolveDefaultAgentId(this.agents, tenantId));
<<<<<<< HEAD
    this.storage.assertKeyBelongsToTenant(dto.fileUrl, tenantId);
=======
    // The key must be one the training-file upload produced (docType `ai_training`), not any other
    // object under the tenant prefix such as a patient document (CR-40).
    this.storage.assertKeyInDocType(dto.fileUrl, tenantId, 'ai_training');
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
    return this.upload(tenantId, {
      fileName: stored.filename,
      fileUrl: stored.storageKey,
      fileType: file.mimetype === 'text/markdown' ? 'MD' : 'TXT',
      fileSize: file.size,
      agentId,
=======
    let row: AiTrainingFile;
    try {
      row = await this.upload(tenantId, {
        // The owner's own file name is kept as the source title; the object
        // key stays the server-generated `stored.storageKey`.
        fileName: (file.originalname || stored.filename).slice(0, 255),
        fileUrl: stored.storageKey,
        fileType: MIME_TO_TYPE[file.mimetype] ?? 'TXT',
        fileSize: file.size,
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
    if (input.title !== undefined) file.file_name = input.title.trim().slice(0, 255);
    if (input.content !== undefined) {
      const content = this.assertTextContent(input.content);
      const size = Buffer.byteLength(content, 'utf8');
      const delta = size - Number(file.file_size ?? 0);
      if (delta > 0) await this.assertTrainingFileQuota(tenantId, delta);
      file.source_text = this.cipher.seal(content);
      file.file_size = size;
    }
    file.status = TRAINING_FILE_STATUS.PENDING;
    file.error_code = undefined;
    const saved = await this.files.save(file);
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    });
  }

  async getTemplateAnswers(tenantId: string): Promise<TemplateAnswers> {
    const row = await this.files
      .createQueryBuilder('f')
      .addSelect('f.source_text')
      .innerJoin('f.tenant', 't')
      .where('t.id = :tenantId', { tenantId })
      .andWhere('f.file_type = :type', { type: KNOWLEDGE_SOURCE_TYPE.TEMPLATE })
      .getOne();
    return this.parseTemplate(row?.source_text);
  }

  /** Validates, encrypts and stores the answers, then re-processes the template. */
  async saveTemplate(tenantId: string, answers: unknown): Promise<AiTrainingFile> {
    const normalized = normalizeTemplateAnswers(answers);
    const body = JSON.stringify(normalized);
    const size = Buffer.byteLength(body, 'utf8');
    const existing = await this.findTemplateSource(tenantId);
    if (existing?.status === TRAINING_FILE_STATUS.PROCESSING) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The template is being processed. Try again in a moment.',
      });
    }
    const delta = size - Number(existing?.file_size ?? 0);
    if (delta > 0) await this.assertTrainingFileQuota(tenantId, delta);

    let saved: AiTrainingFile;
    if (existing) {
      existing.source_text = this.cipher.seal(body);
      existing.file_size = size;
      existing.status = TRAINING_FILE_STATUS.PENDING;
      existing.error_code = undefined;
      saved = await this.files.save(existing);
    } else {
      const agentId = await resolveDefaultAgentId(this.agents, tenantId);
      try {
        saved = await this.files.save(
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
        );
      } catch (err) {
        // Two first saves raced; the partial unique index kept one row.
        if ((err as { code?: string }).code !== '23505') throw err;
        return this.saveTemplate(tenantId, normalized);
      }
    }
    delete saved.source_text;
    this.kick(tenantId, saved.id);
    return saved;
  }

  private parseTemplate(stored: string | null | undefined): TemplateAnswers {
    const json = this.cipher.open(stored);
    if (!json) return {};
    try {
      return normalizeTemplateAnswers(JSON.parse(json));
    } catch {
      return {};
    }
  }

  private assertTextContent(content: string): string {
    const text = String(content ?? '').trim();
    if (!text) {
      throw new AppError(ErrorCode.BAD_REQUEST, { message: 'Content is required' });
    }
    if (text.length > MAX_KNOWLEDGE_TEXT_CHARS) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Content is limited to ${MAX_KNOWLEDGE_TEXT_CHARS} characters`,
      });
    }
    return text;
  }

  private async loadWithText(tenantId: string, id: string): Promise<AiTrainingFile> {
    const file = await this.files
      .createQueryBuilder('f')
      .addSelect('f.source_text')
      .leftJoinAndSelect('f.agent', 'agent')
      .innerJoin('f.tenant', 't')
      .where('f.id = :id', { id })
      .andWhere('t.id = :tenantId', { tenantId })
      .getOne();
    if (!file) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Training file not found' });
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
    // pg returns [rows, count] for UPDATE ... RETURNING through TypeORM.
    const list = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : rows;
    return Array.isArray(list) && list.length > 0;
  }

  /** Reads a source's text: decrypted inline body, or the private file extracted in a worker. */
  private async loadSourceDocuments(
    tenantId: string,
    file: AiTrainingFile,
    type: string,
  ): Promise<string | string[]> {
    if (type === KNOWLEDGE_SOURCE_TYPE.TEXT || type === KNOWLEDGE_SOURCE_TYPE.TEMPLATE) {
      const withText = await this.loadWithText(tenantId, file.id);
      if (type === KNOWLEDGE_SOURCE_TYPE.TEMPLATE) {
        return renderTemplateDocuments(this.parseTemplate(withText.source_text));
      }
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
    const buffer = await this.storage.downloadObject(file.file_url, tenantId, maxBytes);
    const text = await this.extraction.extract(buffer, type as ExtractableType);
    return `${file.file_name}\n${text}`;
  }

  /** Physical PENDING/FAILED → PROCESSING → INDEXED/FAILED transition. */
  async process(tenantId: string, id: string): Promise<AiTrainingFile> {
<<<<<<< HEAD
    const file = await this.findOne(tenantId, id);
    if (file.status === TRAINING_FILE_STATUS.PROCESSING) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'Training file is already processing',
      });
    }
    if (file.status === TRAINING_FILE_STATUS.INDEXED) return file;

    file.status = TRAINING_FILE_STATUS.PROCESSING;
    file.error_code = undefined;
    file.processing_started_at = new Date();
    file.indexed_at = undefined;
    file.attempts = (file.attempts ?? 0) + 1;
    await this.files.save(file);

    try {
      const type = this.detectType(file);
      if (!['TXT', 'MD'].includes(type)) {
=======
    let file = await this.findOne(tenantId, id);
    if (file.status === TRAINING_FILE_STATUS.INDEXED) return file;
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
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        return this.fail(
          file,
          'UNSUPPORTED_EXTRACTOR',
          `No text extractor is configured for ${type}.`,
        );
      }
<<<<<<< HEAD
      if (/^https?:\/\//i.test(file.file_url)) {
        return this.fail(
          file,
          'EXTERNAL_URL_REJECTED',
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
      const text = buffer
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .trim();
      if (!text || text.includes('\uFFFD')) {
        return this.fail(
          file,
          'TEXT_EXTRACTION_FAILED',
          'The file is empty or is not valid UTF-8 text.',
        );
      }
      const contentHash = createHash('sha256')
        .update(text.normalize('NFKC'))
        .digest('hex');
=======
      let raw: string | string[];
      try {
        raw = await this.loadSourceDocuments(tenantId, file, type);
      } catch (err) {
        if (err instanceof KnowledgeExtractionError) {
          return this.fail(file, err.code, err.message);
        }
        throw err;
      }
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4

      // Clean + screen every document (template sections individually).
      let removedLines = 0;
      const docs = (Array.isArray(raw) ? raw : [raw])
        .map((d) => {
          const cleaned = sanitizeKnowledgeText(d);
          removedLines += cleaned.removedLines;
          return cleaned.text;
        })
        .filter((d) => d.length > 0);
      file.removed_lines = removedLines;

      if (docs.length === 0) {
        if (type === KNOWLEDGE_SOURCE_TYPE.TEMPLATE) {
          // An emptied template is valid: it simply contributes nothing.
          await this.ingestion.cleanupSource(tenantId, file.id);
          file.status = TRAINING_FILE_STATUS.INDEXED;
          file.error_code = undefined;
          file.chunk_count = 0;
          file.content_hash = undefined;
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
      const contentHash = createHash('sha256')
        .update(docs.join('\n\u0000\n').normalize('NFKC'))
        .digest('hex');

      // Decide the route via the execution policy. Large sources use the async
      // BATCH route when enabled; small ones index synchronously. When batch is
      // DISABLED the policy applies the per-feature safe behavior — it will NOT
      // silently fan a very large file out synchronously (that FAILS with a clear
      // error rather than risking a huge single request / unexpected cost).
<<<<<<< HEAD
      const chunkCount = splitIntoChunks(text, {
        maxTokens: 500,
        overlapTokens: 60,
      }).length;
=======
      const chunkCount = docs.reduce(
        (n, d) => n + splitIntoChunks(d, { maxTokens: 500, overlapTokens: 60 }).length,
        0,
      );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
          text,
=======
          input,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
          file.id,
        );
        if (prepared.chunks <= 0) {
          return this.fail(
            file,
            'NO_INDEXABLE_CONTENT',
<<<<<<< HEAD
            'The file did not contain indexable text.',
=======
            'The source did not contain indexable text.',
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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

<<<<<<< HEAD
      // STANDARD synchronous indexing (small file, or batch unavailable & small).
      const result = await this.ingestion.ingestDocument(
        tenantId,
        file.agent?.id ?? null,
        text,
=======
      // STANDARD synchronous indexing (small source, or batch unavailable & small).
      const result = await this.ingestion.ingestDocument(
        tenantId,
        file.agent?.id ?? null,
        input,
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
        file.id,
        { requireEmbedding: true },
      );
      if (result.chunks + result.deduplicated <= 0) {
        return this.fail(
          file,
          'NO_INDEXABLE_CONTENT',
<<<<<<< HEAD
          'The file did not contain indexable text.',
=======
          'The source did not contain indexable text.',
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
      const code =
        (err as Error).message === 'AI_EMBEDDING_UNAVAILABLE'
=======
      // A provider outage (auth, quota, network, timeout) is retryable and is
      // reported as such; the provider's own message is never stored or shown.
      const providerError =
        typeof (err as { status?: unknown }).status === 'number' ||
        /^(APIError|APIConnection|RateLimit|Authentication|PermissionDenied|InternalServer)/.test(
          (err as Error).constructor?.name ?? '',
        );
      const code =
        (err as Error).message === 'AI_EMBEDDING_UNAVAILABLE' || providerError
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
          ? 'EMBEDDING_UNAVAILABLE'
          : (err as Error).message === 'AI_EMBEDDING_INCOMPLETE'
            ? 'EMBEDDING_INCOMPLETE'
            : 'INDEXING_FAILED';
<<<<<<< HEAD
=======
      // The code only — never the source text or a provider payload.
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
<<<<<<< HEAD
=======
      await this.failIfInterrupted(tenantId, file.id, staleMin);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
      where: { tenant_id: tenantId, source_type: 'training_file', source_id: fileId },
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
<<<<<<< HEAD
    if (!/^https?:\/\//i.test(file.file_url)) {
=======
    if (
      !this.isInline(file) &&
      file.file_url &&
      !/^https?:\/\//i.test(file.file_url)
    ) {
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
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
