import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

import {
  EXTENDED_LOCK_DURATION_MS,
  JOB,
  QUEUE,
  workerConcurrency,
} from '../../queue/queue.constants';
import { AiExecuteJob } from '../../queue/job-data.interface';
import { runInTenantContext } from '../../queue/tenant-context.runner';
import { validateJobPayload } from '../../queue/job-payload-validator';
<<<<<<< HEAD
=======
import { minimizeCompletedJob } from '../../queue/job-pii-redaction';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import { AiExecutionService } from '../../modules/ai/ai-execution.service';
import { AiBatchService } from '../../modules/ai/batch/ai-batch.service';
import { AiTrainingFileService } from '../../modules/ai/ai-training-file.service';
import { AiMemoryService } from '../../modules/ai-memory/ai-memory.service';
import { AiToolCallRetentionService } from '../../modules/ai/tools/ai-tool-call-retention.service';

/**
 * Consumes the `ai` queue (`ai.execute`). Reuses AiExecutionService.sendMessage —
 * the existing transactional RAG turn (retrieve → assemble → provider → persist +
 * meter usage/cost). Used for ASYNC AI workflows; the interactive chat endpoint
 * stays synchronous (latency-sensitive) and is intentionally not rerouted.
 */
@Processor(QUEUE.AI, {
  concurrency: workerConcurrency(),
  lockDuration: EXTENDED_LOCK_DURATION_MS,
})
export class AiProcessor extends WorkerHost {
  private readonly logger = new Logger('AiProcessor');

  constructor(
    private readonly exec: AiExecutionService,
    private readonly ctx: TenantContextService,
    private readonly memory: AiMemoryService,
    private readonly batch: AiBatchService,
    private readonly trainingFiles: AiTrainingFileService,
    private readonly authz: WorkerAuthorizationService,
    private readonly retention: AiToolCallRetentionService,
  ) {
    super();
  }

  async process(job: Job<AiExecuteJob>) {
    // Long-term memory expiry purge (platform-wide sweep, tenantId null).
    if (job.name === JOB.AI_MEMORY_CLEANUP) {
      const { deleted } = await this.memory.cleanupExpired();
      this.logger.log(`ai.memoryCleanup purged ${deleted} expired memories`);
      return { deleted };
    }

    // AI-008 (FR-029c): attempt-only ai_tool_calls retention purge (platform-
    // wide sweep, tenantId null).
    if (job.name === JOB.AI_TOOL_CALL_RETENTION) {
      const { deleted, cutoff } = await this.retention.purgeExpiredAttempts();
      this.logger.log(
        `ai.toolCallRetention purged ${deleted} attempt-only rows older than ${cutoff}`,
      );
      return { deleted, cutoff };
    }

    // Batch poll sweep (platform-wide): poll live OpenAI batches and process any
    // that reached a terminal state. No-op when batch is unconfigured.
    if (job.name === JOB.AI_BATCH_POLL) {
      const result = await this.batch.sweep();
      // Durable backstop: finalize any training file stuck in PROCESSING whose
      // batch has since reached a terminal state (DB is the source of truth).
      const reconciled = await this.trainingFiles.reconcileProcessing();
      if (result.polled > 0 || reconciled.finalized > 0) {
        this.logger.log(
          `ai.batchPoll polled=${result.polled} finalized=${result.finalized} filesReconciled=${reconciled.finalized}`,
        );
      }
      return { ...result, filesReconciled: reconciled.finalized };
    }

    const data = job.data;
    validateJobPayload(job.name, data);
    this.logger.log(
      `[cid=${data.correlationId ?? '-'}] ${job.name} tenant=${data.tenantId} conv=${data.aiConversationId} attempt=${job.attemptsMade + 1}`,
    );
    return runInTenantContext(this.ctx, this.authz, job.name, data, () =>
      this.exec.sendMessage(
        data.tenantId,
        data.aiConversationId,
        {
          content: data.content,
          idempotencyKey: data.idempotencyKey,
        },
        'BACKGROUND_JOB',
      ),
    );
  }

  /**
   * Residency plan P6: the raw message text of an `ai.execute` job is dropped
   * once the turn has completed (it is persisted on the conversation by
   * `sendMessage`). The sweep jobs on this queue carry no content and are
   * left alone.
   */
  @OnWorkerEvent('completed')
  async onCompleted(job: Job) {
    await minimizeCompletedJob(job, this.logger);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
<<<<<<< HEAD
    this.logger.error(
=======
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.message}`,
    );
  }
}
