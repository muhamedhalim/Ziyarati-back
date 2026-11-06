import { OutboxJob } from '../../entities/Campaigns/OutboxJob';
import { JOB, QUEUE } from '../../queue/queue.constants';
import {
  MAX_ERASURE_KEYS_PER_JOB,
  STORAGE_PURGE_JOB_OPTS,
  StoragePurgeService,
  assertPurgeKey,
  erasurePurgeDedupeKey,
  objectPurgeDedupeKey,
} from './storage-purge.service';

/**
 * P2-05 - the API side of the purge: it only WRITES A REQUEST (an outbox row). These tests pin that it
 * never reaches S3, that it joins the caller's transaction, that it is idempotent, and that a key outside
 * the tenant can never be queued.
 */
const TENANT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const EVIDENCE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CUSTOMER = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const key = (n = 1) => `${TENANT}/customer-file/${n}.pdf`;

function fakeManager() {
  const inserted: Array<{
    entity: unknown;
    values: Record<string, unknown>;
    ignored: boolean;
  }> = [];
  const manager = {
    createQueryBuilder: () => {
      const state: {
        entity?: unknown;
        values?: Record<string, unknown>;
        ignored: boolean;
      } = {
        ignored: false,
      };
      const b: Record<string, unknown> = {
        insert: () => b,
        into: (e: unknown) => ((state.entity = e), b),
        values: (v: Record<string, unknown>) => ((state.values = v), b),
        orIgnore: () => ((state.ignored = true), b),
        execute: async () => {
          inserted.push({
            entity: state.entity,
            values: state.values!,
            ignored: state.ignored,
          });
        },
      };
      return b;
    },
  };
  return { manager, inserted };
}

function build() {
  const own = fakeManager();
  const dataSource = { manager: own.manager };
  const svc = new StoragePurgeService(dataSource as never);
  return { svc, own };
}

describe('assertPurgeKey', () => {
  it('accepts a key under the tenant prefix', () => {
    expect(() => assertPurgeKey(key(), TENANT)).not.toThrow();
  });

  it.each([
    ['another tenant', `${OTHER}/customer-file/1.pdf`],
    ['path traversal', `${TENANT}/../${OTHER}/1.pdf`],
    ['absolute path', `/${TENANT}/customer-file/1.pdf`],
    ['the bare prefix (would purge a whole tenant)', `${TENANT}/`],
    ['an empty key', ''],
    ['a non-string', 42 as unknown as string],
  ])('rejects %s', (_label, bad) => {
    expect(() => assertPurgeKey(bad, TENANT)).toThrow();
  });

  it('rejects a tenant id that is not a uuid, so a prefix can never widen to the whole bucket', () => {
    expect(() => assertPurgeKey('x/y.pdf', 'x')).toThrow();
    expect(() => assertPurgeKey('/y.pdf', '')).toThrow();
  });

  it('does not echo the offending key (it may belong to another tenant)', () => {
    try {
      assertPurgeKey(`${OTHER}/secret.pdf`, TENANT);
      throw new Error('should have thrown');
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(OTHER);
    }
  });
});

describe('dedupe keys', () => {
  it('are deterministic, hyphen-only (BullMQ rejects ":") and within the column length', () => {
    const a = objectPurgeDedupeKey(TENANT, key());
    expect(a).toBe(objectPurgeDedupeKey(TENANT, key()));
    expect(a).not.toContain(':');
    expect(a.length).toBeLessThanOrEqual(255);
    expect(erasurePurgeDedupeKey(EVIDENCE)).toBe(
      `storage-purge-erasure-${EVIDENCE}`,
    );
  });

  it('differ per object', () => {
    expect(objectPurgeDedupeKey(TENANT, key(1))).not.toBe(
      objectPurgeDedupeKey(TENANT, key(2)),
    );
  });
});

