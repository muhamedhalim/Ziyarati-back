import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { InjectDataSource } from '@nestjs/typeorm';
import { Job, UnrecoverableError } from 'bullmq';
import { DataSource } from 'typeorm';

import { scrubFailureReason } from '../../common/utils/log-scrubber.util';
import {
  DeletionEvidence,
  type DeletionReport,
} from '../../entities/Governance/DeletionEvidence';
import type {
  StoragePurgeErasureJob,
  StoragePurgeObjectJob,
} from '../../queue/job-data.interface';
import { JOB, QUEUE, workerConcurrency } from '../../queue/queue.constants';
import { validateJobPayload } from '../../queue/job-payload-validator';
import { WorkerAuthorizationService } from '../../queue/worker-authorization.service';
import {
  MAX_ERASURE_KEYS_PER_JOB,
  assertPurgeKey,
} from '../../modules/storage/storage-purge.service';
import { StorageService } from '../../modules/storage/storage.service';

const SUBJECT_STORAGE_TARGET = 'customer_files objects (all versions)';

/**
 * Consumes the `storage-purge` queue (P2-05): the ONLY place, besides the operator-run offboarding CLI,
 * that permanently removes S3 object versions.
 *
 * Why here and not in the API: removing every version of a patient document needs
 * `s3:DeleteObjectVersion` / `s3:ListBucketVersions`. Keeping that power out of the internet-facing task
 * role means a compromised API task can delete current objects (recoverable from versions) but cannot
 * destroy history. The API only ever WRITES A REQUEST (an outbox row, in the same transaction as the
 * database change); this worker, which has no public attack surface, carries it out.
 *
 * Guarantees:
 *  - AUTHORISATION: the job names are registered SYSTEM-tier (a purge must still run for a tenant that was
 *    suspended or offboarded since). The real boundary is that these jobs originate only from an outbox
 *    row written inside an authorised deletion, and that every key is re-checked here to sit under the
 *    job's own `<tenantId>/` prefix before S3 is touched - a forged or corrupted payload naming another
 *    tenant's key is rejected permanently, without an S3 call.
 *  - IDEMPOTENCY: the outbox `dedupe_key` is the BullMQ job id, purging an already-purged key removes
 *    nothing and succeeds, and the completion evidence record is written at most once per erasure.
 *  - RETRIES: 10 attempts with exponential backoff (about 2.8 h). A partially failed erasure job retries
 *    the whole batch; already-removed keys are no-ops.
 *  - FAILURE: when the budget is spent the failure is recorded, never swallowed - an `ORPHANED_OBJECT`
 *    error log for single objects, and an appended FAILED evidence record plus
 *    `ERASURE_STORAGE_PURGE_FAILED` for erasures (the data-subject request stays IN_PROGRESS).
 *  - AUDIT: evidence records are append-only and hold counts and table/prefix names only. A successful
 *    erasure appends a second record (COMPLETED) that references the first.
 */
@Processor(QUEUE.STORAGE_PURGE, {
  concurrency: Math.min(workerConcurrency(), 4),
})
export class StoragePurgeProcessor extends WorkerHost {
  private readonly logger = new Logger('StoragePurgeProcessor');

  constructor(
    private readonly storage: StorageService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly authz: WorkerAuthorizationService,
  ) {
    super();
  }

  async process(job: Job<StoragePurgeObjectJob | StoragePurgeErasureJob>) {
    validateJobPayload(job.name, job.data);
    await this.authz.assertAuthorized(job.name, job.data);
    switch (job.name) {
      case JOB.STORAGE_PURGE_OBJECT:
        return this.purgeObject(job as Job<StoragePurgeObjectJob>);
      case JOB.STORAGE_PURGE_ERASURE:
        return this.purgeErasure(job as Job<StoragePurgeErasureJob>);
      default:
        throw new UnrecoverableError(`Unknown storage-purge job "${job.name}"`);
    }
  }

  private async purgeObject(job: Job<StoragePurgeObjectJob>) {
    const { tenantId, key, reason } = job.data;
    this.assertKey(key, tenantId);
    const { versionsRemoved } = await this.storage.purgeObject(key, tenantId);
    this.logger.log(
      `STORAGE_PURGE_OK tenant=${tenantId} reason=${reason} versions=${versionsRemoved} attempt=${job.attemptsMade + 1}`,
    );
    return { versionsRemoved };
  }

  private async purgeErasure(job: Job<StoragePurgeErasureJob>) {
    const data = job.data;
    const { tenantId, keys } = data;
    if (
      !Array.isArray(keys) ||
      keys.length === 0 ||
      keys.length > MAX_ERASURE_KEYS_PER_JOB
    ) {
      throw new UnrecoverableError('Erasure purge job has an invalid key list');
    }
    // Validate every key BEFORE deleting any: one foreign key rejects the whole job, not just itself.
    for (const key of keys) this.assertKey(key, tenantId);

    let removed = 0;
    let failures = 0;
    let firstError = '';
    for (const key of keys) {
      try {
        removed += (await this.storage.purgeObject(key, tenantId))
          .versionsRemoved;
      } catch (err) {
        failures += 1;
        firstError ||= (err as Error)?.name || 'Error';
      }
    }
    if (failures > 0) {
      // Throwing hands the job back to BullMQ's backoff. The request stays IN_PROGRESS meanwhile.
      throw new Error(
        `${failures} of ${keys.length} object(s) could not be purged (${firstError})`,
      );
    }

    const completionEvidenceId = await this.recordCompletion(data, removed);
    this.logger.log(
      `ERASURE_STORAGE_PURGED tenant=${tenantId} evidence=${data.evidenceId} objects=${keys.length} versions=${removed} attempt=${job.attemptsMade + 1}`,
    );
    return { versionsRemoved: removed, completionEvidenceId };
  }

