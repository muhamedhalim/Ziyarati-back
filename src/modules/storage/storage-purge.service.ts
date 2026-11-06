import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';

import { AppError, ErrorCode } from '../../common/errors';
import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import { OutboxStatus } from '../../entities/enums';
import type {
  StoragePurgeErasureJob,
  StoragePurgeReason,
} from '../../queue/job-data.interface';
import { JOB, QUEUE } from '../../queue/queue.constants';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Upper bound on keys carried by one erasure job, so a payload cannot grow without limit. */
export const MAX_ERASURE_KEYS_PER_JOB = 2_000;

/**
 * Retry budget for a purge. Generous on purpose: a purge that cannot reach S3 for a while (outage,
 * throttling, a permissions fix being rolled out) must not give up in seconds. 10 attempts at a 10 s
 * exponential base spans roughly 2.8 hours; after that the job stays in the failed set (7 days) and the
 * processor writes a FAILED evidence record / ORPHANED_OBJECT log for a human.
 */
export const STORAGE_PURGE_JOB_OPTS = {
  attempts: 10,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 10_000 },
} as const;

/** Same checks as `StorageService.assertKeyBelongsToTenant`, minus the 404 mapping: this is a write path. */
export function assertPurgeKey(
  key: unknown,
  tenantId: string,
): asserts key is string {
  if (!UUID.test(tenantId)) {
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: 'A tenant id is required to purge a storage object.',
    });
  }
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > 1024 ||
    key.includes('..') ||
    key.startsWith('/') ||
    !key.startsWith(`${tenantId}/`) ||
    key === `${tenantId}/`
  ) {
    // Never echo the key: it may belong to another tenant.
    throw new AppError(ErrorCode.BAD_REQUEST, {
      message: 'The storage key is not inside this tenant.',
    });
  }
}

/** Hyphens only: BullMQ rejects a custom job id containing ':'. */
export function objectPurgeDedupeKey(tenantId: string, key: string): string {
  const digest = createHash('sha256')
    .update(`${tenantId}\n${key}`)
    .digest('hex')
    .slice(0, 40);
  return `storage-purge-object-${digest}`;
}

export function erasurePurgeDedupeKey(evidenceId: string): string {
  return `storage-purge-erasure-${evidenceId}`;
}

/**
 * Writes the REQUEST to purge stored objects. It never touches S3.
 *
 * The API cannot (and, with the restricted IAM profile, is not permitted to) remove object versions. It
 * records the intent in `outbox_jobs` - in the SAME transaction as the database change that made the
 * object unreachable - and the worker's outbox relay publishes it to the `storage-purge` queue, where
 * `StoragePurgeProcessor` does the S3 work with retries. If the surrounding transaction rolls back the
 * request disappears with it; if it commits the request cannot be lost to a crash between commit and
 * enqueue.
 */
@Injectable()
export class StoragePurgeService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Queue the permanent removal of one object. Pass `manager` to join the caller's transaction. */
  async requestObjectPurge(
    input: {
      key: string;
      tenantId: string;
      reason: StoragePurgeReason;
      actorId?: string;
    },
    manager?: EntityManager,
  ): Promise<void> {
    assertPurgeKey(input.key, input.tenantId);
    await this.insert(manager ?? this.dataSource.manager, {
      queue: QUEUE.STORAGE_PURGE,
      job_name: JOB.STORAGE_PURGE_OBJECT,
      dedupe_key: objectPurgeDedupeKey(input.tenantId, input.key),
      payload: {
        tenantId: input.tenantId,
        key: input.key,
        reason: input.reason,
        ...(input.actorId ? { actorId: input.actorId } : {}),
      },
    });
  }

  /**
   * Queue the storage leg of a patient erasure. MUST run inside the erasure's own transaction (`manager`
   * is required): the keys exist only in rows that transaction deletes, so a request written outside it
   * could be lost, or could survive a rollback and purge documents the database still references.
   */
  async requestErasurePurge(
    input: Omit<StoragePurgeErasureJob, 'tenantId' | 'v'> & {
      tenantId: string;
    },
    manager: EntityManager,
  ): Promise<void> {
    if (!UUID.test(input.evidenceId) || !UUID.test(input.customerId)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Invalid erasure purge request.',
      });
    }
    if (input.keys.length === 0) return;
    if (input.keys.length > MAX_ERASURE_KEYS_PER_JOB) {
      // Failing the whole erasure (it rolls back) is safer than silently purging only a prefix of the keys.
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `This patient has more than ${MAX_ERASURE_KEYS_PER_JOB} stored files; erase them in batches.`,
      });
    }
    for (const key of input.keys) assertPurgeKey(key, input.tenantId);
    await this.insert(manager, {
      queue: QUEUE.STORAGE_PURGE,
      job_name: JOB.STORAGE_PURGE_ERASURE,
      dedupe_key: erasurePurgeDedupeKey(input.evidenceId),
      payload: { ...input },
    });
  }

  private async insert(
    manager: EntityManager,
    row: Pick<OutboxJob, 'queue' | 'job_name' | 'dedupe_key' | 'payload'>,
  ): Promise<void> {
    const values = {
      ...row,
      opts: STORAGE_PURGE_JOB_OPTS,
      status: OutboxStatus.PENDING,
    } as unknown as QueryDeepPartialEntity<OutboxJob>;
    await manager
      .createQueryBuilder()
      .insert()
      .into(OutboxJob)
      .values(values)
      // Same request twice (retry, double click) is one job: the dedupe key is also the BullMQ job id.
      .orIgnore()
      .execute();
  }
}
