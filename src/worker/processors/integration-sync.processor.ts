import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

import {
  EXTENDED_LOCK_DURATION_MS,
  QUEUE,
  workerConcurrency,
} from '../../queue/queue.constants';
import { IntegrationSyncJobData } from '../../queue/job-data.interface';
import { runInTenantContext } from '../../queue/tenant-context.runner';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import { IntegrationSyncService } from '../../modules/integration-platform/sync/integration-sync.service';

/**
 * Consumes `integration.sync` — runs one synchronization pass (pull bounded pages
 * from the provider adapter, write via the shared pipeline, advance the cursor).
 * The `integration_sync_jobs` row is the source of truth; the service handles
 * idempotency, cursor progression, cancellation and resume. A mid-run failure
 * re-throws so BullMQ retries — the last successful cursor is the resume point.
 */
@Processor(QUEUE.INTEGRATION_SYNC, {
  concurrency: workerConcurrency(),
  lockDuration: EXTENDED_LOCK_DURATION_MS,
})
export class IntegrationSyncProcessor extends WorkerHost {
  private readonly logger = new Logger('IntegrationSyncProcessor');

  constructor(
    private readonly sync: IntegrationSyncService,
    private readonly ctx: TenantContextService,
    private readonly authz: WorkerAuthorizationService,
  ) {
    super();
  }

  async process(job: Job<IntegrationSyncJobData>): Promise<void> {
    const data = job.data;
    validateJobPayload(job.name, data);
    this.logger.log(
      `[cid=${data.correlationId ?? '-'}] sync job=${data.syncJobId} tenant=${data.tenantId} attempt=${job.attemptsMade + 1}`,
    );
    return runInTenantContext(this.ctx, this.authz, job.name, data, () =>
      this.sync.process(data.syncJobId),
    );
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job, err: Error) {
    const data = job?.data as IntegrationSyncJobData | undefined;
<<<<<<< HEAD
    this.logger.error(
=======
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      `integration.sync job=${job?.id} sync=${data?.syncJobId} FAILED (attempt ${job?.attemptsMade}): ${err?.message}`,
    );
  }
}
