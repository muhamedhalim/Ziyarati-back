import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

import { QUEUE, workerConcurrency } from '../../queue/queue.constants';
import { RefundsReapJob } from '../../queue/job-data.interface';
import { RefundRecoveryService } from '../../modules/payments/refund-recovery.service';
import { FinancialMetricsService } from '../../modules/payments/financial-metrics.service';
import { DistributedLockService } from '../../queue/distributed-lock.service';

const REAP_LOCK_KEY = 'lock:refunds-reap';
/** Longer than a normal sweep (<= 200 refunds, one gateway lookup each) yet short of a stuck one. */
const REAP_LOCK_TTL_MS = 240_000;

/**
 * Consumes the `refunds` queue (`refunds.reap`) — a platform-level scheduled
 * sweep (every few minutes) that finalizes stale PENDING refunds via
 * RefundRecoveryService. Idempotent and safe to run on multiple replicas (each
 * refund is finalized under a payment row lock).
 */
@Processor(QUEUE.REFUNDS, { concurrency: workerConcurrency() })
export class RefundsProcessor extends WorkerHost {
  private readonly logger = new Logger('RefundsProcessor');

  constructor(
    private readonly recovery: RefundRecoveryService,
    private readonly metrics: FinancialMetricsService,
    private readonly lock: DistributedLockService,
  ) {
    super();
  }

  async process(_job: Job<RefundsReapJob>) {
    // [IDM-18] The sweep looks refunds up at the gateway. Row locks already keep
    // an overlap correct; this keeps a stalled-and-redelivered run from doing
    // the same lookups twice. Held lock => someone else is sweeping: not an error.
    const token = await this.lock.acquire(REAP_LOCK_KEY, REAP_LOCK_TTL_MS);
    if (!token) {
      this.logger.log(
        'refund reaper already running elsewhere - skipping this run',
      );
      return { skipped: true };
    }
    try {
      const summary = await this.recovery.reapStalePending();
      // Heartbeat doubles as worker-liveness + last-run counters for the metrics endpoint (H4/M5).
      await this.metrics.recordReaperHeartbeat(summary);
      return summary;
    } finally {
      await this.lock.release(REAP_LOCK_KEY, token).catch(() => undefined);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error) {
    // Logged at error by the job wrapper (common/logging/job-instrumentation.ts).
    this.logger.debug(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.message}`,
    );
  }
}
