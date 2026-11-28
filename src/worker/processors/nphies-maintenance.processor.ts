import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import { NphiesMaintenanceService } from '../../modules/nphies/messaging/nphies-maintenance.service';
import { JOB, QUEUE } from '../../queue/queue.constants';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';

/**
 * Consumes `nphies-maintenance` (spec 020, T087). SYSTEM tier: it carries no tenant. The sweep is bounded and never
 * regenerates a message. The certificate expiry scan arrives with the monitoring work of Phase 7.
 */
@Processor(QUEUE.NPHIES_MAINTENANCE, { concurrency: 1 })
export class NphiesMaintenanceProcessor extends WorkerHost {
  constructor(
    private readonly sweeper: NphiesMaintenanceService,
    private readonly authz: WorkerAuthorizationService,
  ) {
    super();
  }

  async process(job: Job<{ tenantId: null }>) {
    if (job.name !== JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP) {
      throw new UnrecoverableError(
        `Unsupported nphies-maintenance job "${job.name}"`,
      );
    }
    await this.authz.assertAuthorized(job.name, job.data);
    return this.sweeper.sweep();
  }
}