  /**
   * Appends the COMPLETED evidence record (once) and completes the data-subject request. One
   * transaction, so a request is never COMPLETED without its proof.
   */
  private async recordCompletion(
    data: StoragePurgeErasureJob,
    versionsRemoved: number,
  ): Promise<string> {
    return this.dataSource.transaction(async (m) => {
      const existing: Array<{ id: string }> = await m.query(
        `SELECT "id" FROM "deletion_evidence"
          WHERE "tenant_id" = $1 AND "scope" = 'SUBJECT' AND "status" = 'COMPLETED'
            AND "report"->'options'->>'completesEvidenceId' = $2
          LIMIT 1`,
        [data.tenantId, data.evidenceId],
      );
      let completionId = existing[0]?.id;
      if (!completionId) {
        const repo = m.getRepository(DeletionEvidence);
        const report: DeletionReport = {
          stores: [
            {
              store: 'storage',
              target: SUBJECT_STORAGE_TARGET,
              action: 'deleted',
              affected: versionsRemoved,
            },
          ],
          options: {
            clinical: data.clinical,
            completesEvidenceId: data.evidenceId,
          },
        };
        const saved = await repo.save(
          repo.create({
            scope: 'SUBJECT',
            tenant_id: data.tenantId,
            subject_id: data.customerId,
            request_id: data.requestId ?? null,
            performed_by_user_id: data.actorId ?? null,
            status: 'COMPLETED',
            report,
            started_at: new Date(data.startedAt),
            completed_at: new Date(),
          }),
        );
        completionId = saved.id;
      }
      if (data.requestId) {
        await m.query(
          `UPDATE "data_subject_requests"
              SET "status" = 'COMPLETED',
                  "completed_at" = COALESCE("completed_at", now()),
                  "outcome" = COALESCE("outcome", '{}'::jsonb) || $3::jsonb
            WHERE "id" = $1 AND "tenant_id" = $2 AND "status" = 'IN_PROGRESS'`,
          [
            data.requestId,
            data.tenantId,
            JSON.stringify({
              erasure: 'COMPLETED',
              storage: 'purged',
              completionEvidenceId: completionId,
            }),
          ],
        );
      }
      return completionId;
    });
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, err: Error) {
    if (!job) return;
    const attempts = job.opts?.attempts ?? 1;
    const exhausted =
      err instanceof UnrecoverableError || (job.attemptsMade ?? 0) >= attempts;
    const reason = scrubFailureReason(err);
    // The job wrapper already logs every failure at error; this is the "we gave up" signal.
    this.logger.debug(
      `${job.name} job=${job.id} FAILED (attempt ${job.attemptsMade}/${attempts}): ${reason}`,
    );
    if (!exhausted) return;

    try {
      if (job.name === JOB.STORAGE_PURGE_OBJECT) {
        const d = job.data as StoragePurgeObjectJob;
        // Key only (an opaque uuid path, no patient data): an operator needs it to purge by hand.
        this.logger.error(
          `ORPHANED_OBJECT ${d.key}: storage purge gave up after ${job.attemptsMade} attempt(s) (reason=${d.reason}): ${reason}`,
        );
      } else if (job.name === JOB.STORAGE_PURGE_ERASURE) {
        await this.recordErasureFailure(
          job as Job<StoragePurgeErasureJob>,
          err,
        );
      }
    } catch (e) {
      // Never throw from a failure handler; the log line is the last resort.
      this.logger.error(
        `STORAGE_PURGE_FAILURE_HANDLER_ERROR ${job.name} job=${job.id}: ${(e as Error)?.message}`,
      );
    }
  }

  private async recordErasureFailure(
    job: Job<StoragePurgeErasureJob>,
    err: Error,
  ): Promise<void> {
    const d = job.data;
    if (!d?.tenantId || !d.evidenceId || !Array.isArray(d.keys)) return;
    const repo = this.dataSource.getRepository(DeletionEvidence);
    await repo.save(
      repo.create({
        scope: 'SUBJECT',
        tenant_id: d.tenantId,
        subject_id: d.customerId,
        request_id: d.requestId ?? null,
        performed_by_user_id: d.actorId ?? null,
        status: 'FAILED',
        report: {
          stores: [
            {
              store: 'storage',
              target: SUBJECT_STORAGE_TARGET,
              action: 'failed',
              affected: d.keys.length,
              reason: `Purge gave up after ${job.attemptsMade} attempt(s) (${(err as Error)?.name || 'Error'}). The failed job still holds the object keys; re-drive it once the cause is fixed.`,
            },
          ],
          options: { clinical: d.clinical, completesEvidenceId: d.evidenceId },
        },
        started_at: new Date(d.startedAt),
        completed_at: new Date(),
      }),
    );
    if (d.requestId) {
      await this.dataSource.query(
        `UPDATE "data_subject_requests"
            SET "outcome" = COALESCE("outcome", '{}'::jsonb) || $3::jsonb
          WHERE "id" = $1 AND "tenant_id" = $2 AND "status" = 'IN_PROGRESS'`,
        [d.requestId, d.tenantId, JSON.stringify({ storage: 'purge_failed' })],
      );
    }
    this.logger.error(
      `ERASURE_STORAGE_PURGE_FAILED tenant=${d.tenantId} evidence=${d.evidenceId} objects=${d.keys.length}: request stays IN_PROGRESS`,
    );
  }

  /** A key outside the job's tenant is a permanent rejection: retrying cannot make it valid. */
  private assertKey(key: unknown, tenantId: string): void {
    try {
      assertPurgeKey(key, tenantId);
    } catch {
      throw new UnrecoverableError(
        'Storage purge rejected: key is not inside the job tenant prefix',
      );
    }
  }
}
