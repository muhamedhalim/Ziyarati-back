import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import { AuthorizationService } from '../../modules/nphies/authorization/authorization.service';
import { ClaimService } from '../../modules/nphies/claims/claim.service';
import { EligibilityService } from '../../modules/nphies/coverage/eligibility.service';
import { NphiesOutcomeMirrorService } from '../../modules/nphies/messaging/nphies-outcome-mirror.service';
import { NphiesTransmitService } from '../../modules/nphies/messaging/nphies-transmit.service';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { JOB, QUEUE, workerConcurrency } from '../../queue/queue.constants';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';

export interface NphiesTransmitJob {
  tenantId: string;
  messageId: string;
  correlationId: string;
}

/**
 * Consumes `nphies-outbound` (spec 020, T081). The payload holds identifiers only (no PHI, no FHIR). The tenant is
 * re-authorised by `WorkerAuthorizationService` (a suspended or unapproved clinic is refused). Everything else
 * (the enablement switches, the credential, the claim of the message) is `NphiesTransmitService`, so a refusal is a
 * ledger event and never a failed job that burns BullMQ attempts.
 */
@Processor(QUEUE.NPHIES_OUTBOUND, {
  concurrency: Math.min(workerConcurrency(), 4),
})
export class NphiesOutboundProcessor extends WorkerHost {
  private readonly logger = new Logger('NphiesOutboundProcessor');

  constructor(
    private readonly transmit: NphiesTransmitService,
    private readonly eligibility: EligibilityService,
    private readonly authz: WorkerAuthorizationService,
    private readonly authorizations: AuthorizationService,
    private readonly claims: ClaimService,
    private readonly phase6: NphiesOutcomeMirrorService,
  ) {
    super();
  }

  async process(job: Job<NphiesTransmitJob>) {
    if (job.name !== JOB.NPHIES_TRANSMIT) {
      throw new UnrecoverableError(`Unknown nphies-outbound job "${job.name}"`);
    }
    validateJobPayload(job.name, job.data);
    await this.authz.assertAuthorized(job.name, job.data);
    const outcome = await this.transmit.transmit(
      job.data.tenantId,
      job.data.messageId,
    );
    // Mirror the outcome on the eligibility check or the prior authorization that owns this message, if any
    // (neither ever fails the job: the ledger is already correct).
    if (outcome.result === 'SENT') {
      await this.eligibility.applyOutcomeForMessage(
        job.data.tenantId,
        job.data.messageId,
      );
      await this.authorizations.applyOutcomeForMessage(
        job.data.tenantId,
        job.data.messageId,
      );
      await this.claims.applyOutcomeForMessage(
        job.data.tenantId,
        job.data.messageId,
      );
      // Phase 6 owners (status check, notice, communication, tag-triggered poll): see NphiesOutcomeMirrorService.
      await this.phase6.applyOutcomeForMessage(
        job.data.tenantId,
        job.data.messageId,
      );
    }
    this.logger.log(
      JSON.stringify({
        messageId: job.data.messageId,
        correlationId: job.data.correlationId,
        result: outcome.result,
      }),
    );
    return outcome;
  }
}
