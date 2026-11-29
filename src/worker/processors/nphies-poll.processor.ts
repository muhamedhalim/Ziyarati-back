import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import {
  PollService,
  PollTrigger,
} from '../../modules/nphies/messaging/poll.service';
import {
  DistributedLockService,
  withLock,
} from '../../queue/distributed-lock.service';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { JOB, QUEUE } from '../../queue/queue.constants';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import { WorkerTenantsService } from '../worker-tenants.service';

export const NPHIES_POLL_LOCK_PREFIX = 'lock:nphies-poll:';
/** Longer than one poll round trip; a long run renews it between inbound messages. */
export const NPHIES_POLL_LOCK_TTL_MS = 120_000;
const FANOUT_PAGE = 200;

export interface NphiesPollRunJob {
  tenantId: string;
  profileId: string;
  trigger?: PollTrigger;
  focusSystem?: string;
  focusValue?: string;
}

/**
 * Consumes `nphies-poll` (spec 020, T143; research R-08; contracts/worker-jobs.md).
 *
 * `nphies.poll.fanout` (SYSTEM tier, repeatable) pages the active tenants and queues one `nphies.poll.run` per ACTIVE
 * provider profile, keyed by slot so a repeated tick queues nothing new. `nphies.poll.run` (TENANT tier, re-authorised)
 * holds a Redis lock PER PROFILE: two concurrent runs for one profile give one run and one recorded `SKIPPED_LOCKED`.
 * Payloads carry identifiers only. The poll never contacts NPHIES unless NPHIES_ENVIRONMENT says so.
 */
@Processor(QUEUE.NPHIES_POLL, { concurrency: 2 })
export class NphiesPollProcessor extends WorkerHost {
  private readonly logger = new Logger('NphiesPollProcessor');

  constructor(
    private readonly polls: PollService,
    private readonly tenants: WorkerTenantsService,
    private readonly authz: WorkerAuthorizationService,
    private readonly lock: DistributedLockService,
  ) {
    super();
  }

  async process(
    job: Job<NphiesPollRunJob | { page?: number; tenantId: null }>,
  ) {
    if (job.name === JOB.NPHIES_POLL_FANOUT) {
      await this.authz.assertAuthorized(job.name, job.data);
      const slot = String(Math.floor(Date.now() / 60_000));
      let queued = 0;
      for (let offset = 0; ; offset += FANOUT_PAGE) {
        const ids = await this.tenants.activeTenantIdsPage(offset, FANOUT_PAGE);
        if (ids.length === 0) break;
        queued += await this.polls.enqueueScheduledRuns(ids, slot);
        if (ids.length < FANOUT_PAGE) break;
      }
      this.logger.log(JSON.stringify({ job: job.name, queued }));
      return { queued };
    }
    if (job.name !== JOB.NPHIES_POLL_RUN) {
      throw new UnrecoverableError(`Unknown nphies-poll job "${job.name}"`);
    }
    const data = job.data as NphiesPollRunJob;
    validateJobPayload(job.name, data);
    await this.authz.assertAuthorized(job.name, data);
    const trigger: PollTrigger = (
      ['SCHEDULED', 'MANUAL', 'TAG_QUEUED_MESSAGES'] as string[]
    ).includes(data.trigger ?? '')
      ? (data.trigger as PollTrigger)
      : 'SCHEDULED';
    const focus =
      data.focusSystem && data.focusValue
        ? { system: data.focusSystem, value: data.focusValue }
        : undefined;
    const outcome = await withLock(
      this.lock,
      `${NPHIES_POLL_LOCK_PREFIX}${data.profileId}`,
      NPHIES_POLL_LOCK_TTL_MS,
      () => this.polls.run(data.tenantId, data.profileId, trigger, { focus }),
    );
    if (!outcome.ran) {
      await this.polls.recordSkipped(data.tenantId, data.profileId, trigger, {
        focus,
      });
      this.logger.log(JSON.stringify({ job: job.name, skipped: 'LOCKED' }));
      return { skipped: true };
    }
    this.logger.log(
      JSON.stringify({
        job: job.name,
        trigger,
        result: outcome.value.result,
        received: outcome.value.messagesReceived,
      }),
    );
    return outcome.value;
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error) {
    this.logger.warn(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.name}`,
    );
  }
}
