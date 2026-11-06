import { UnrecoverableError } from 'bullmq';

import { JOB } from '../../queue/queue.constants';
import { StoragePurgeProcessor } from './storage-purge.processor';

/**
 * P2-05 - the worker side. S3, the database and the authorisation service are doubles; what is under test
 * is the contract: tenant isolation, idempotency, retries, failure recording and the completion condition.
 */
const TENANT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const EVIDENCE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CUSTOMER = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const key = (n: number) => `${TENANT}/customer-file/${n}.pdf`;

function build(opts: { existingCompletion?: boolean } = {}) {
  const storage = {
    purgeObject: jest.fn(async () => ({ versionsRemoved: 2 })),
  };
  const saved: Array<Record<string, any>> = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const repo = {
    create: (v: Record<string, unknown>) => ({ ...v }),
    save: jest.fn(async (v: Record<string, any>) => {
      const row = { id: 'completion-1', ...v };
      saved.push(row);
      return row;
    }),
  };
  const manager = {
    query: jest.fn(async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('FROM "deletion_evidence"')) {
        return opts.existingCompletion ? [{ id: 'existing-completion' }] : [];
      }
      return [];
    }),
    getRepository: () => repo,
  };
  const dataSource = {
    transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
    getRepository: () => repo,
    query: jest.fn(async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      return [];
    }),
  };
  const authz = { assertAuthorized: jest.fn(async () => undefined) };
  const proc = new StoragePurgeProcessor(
    storage as never,
    dataSource as never,
    authz as never,
  );
  const errors: string[] = [];
  jest.spyOn((proc as any).logger, 'error').mockImplementation((m: unknown) => {
    errors.push(String(m));
  });
  jest.spyOn((proc as any).logger, 'log').mockImplementation(() => undefined);
  jest.spyOn((proc as any).logger, 'debug').mockImplementation(() => undefined);
  return { proc, storage, saved, queries, authz, errors, dataSource, repo };
}

const objectJob = (over: Record<string, unknown> = {}) =>
  ({
    name: JOB.STORAGE_PURGE_OBJECT,
    id: 'j1',
    attemptsMade: 0,
    opts: { attempts: 10 },
    data: {
      tenantId: TENANT,
      key: key(1),
      reason: 'customer_file_delete',
      ...over,
    },
  }) as any;

const erasureJob = (
  over: Record<string, unknown> = {},
  jobOver: Record<string, unknown> = {},
) =>
  ({
    name: JOB.STORAGE_PURGE_ERASURE,
    id: 'j2',
    attemptsMade: 0,
    opts: { attempts: 10 },
    data: {
      tenantId: TENANT,
      customerId: CUSTOMER,
      evidenceId: EVIDENCE,
      requestId: 'dsr-1',
      keys: [key(1), key(2)],
      clinical: 'erase',
      startedAt: '2026-11-06T00:00:00.000Z',
      actorId: 'user-1',
      ...over,
    },
    ...jobOver,
  }) as any;

