import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import { QUEUE, workerConcurrency } from '../../queue/queue.constants';
import { EmailSendJob } from '../../queue/job-data.interface';
import { EmailDeliveryService } from '../../modules/email/email-delivery.service';
import { runInTenantContext } from '../../queue/tenant-context.runner';
import { validateJobPayload } from '../../queue/job-payload-validator';
<<<<<<< HEAD
=======
import {
  isMinimized,
  minimizeCompletedJob,
} from '../../queue/job-pii-redaction';
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';

/**
 * Consumes the `email` queue and delivers via {@link EmailDeliveryService}
 * (render → provider → email_logs). Retries + backoff come from the default job
 * options; a per-worker limiter caps the provider send rate. Transient failures
<<<<<<< HEAD
 * re-throw so BullMQ retries; permanent failures are recorded and swallowed.
=======
 * re-throw so BullMQ retries; permanent failures are recorded in `email_logs`
 * and thrown as `UnrecoverableError`, so the job ends FAILED (visible to
 * `onFailed` below and QueueMonitor) without further attempts.
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
 *
 * FND-036: wired to the same `runInTenantContext` + `validateJobPayload` +
 * `WorkerAuthorizationService` trio every sibling processor uses (see
 * `notifications.processor.ts`), so a tenant suspended AFTER a job was
 * enqueued no longer gets that email delivered. `JOB.EMAIL_SEND` already
 * carries a `SYSTEM_OR_TENANT` policy (`job-authorization.constants.ts:92`) —
 * this was simply never consulted before.
 */
@Processor(QUEUE.EMAIL, {
  concurrency: workerConcurrency(),
  limiter: { max: 10, duration: 1000 },
})
export class EmailProcessor extends WorkerHost {
  private readonly logger = new Logger('EmailProcessor');

  constructor(
    private readonly delivery: EmailDeliveryService,
    private readonly ctx: TenantContextService,
    private readonly authz: WorkerAuthorizationService,
  ) {
    super();
  }

  async process(job: Job<EmailSendJob>) {
    const data = job.data;
    validateJobPayload(job.name, data);
<<<<<<< HEAD
=======
    if (isMinimized(data)) {
      // A completed job whose recipient/variables were dropped (P6) cannot be replayed.
      throw new UnrecoverableError(
        `${job.name} payload was minimised after completion`,
      );
    }
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    return runInTenantContext(this.ctx, this.authz, job.name, data, async () => {
      await this.delivery.deliver(data);
      return { ok: true };
    });
<<<<<<< HEAD
=======
  }

  /**
   * Residency plan P6: once the job has succeeded nothing reads its payload
   * again, so the recipient and variables (a staff member's temporary password
   * among them) are not left in Redis for the completed-job retention window.
   */
  @OnWorkerEvent('completed')
  async onCompleted(job: Job) {
    await minimizeCompletedJob(job, this.logger);
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.message}`,
    );
  }
}
