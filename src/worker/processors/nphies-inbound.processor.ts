import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import { NphiesInboundService } from '../../modules/nphies/messaging/nphies-inbound.service';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { JOB, QUEUE } from '../../queue/queue.constants';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';

export interface NphiesInboundApplyJob {
  tenantId: string;
  profileId: string;
  evidenceId: string;
}

/**
 * Consumes `nphies-inbound` (spec 020, T145; contracts/worker-jobs.md): re-applies ONE stored POLLED message through the
 * inbound dispatcher. The payload carries identifiers only; the bytes come from the encrypted evidence. Dispatch is by
 * the validated MessageHeader type; Advanced Authorization, fraud notifications, payer-directed requests and unknown types
 * are QUARANTINED with no business effect, and no HIC endpoint exists. Idempotent per inbound MessageHeader.id.
 * (The poll run applies the messages it receives in-process; this job is the replay path.)
 */
@Processor(QUEUE.NPHIES_INBOUND, { concurrency: 2 })
export class NphiesInboundProcessor extends WorkerHost {
  private readonly logger = new Logger('NphiesInboundProcessor');

  constructor(
    private readonly inbound: NphiesInboundService,
    private readonly authz: WorkerAuthorizationService,
  ) {
    super();
  }

  async process(job: Job<NphiesInboundApplyJob>) {
    if (job.name !== JOB.NPHIES_INBOUND_APPLY) {
      throw new UnrecoverableError(`Unknown nphies-inbound job "${job.name}"`);
    }
    validateJobPayload(job.name, job.data);
    await this.authz.assertAuthorized(job.name, job.data);
    const r = await this.inbound.applyEvidence(
      job.data.tenantId,
      job.data.profileId,
      job.data.evidenceId,
    );
    this.logger.log(
      JSON.stringify({ job: job.name, type: r.type, result: r.result }),
    );
    return r;
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error) {
    this.logger.warn(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.name}`,
    );
  }
}