describe('StoragePurgeProcessor - single object (customer-file delete / failed-upload cleanup)', () => {
  it('purges the object (every version) after the authorisation check', async () => {
    const { proc, storage, authz } = build();
    await expect(proc.process(objectJob())).resolves.toEqual({
      versionsRemoved: 2,
    });
    expect(authz.assertAuthorized).toHaveBeenCalledWith(
      JOB.STORAGE_PURGE_OBJECT,
      expect.objectContaining({ tenantId: TENANT }),
    );
    expect(storage.purgeObject).toHaveBeenCalledWith(key(1), TENANT);
  });

  it('rejects a key from another tenant PERMANENTLY and never calls S3', async () => {
    const { proc, storage } = build();
    await expect(
      proc.process(objectJob({ key: `${OTHER}/customer-file/1.pdf` })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(storage.purgeObject).not.toHaveBeenCalled();
  });

  it('rejects path traversal and the bare tenant prefix', async () => {
    const { proc, storage } = build();
    await expect(
      proc.process(objectJob({ key: `${TENANT}/../${OTHER}/x.pdf` })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(
      proc.process(objectJob({ key: `${TENANT}/` })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(storage.purgeObject).not.toHaveBeenCalled();
  });

  it('rejects a payload with a missing field permanently (rolling-deploy / forged shape)', async () => {
    const { proc, storage } = build();
    await expect(
      proc.process(objectJob({ key: undefined })),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(storage.purgeObject).not.toHaveBeenCalled();
  });

  it('lets an S3 failure propagate so BullMQ retries with backoff', async () => {
    const { proc, storage } = build();
    storage.purgeObject.mockRejectedValueOnce(new Error('SlowDown'));
    await expect(proc.process(objectJob())).rejects.toThrow('SlowDown');
  });

  it('a second delivery of the same job succeeds (an already-purged object is a no-op)', async () => {
    const { proc, storage } = build();
    storage.purgeObject.mockResolvedValue({ versionsRemoved: 0 } as never);
    await expect(proc.process(objectJob())).resolves.toEqual({
      versionsRemoved: 0,
    });
  });

  it('refuses a job name with no authorisation policy (fail closed), via the shared service', async () => {
    const { proc, authz, storage } = build();
    authz.assertAuthorized.mockRejectedValueOnce(
      new UnrecoverableError('no policy'),
    );
    await expect(proc.process(objectJob())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(storage.purgeObject).not.toHaveBeenCalled();
  });
});

describe('StoragePurgeProcessor - patient erasure', () => {
  it('purges every key, then appends ONE COMPLETED evidence record and completes the request', async () => {
    const { proc, storage, saved, queries } = build();
    const out = await proc.process(erasureJob());

    expect(storage.purgeObject).toHaveBeenCalledTimes(2);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      scope: 'SUBJECT',
      tenant_id: TENANT,
      subject_id: CUSTOMER,
      request_id: 'dsr-1',
      status: 'COMPLETED',
    });
    expect(saved[0].report.stores[0]).toMatchObject({
      store: 'storage',
      action: 'deleted',
      affected: 4,
    });
    // It references (does not rewrite) the append-only record the API wrote for the database part.
    expect(saved[0].report.options.completesEvidenceId).toBe(EVIDENCE);
    // Evidence holds counts only - no keys.
    expect(JSON.stringify(saved[0].report)).not.toContain(TENANT);

    const update = queries.find((q) =>
      q.sql.includes('UPDATE "data_subject_requests"'),
    )!;
    expect(update.sql).toContain(`"status" = 'COMPLETED'`);
    // Only an IN_PROGRESS request of THIS tenant can be completed.
    expect(update.sql).toContain(`"status" = 'IN_PROGRESS'`);
    expect(update.sql).toContain('"tenant_id" = $2');
    expect(update.params[0]).toBe('dsr-1');
    expect(update.params[1]).toBe(TENANT);
    expect(out).toMatchObject({
      versionsRemoved: 4,
      completionEvidenceId: 'completion-1',
    });
  });

  it('does NOT complete anything while any object is still unpurged: it throws for a retry', async () => {
    const { proc, storage, saved, queries } = build();
    storage.purgeObject
      .mockResolvedValueOnce({ versionsRemoved: 1 })
      .mockRejectedValueOnce(
        Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' }),
      );
    await expect(proc.process(erasureJob())).rejects.toThrow(
      /1 of 2 object\(s\) could not be purged \(AccessDenied\)/,
    );
    expect(saved).toHaveLength(0);
    expect(
      queries.some((q) => q.sql.includes('UPDATE "data_subject_requests"')),
    ).toBe(false);
  });

  it('is idempotent: a redelivered job does not append a second COMPLETED record', async () => {
    const { proc, saved, queries } = build({ existingCompletion: true });
    const out = await proc.process(erasureJob());
    expect(saved).toHaveLength(0);
    expect(out).toMatchObject({ completionEvidenceId: 'existing-completion' });
    // The request update is still attempted: it only matches an IN_PROGRESS row, so it cannot regress.
    expect(
      queries.some((q) => q.sql.includes('UPDATE "data_subject_requests"')),
    ).toBe(true);
  });

  it('one foreign key rejects the whole job BEFORE anything is deleted', async () => {
    const { proc, storage, saved } = build();
    await expect(
      proc.process(
        erasureJob({ keys: [key(1), `${OTHER}/customer-file/9.pdf`, key(3)] }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(storage.purgeObject).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('rejects an empty or oversized key list permanently', async () => {
    const { proc, storage } = build();
    await expect(proc.process(erasureJob({ keys: [] }))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    await expect(
      proc.process(
        erasureJob({ keys: Array.from({ length: 2001 }, (_, i) => key(i)) }),
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(storage.purgeObject).not.toHaveBeenCalled();
  });

  it('an erasure that did not start from a request still records its proof but touches no request', async () => {
    const { proc, saved, queries } = build();
    await proc.process(erasureJob({ requestId: undefined }));
    expect(saved).toHaveLength(1);
    expect(
      queries.some((q) => q.sql.includes('UPDATE "data_subject_requests"')),
    ).toBe(false);
  });
});

describe('StoragePurgeProcessor - giving up', () => {
  it('an exhausted erasure appends a FAILED evidence record, flags the request, and logs an alertable line', async () => {
    const { proc, saved, queries, errors } = build();
    await proc.onFailed(
      erasureJob({}, { attemptsMade: 10 }),
      new Error('1 of 2 object(s) could not be purged (AccessDenied)'),
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      status: 'FAILED',
      request_id: 'dsr-1',
      tenant_id: TENANT,
    });
    expect(saved[0].report.stores[0]).toMatchObject({
      action: 'failed',
      affected: 2,
    });
    const flag = queries.find((q) =>
      q.sql.includes('UPDATE "data_subject_requests"'),
    )!;
    expect(flag.sql).not.toContain(`SET "status"`); // the request is NOT closed
    expect(String(flag.params[2])).toContain('purge_failed');
    expect(errors.some((e) => e.includes('ERASURE_STORAGE_PURGE_FAILED'))).toBe(
      true,
    );
  });

  it('a permanent (unrecoverable) rejection is also recorded straight away', async () => {
    const { proc, saved } = build();
    await proc.onFailed(
      erasureJob({}, { attemptsMade: 1 }),
      new UnrecoverableError('bad key'),
    );
    expect(saved).toHaveLength(1);
    expect(saved[0].status).toBe('FAILED');
  });

  it('a failure with retries left records nothing yet', async () => {
    const { proc, saved, errors } = build();
    await proc.onFailed(
      erasureJob({}, { attemptsMade: 3 }),
      new Error('SlowDown'),
    );
    expect(saved).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it('an exhausted single-object purge logs ORPHANED_OBJECT with the key', async () => {
    const { proc, errors } = build();
    await proc.onFailed(
      objectJob() && ({ ...objectJob(), attemptsMade: 10 } as any),
      new Error('AccessDenied'),
    );
    expect(errors.some((e) => e.startsWith(`ORPHANED_OBJECT ${key(1)}`))).toBe(
      true,
    );
  });

  it('never throws from the failure handler', async () => {
    const { proc, repo } = build();
    repo.save.mockRejectedValueOnce(new Error('db down'));
    await expect(
      proc.onFailed(erasureJob({}, { attemptsMade: 10 }), new Error('x')),
    ).resolves.toBeUndefined();
  });
});