describe('StoragePurgeService.requestObjectPurge', () => {
  it('writes an outbox row for the storage-purge queue and nothing else', async () => {
    const { svc, own } = build();
    await svc.requestObjectPurge({
      key: key(),
      tenantId: TENANT,
      reason: 'orphan_upload',
    });
    expect(own.inserted).toHaveLength(1);
    const row = own.inserted[0];
    expect(row.entity).toBe(OutboxJob);
    expect(row.values).toMatchObject({
      queue: QUEUE.STORAGE_PURGE,
      job_name: JOB.STORAGE_PURGE_OBJECT,
      dedupe_key: objectPurgeDedupeKey(TENANT, key()),
      payload: { tenantId: TENANT, key: key(), reason: 'orphan_upload' },
      opts: STORAGE_PURGE_JOB_OPTS,
    });
  });

  it('is idempotent: the insert ignores a duplicate dedupe key', async () => {
    const { svc, own } = build();
    await svc.requestObjectPurge({
      key: key(),
      tenantId: TENANT,
      reason: 'orphan_upload',
    });
    expect(own.inserted[0].ignored).toBe(true);
  });

  it("joins the caller's transaction when a manager is passed (and does not use its own)", async () => {
    const { svc, own } = build();
    const tx = fakeManager();
    await svc.requestObjectPurge(
      {
        key: key(),
        tenantId: TENANT,
        reason: 'customer_file_delete',
        actorId: 'u1',
      },
      tx.manager as never,
    );
    expect(tx.inserted).toHaveLength(1);
    expect(tx.inserted[0].values.payload).toMatchObject({ actorId: 'u1' });
    expect(own.inserted).toHaveLength(0);
  });

  it('refuses a key from another tenant without writing anything', async () => {
    const { svc, own } = build();
    await expect(
      svc.requestObjectPurge({
        key: `${OTHER}/customer-file/1.pdf`,
        tenantId: TENANT,
        reason: 'customer_file_delete',
      }),
    ).rejects.toThrow();
    expect(own.inserted).toHaveLength(0);
  });

  it('retries for hours, not seconds, and keeps failed jobs for inspection', () => {
    expect(STORAGE_PURGE_JOB_OPTS.attempts).toBeGreaterThanOrEqual(10);
    expect(STORAGE_PURGE_JOB_OPTS.removeOnFail.age).toBeGreaterThanOrEqual(
      7 * 24 * 3600,
    );
  });
});

describe('StoragePurgeService.requestErasurePurge', () => {
  const base = {
    tenantId: TENANT,
    customerId: CUSTOMER,
    evidenceId: EVIDENCE,
    requestId: 'dsr-1',
    clinical: 'erase' as const,
    startedAt: '2026-11-06T00:00:00.000Z',
  };

  it('writes ONE outbox row carrying every key, inside the erasure transaction', async () => {
    const { svc, own } = build();
    const tx = fakeManager();
    await svc.requestErasurePurge(
      { ...base, keys: [key(1), key(2)] },
      tx.manager as never,
    );
    expect(tx.inserted).toHaveLength(1);
    expect(tx.inserted[0].values).toMatchObject({
      queue: QUEUE.STORAGE_PURGE,
      job_name: JOB.STORAGE_PURGE_ERASURE,
      dedupe_key: erasurePurgeDedupeKey(EVIDENCE),
      payload: {
        tenantId: TENANT,
        evidenceId: EVIDENCE,
        requestId: 'dsr-1',
        keys: [key(1), key(2)],
      },
    });
    expect(own.inserted).toHaveLength(0);
  });

  it('rejects the whole request if ANY key is outside the tenant (nothing written)', async () => {
    const { svc } = build();
    const tx = fakeManager();
    await expect(
      svc.requestErasurePurge(
        { ...base, keys: [key(1), `${OTHER}/customer-file/9.pdf`] },
        tx.manager as never,
      ),
    ).rejects.toThrow();
    expect(tx.inserted).toHaveLength(0);
  });

  it('fails instead of silently truncating an oversized key list', async () => {
    const { svc } = build();
    const tx = fakeManager();
    const keys = Array.from({ length: MAX_ERASURE_KEYS_PER_JOB + 1 }, (_, i) =>
      key(i),
    );
    await expect(
      svc.requestErasurePurge({ ...base, keys }, tx.manager as never),
    ).rejects.toThrow();
    expect(tx.inserted).toHaveLength(0);
  });

  it('writes nothing when there are no keys', async () => {
    const { svc } = build();
    const tx = fakeManager();
    await svc.requestErasurePurge({ ...base, keys: [] }, tx.manager as never);
    expect(tx.inserted).toHaveLength(0);
  });

  it('rejects malformed ids', async () => {
    const { svc } = build();
    const tx = fakeManager();
    await expect(
      svc.requestErasurePurge(
        { ...base, evidenceId: 'nope', keys: [key()] },
        tx.manager as never,
      ),
    ).rejects.toThrow();
  });
});
