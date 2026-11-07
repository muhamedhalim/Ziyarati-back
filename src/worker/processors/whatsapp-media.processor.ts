import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { scrubFailureReason } from '../../common/utils/log-scrubber.util';
import { Job, UnrecoverableError } from 'bullmq';

import { QUEUE, workerConcurrency } from '../../queue/queue.constants';
import { WhatsappMediaDownloadJob } from '../../queue/job-data.interface';
import { runInTenantContext } from '../../queue/tenant-context.runner';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { TenantContextService } from '../../core/tenant-context/tenant-context.service';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import { WhatsappMediaService } from '../../modules/whatsapp/meta/whatsapp-media.service';
import { QueueService } from '../../queue/queue.service';

/**
 * Consumes the `whatsapp-media` queue — inbound media downloads.
 *
 * Isolated from the webhook queue on purpose: a 16 MB video download is slow
 * and failure-prone (Meta's media URLs expire within minutes), and sharing a
 * queue would let one large file stall every patient's message processing.
 *
 * Retries are BullMQ's exponential backoff. Because the job carries the media
 * ID rather than a resolved URL, a retry minutes or hours later re-resolves a
 * fresh URL and still succeeds.
 */
@Processor(QUEUE.WHATSAPP_MEDIA, { concurrency: workerConcurrency() })
export class WhatsappMediaProcessor extends WorkerHost {
  private readonly logger = new Logger('WhatsappMediaProcessor');

  constructor(
    private readonly media: WhatsappMediaService,
    private readonly ctx: TenantContextService,
    private readonly queue: QueueService,
    private readonly authz: WorkerAuthorizationService,
  ) {
    super();
  }

  async process(job: Job<WhatsappMediaDownloadJob>) {
    const data = job.data;
    validateJobPayload(job.name, data);
    this.logger.log(
      `[cid=${data.correlationId ?? '-'}] ${job.name} tenant=${data.tenantId} ` +
        `type=${data.mediaType} message=${data.messageId} attempt=${job.attemptsMade + 1}`,
    );
    return runInTenantContext(this.ctx, this.authz, job.name, data, () =>
      this.media.downloadAndAttach(data),
    );
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job, err: Error) {
    // Media is an enrichment: a permanent failure leaves the message itself
    // intact in the timeline, just without its attachment.
    const data = job?.data as WhatsappMediaDownloadJob | undefined;
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(
      `${job?.name} job=${job?.id} media=${data?.mediaId} ` +
        `FAILED (attempt ${job?.attemptsMade}): ${err?.message}`,
    );

    const exhausted = (job?.attemptsMade ?? 0) >= (job?.opts?.attempts ?? 1);
    // UnrecoverableError never reaches `exhausted` (fails on attempt 1) [IDM-18].
    const permanent = err instanceof UnrecoverableError;
    if ((!exhausted && !permanent) || !data) return;
    // Beyond this point the message keeps its "processing"/"failed" media
    // placeholder forever with nothing surfacing that fact — park it the same
    // way the campaign hot path does, for depth alerting + admin replay.
    await this.queue
      .enqueueWhatsappDlq({
        tenantId: data.tenantId,
        correlationId: data.correlationId,
        sourceQueue: QUEUE.WHATSAPP_MEDIA,
        sourceJobName: job.name,
        originalJobId: String(job?.id ?? ''),
        originalData: data as unknown as Record<string, unknown>,
        failedReason: scrubFailureReason(err),
        attemptsMade: job?.attemptsMade ?? 0,
        diedAt: new Date().toISOString(),
      })
      .catch((e) =>
        this.logger.error(`DLQ enqueue failed: ${(e as Error)?.message}`),
      );
  }
}
