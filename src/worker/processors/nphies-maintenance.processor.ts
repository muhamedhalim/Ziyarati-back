import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

import { MetricsService } from '../../metrics/metrics.service';
import { NphiesCertificateExpiryService } from '../../modules/nphies/config/cert-expiry.service';
import { NphiesMaintenanceService } from '../../modules/nphies/messaging/nphies-maintenance.service';
import { withLock } from '../../queue/distributed-lock.service';
import { DistributedLockService } from '../../queue/distributed-lock.service';
import { JOB, QUEUE } from '../../queue/queue.constants';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';

export const NPHIES_CERT_SCAN_LOCK_KEY = 'lock:nphies-cert-expiry-scan';
export const NPHIES_CERT_SCAN_LOCK_TTL_MS = 5 * 60_000;
export const NPHIES_SWEEP_LOCK_KEY = 'lock:nphies-outcome-unknown-sweep';
/**
 * Shorter than the one-minute tick, so a lock left by a crashed holder cannot outlive the next tick by more than the
 * tick itself; a long run renews it between rows (`keepAlive`) and stops cleanly if it ever loses it.
 */
export const NPHIES_SWEEP_LOCK_TTL_MS = 50_000;

/**
 * Consumes `nphies-maintenance` (spec 020, T087; scheduled by `ScheduleRegistrarService`, F-P3-07). SYSTEM tier: it
 * carries no tenant. The sweep is bounded and never regenerates a message.
 *
 * Overlap is prevented at two levels: `concurrency: 1` inside a process, and a Redis lock across worker instances. The
 * lock is a convenience, not the safety: the outbox keys per slot and the compare-and-set claim make a second run
 * harmless. A run that finds the lock held is a no-op, not an error. Logs carry counts only.
 */
@Processor(QUEUE.NPHIES_MAINTENANCE, { concurrency: 1 })
export class NphiesMaintenanceProcessor extends WorkerHost {
  private readonly logger = new Logger('NphiesMaintenanceProcessor');

  constructor(
    private readonly sweeper: NphiesMaintenanceService,
    private readonly authz: WorkerAuthorizationService,
    private readonly lock: DistributedLockService,
    private readonly metrics: MetricsService,
    private readonly certScan: NphiesCertificateExpiryService,
  ) {
    super();
  }

  async process(job: Job<{ tenantId: null }>) {
    if (
      job.name !== JOB.NPHIES_OUTCOME_UNKNOWN_SWEEP &&
      job.name !== JOB.NPHIES_CERT_EXPIRY_SCAN
    ) {
      throw new UnrecoverableError(
        `Unsupported nphies-maintenance job "${job.name}"`,
      );
    }
    await this.authz.assertAuthorized(job.name, job.data);
    if (job.name === JOB.NPHIES_CERT_EXPIRY_SCAN) {
      return this.processCertExpiryScan();
    }
    try {
      const outcome = await withLock(
        this.lock,
        NPHIES_SWEEP_LOCK_KEY,
        NPHIES_SWEEP_LOCK_TTL_MS,
        (keepAlive) => this.sweeper.sweep(new Date(), { keepAlive }),
      );
      if (!outcome.ran) {
        this.metrics.recordNphiesSweepRun('skipped_locked');
        this.logger.log(
          'NPHIES outcome-unknown sweep already running elsewhere - skipping this run',
        );
        return { skipped: true };
      }
      this.metrics.recordNphiesSweepRun(
        outcome.value.lockLost ? 'lock_lost' : 'completed',
      );
      this.metrics.setWorkerHeartbeat('nphies.outcomeUnknownSweep');
      await this.publishOpenCounts();
      return outcome.value;
    } catch (err) {
      this.metrics.recordNphiesSweepRun('failed');
      throw err;
    }
  }

  /** Daily (T167). Reads validity windows only, publishes the days-to-expiry gauge, logs one alert per certificate. */
  private async processCertExpiryScan() {
    const outcome = await withLock(
      this.lock,
      NPHIES_CERT_SCAN_LOCK_KEY,
      NPHIES_CERT_SCAN_LOCK_TTL_MS,
      () => this.certScan.scan(new Date()),
    );
    if (!outcome.ran) return { skipped: true };
    this.metrics.setNphiesCertificateDaysToExpiry(
      outcome.value.minDaysToExpiry,
    );
    this.metrics.setWorkerHeartbeat('nphies.certExpiryScan');
    return {
      scanned: outcome.value.scanned,
      alerts: outcome.value.alerts.length,
    };
  }

  /** The open-work gauges are an observation: a failure to read them never fails the sweep that just succeeded. */
  private async publishOpenCounts(): Promise<void> {
    try {
      this.metrics.setNphiesOpenCounts(await this.sweeper.openCounts());
    } catch (err) {
      this.logger.warn(
        `open-count gauges not refreshed: ${(err as Error)?.name}`,
      );
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, err: Error) {
    // The error class only: a message can carry a database detail. The job wrapper already logs and counts the failure.
    this.logger.warn(
      `${job?.name} job=${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err?.name}`,
    );
  }
}
