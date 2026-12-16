import { Logger, Optional } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import {
  EXTENDED_LOCK_DURATION_MS,
  JOB,
  QUEUE,
  workerConcurrency,
} from '../../queue/queue.constants';
import { AiBatchService } from '../../modules/ai/batch/ai-batch.service';
import { AiTrainingFileService } from '../../modules/ai/ai-training-file.service';
import { AiMemoryService } from '../../modules/ai-memory/ai-memory.service';
import { AiToolCallRetentionService } from '../../modules/ai/tools/ai-tool-call-retention.service';
import { AiQuotaReservationService } from '../../modules/ai/execution/ai-quota-reservation.service';

/**
 * Consumes the `ai` queue: platform-wide maintenance sweeps only (memory expiry,
 * tool-call retention, quota-reservation recovery, batch polling).
 *
 * It runs no conversation turns. The `ai.execute` job that used to call the AI
 * engine from here had no producer and was removed (owner decision D2,
 * architecture audit X-01): every AI turn enters through
 * `AiOrchestratorService`. An unknown job name now fails instead of being
 * treated as a turn.
 */
@Processor(QUEUE.AI, {
  concurrency: workerConcurrency(),
  lockDuration: EXTENDED_LOCK_DURATION_MS,
})
export class AiProcessor extends WorkerHost {
  private readonly logger = new Logger('AiProcessor');

  constructor(
    private readonly memory: AiMemoryService,
    private readonly batch: AiBatchService,
    private readonly trainingFiles: AiTrainingFileService,
    private readonly retention: AiToolCallRetentionService,
    @Optional() private readonly reservations?: AiQuotaReservationService,
  ) {
    super();
  }

  async process(job: Job) {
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

    // AI-token reservation recovery (platform-wide sweep, tenantId null):
    // settle reservations whose turn died, then drop settled rows past retention.
    if (job.name === JOB.AI_QUOTA_RESERVATION_RECOVERY) {
      if (!this.reservations)
        return { skipped: 'reservation service unavailable' };
      const result = await this.reservations.recoverStale();
      const purged = await this.reservations.purgeSettled();
      return { ...result, purged };
    }

    // Batch poll sweep (platform-wide): poll live OpenAI batches and process any
    // that reached a terminal state. No-op when batch is unconfigured.
    if (job.name === JOB.AI_BATCH_POLL) {
      const result = await this.batch.sweep();
      // Durable backstop: finalize any training file stuck in PROCESSING whose
      // batch has since reached a terminal state (DB is the source of truth).
      const reconciled = await this.trainingFiles.reconcileProcessing();
      // Same sweep: knowledge notes about services/doctors that have changed.
      const templates = await this.trainingFiles.refreshStaleTemplates();
      if (
        result.polled > 0 ||
        reconciled.finalized > 0 ||
        templates.refreshed > 0
      ) {
        this.logger.log(
          `ai.batchPoll polled=${result.polled} finalized=${result.finalized} filesReconciled=${reconciled.finalized} templatesRefreshed=${templates.refreshed}`,
        );
      }
      return {
        ...result,
        filesReconciled: reconciled.finalized,
        templatesRefreshed: templates.refreshed,
      };
    }

    throw new UnrecoverableError(`ai queue: unknown job "${job.name}"`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.message}`,
    );
  }
}
