import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import { ZatcaArtifactsService } from '../../modules/zatca/submission/zatca-artifacts.service';
import { ZatcaReconciliationService } from '../../modules/zatca/submission/zatca-reconciliation.service';
import { ZatcaSubmissionService } from '../../modules/zatca/submission/zatca-submission.service';
import {
  DistributedLockService,
  withLock,
} from '../../queue/distributed-lock.service';
import type { ZatcaDocumentJob } from '../../queue/job-data.interface';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { JOB, QUEUE, workerConcurrency } from '../../queue/queue.constants';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';

export const ZATCA_SWEEP_LOCK_KEY = 'lock:zatca-reconcile';
/** Renewed between documents; a lock left by a crashed holder is gone by the next ticks. */
export const ZATCA_SWEEP_LOCK_TTL_MS = 3 * 60_000;

/** Outbound jobs per minute for this worker; the provider documents no limit (plan Q-I10). */
function rateLimitPerMinute(): number {
  const n = Number(process.env.WAFEQ_ZATCA_RATE_LIMIT_PER_MIN);
  return Number.isInteger(n) && n > 0 ? n : 60;
}

/**
 * Consumes the `zatca` queue (spec 021). Payloads carry identifiers only. A job is a prompt to look
 * at one document: what happens is decided by the document's stored state, so a duplicate or late
 * job is harmless, and anything a job misses is picked up by the sweep.
 */
@Processor(QUEUE.ZATCA, {
  concurrency: Math.min(workerConcurrency(), 4),
  limiter: { max: rateLimitPerMinute(), duration: 60_000 },
})
export class ZatcaProcessor extends WorkerHost {
  private readonly logger = new Logger('ZatcaProcessor');

  constructor(
    private readonly submission: ZatcaSubmissionService,
    private readonly artifacts: ZatcaArtifactsService,
    private readonly reconciliation: ZatcaReconciliationService,
    private readonly authz: WorkerAuthorizationService,
    private readonly lock: DistributedLockService,
  ) {
    super();
  }

  async process(job: Job) {
    if (job.name === JOB.ZATCA_RECONCILE) {
      await this.authz.assertAuthorized(
        job.name,
        job.data as { tenantId: null },
      );
      const outcome = await withLock(
        this.lock,
        ZATCA_SWEEP_LOCK_KEY,
        ZATCA_SWEEP_LOCK_TTL_MS,
        (keepAlive) => this.reconciliation.run({ keepAlive }),
      );
      return outcome.ran ? outcome.value : { skipped: true };
    }
    if (job.name !== JOB.ZATCA_SUBMIT && job.name !== JOB.ZATCA_ARTIFACTS) {
      throw new UnrecoverableError(`Unsupported zatca job "${job.name}"`);
    }
    validateJobPayload(job.name, job.data);
    const data = job.data as ZatcaDocumentJob;
    await this.authz.assertAuthorized(job.name, data);
    return job.name === JOB.ZATCA_SUBMIT
      ? {
          status: await this.submission.process(data.tenantId, data.documentId),
        }
      : {
          archived: await this.artifacts.archive(
            data.tenantId,
            data.documentId,
          ),
        };
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error) {
    // The error class only: a message can carry a database detail.
    this.logger.warn(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.name}`,
    );
  }
}
