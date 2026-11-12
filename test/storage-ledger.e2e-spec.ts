/**
 * Subscription audit 2026-11-11, SUB-09 — storage enforced on the bytes the SERVER stored.
 *
 * Real Postgres + the real `StorageService` / `UsageService` / ledger over an in-memory S3 (only the
 * network edge is faked). Proves:
 *   - a clinic's storage is the real byte count of what was uploaded, whatever the caller declared;
 *   - N concurrent uploads at the limit admit exactly what fits, and nothing over-limit reaches S3;
 *   - a failed PUT gives its bytes back; a delete frees them once; repeats never double-count;
 *   - system-written objects are counted but never refused; clinics with no plan quota are not blocked;
 *   - the registered-file route ignores the declared size entirely;
 *   - reconciliation finds and repairs every kind of drift; the backfill is idempotent and resumable;
 *   - a reservation orphaned by a crash is resolved against the bucket;
 *   - one clinic's ledger is never touched by another's.
 */
import { randomUUID } from 'node:crypto';

import {
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  cleanupSubscriptionFixture,
  createSubscribedOwnerFixture,
  resetBillingMode,
  setPaidMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { installInMemoryS3, type InMemoryS3 } from './utils/in-memory-s3';
import { StorageService } from '../src/modules/storage/storage.service';
import { StorageLedgerService } from '../src/modules/storage/storage-ledger.service';
import { StorageLedgerReconcileService } from '../src/modules/storage/storage-ledger-reconcile.service';
import { FileUploadService } from '../src/modules/platform/file-upload.service';

const SIZE = 2_000;
const PARALLEL = 10;
const FREE_SLOTS = 2;

/** A valid PDF-shaped buffer of exactly `bytes` bytes (distinct content per call). */
const pdf = (bytes = SIZE): Buffer => {
  const b = Buffer.alloc(bytes, 0x20);
  Buffer.from(`%PDF-1.4\n%${randomUUID()}\n`).copy(b);
  return b;
};

describe('Storage ledger (SUB-09) — real Postgres, in-memory S3', () => {
  let e2e: E2eApp;
  let s3: InMemoryS3;
  let storage: StorageService;
  let ledger: StorageLedgerService;
  let reconcile: StorageLedgerReconcileService;
  let files: FileUploadService;
  const owners: SubscribedOwnerFixture[] = [];
  const plain: string[] = [];

  const db = () => e2e.dataSource;

  async function planned(label: string, bytes: number | null) {
    const o = await createSubscribedOwnerFixture(e2e, `sl-${label}`, {});
    owners.push(o);
    for (const col of ['max_storage_bytes', 'max_uploaded_files']) {
      await db().query(
        `UPDATE subscription_plans SET ${col} = $2 WHERE id = $1`,
        [o.planId, bytes],
      );
    }
    return o;
  }
  const upload = (
    tenantId: string,
    over: Partial<{
      buffer: Buffer;
      size: number;
      quota: 'enforce' | 'exempt';
    }> = {},
  ) => {
    const buffer = over.buffer ?? pdf();
    return storage.upload({
      tenantId,
      docType: 'ledger_test',
      originalName: 'doc.pdf',
      mimeType: 'application/pdf',
      size: over.size ?? buffer.length,
      buffer,
      quota: over.quota,
    });
  };
  const used = (tenantId: string) => ledger.usedBytes(tenantId);
  const s3Keys = (tenantId: string) =>
    [...s3.objects.keys()].filter((k) => k.startsWith(`${tenantId}/`));
  const settle = async (jobs: Array<Promise<unknown>>) => {
    const results = await Promise.allSettled(jobs);
    return {
      ok: results.filter((r) => r.status === 'fulfilled').length,
      refused: results.filter(
        (r) =>
          r.status === 'rejected' &&
          (r.reason as { code?: string }).code === 'USAGE_LIMIT_EXCEEDED',
      ).length,
      other: results
        .filter(
          (r) =>
            r.status === 'rejected' &&
            (r.reason as { code?: string }).code !== 'USAGE_LIMIT_EXCEEDED',
        )
        .map((r) => (r as PromiseRejectedResult).reason),
    };
  };
  /** An object that reached the bucket without going through the gateway. */
  const putDirect = (tenantId: string, bytes = SIZE) => {
    const key = `${tenantId}/legacy/${randomUUID()}.pdf`;
    s3.objects.set(key, { body: pdf(bytes), contentType: 'application/pdf' });
    return key;
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    s3 = installInMemoryS3(e2e.app);
    const get = <T>(t: new (...a: never[]) => T): T =>
      e2e.moduleRef.get(t, { strict: false });
    storage = get(StorageService);
    ledger = get(StorageLedgerService);
    reconcile = get(StorageLedgerReconcileService);
    files = get(FileUploadService);
    await setPaidMode(e2e);
  }, 120_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    for (const o of owners) {
      await cleanupSubscriptionFixture(e2e, o.tenantId, o.planId).catch(
        () => undefined,
      );
      await cleanupTenant(e2e, o.tenantId).catch(() => undefined);
    }
    for (const id of plain) await cleanupTenant(e2e, id).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  // ───────────────────────── real bytes, not declared ───────────────────────── //

  it('counts the bytes it actually stored, whatever size the caller declared', async () => {
    const o = await planned('real', null);
    const stored = await upload(o.tenantId, { buffer: pdf(3_000), size: 1 });
    expect(stored.size).toBe(3_000);
    expect(await used(o.tenantId)).toBe(3_000);
    const row = (
      await db().query(
        `SELECT size_bytes, state, source FROM tenant_storage_objects WHERE storage_key = $1`,
        [stored.storageKey],
      )
    )[0];
    expect(row).toMatchObject({
      size_bytes: '3000',
      state: 'LIVE',
      source: 'upload',
    });
  });

  it('refuses an upload that would pass the plan, stores nothing, and a later smaller one fits', async () => {
    const o = await planned('refuse', 5_000);
    await upload(o.tenantId, { buffer: pdf(3_000) });
    await expect(
      upload(o.tenantId, { buffer: pdf(3_000) }),
    ).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
    expect(s3Keys(o.tenantId)).toHaveLength(1);
    expect(await used(o.tenantId)).toBe(3_000);
    await upload(o.tenantId, { buffer: pdf(2_000) }); // exactly fills the plan
    expect(await used(o.tenantId)).toBe(5_000);
    await expect(
      upload(o.tenantId, { buffer: pdf(1_000) }),
    ).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
  });

  it('the lower of the two plan byte-columns binds', async () => {
    const o = await planned('lower', 100_000);
    await db().query(
      `UPDATE subscription_plans SET max_uploaded_files = $2 WHERE id = $1`,
      [o.planId, 2_500],
    );
    await expect(
      upload(o.tenantId, { buffer: pdf(3_000) }),
    ).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
    await upload(o.tenantId, { buffer: pdf(2_000) });
  });

  // ─────────────────────────────── concurrency ─────────────────────────────── //

  it('ten concurrent uploads with room for two admit exactly two', async () => {
    const o = await planned('race', SIZE * FREE_SLOTS);
    const { ok, refused, other } = await settle(
      Array.from({ length: PARALLEL }, () => upload(o.tenantId)),
    );
    expect(other).toEqual([]);
    expect(ok).toBe(FREE_SLOTS);
    expect(refused).toBe(PARALLEL - FREE_SLOTS);
    expect(s3Keys(o.tenantId)).toHaveLength(FREE_SLOTS);
    expect(await used(o.tenantId)).toBe(SIZE * FREE_SLOTS);
    expect((await ledger.sumRows(o.tenantId)).bytes).toBe(SIZE * FREE_SLOTS);
  });

  // ─────────────────────────── failure and lifecycle ─────────────────────────── //

  it('a failed PUT gives its bytes back, and the upload can be retried', async () => {
    const o = await planned('failput', SIZE);
    const client = (
      storage as unknown as {
        client: { send: (c: unknown) => Promise<unknown> };
      }
    ).client;
    const original = client.send.bind(client);
    let fail = true;
    client.send = async (cmd: unknown) => {
      if (fail && (cmd as object).constructor.name === 'PutObjectCommand') {
        throw new Error('S3 unavailable');
      }
      return original(cmd);
    };
    try {
      await expect(upload(o.tenantId)).rejects.toThrow('S3 unavailable');
      expect(await used(o.tenantId)).toBe(0);
      expect(
        await db().query(
          `SELECT 1 FROM tenant_storage_objects WHERE tenant_id = $1`,
          [o.tenantId],
        ),
      ).toHaveLength(0);
      fail = false;
      await upload(o.tenantId); // fits only because the failed attempt released its bytes
      expect(await used(o.tenantId)).toBe(SIZE);
    } finally {
      client.send = original;
    }
  });

  it('a delete frees the bytes once; deleting again changes nothing', async () => {
    const o = await planned('del', null);
    const a = await upload(o.tenantId);
    await upload(o.tenantId);
    expect(await used(o.tenantId)).toBe(SIZE * 2);
    await storage.deleteObject(a.storageKey, o.tenantId);
    expect(await used(o.tenantId)).toBe(SIZE);
    await storage.deleteObject(a.storageKey, o.tenantId);
    await ledger.recordDeleted(a.storageKey, o.tenantId);
    expect(await used(o.tenantId)).toBe(SIZE);
    expect((await ledger.usage(o.tenantId)).objects).toBe(1);
  });

  it('a retried reservation of the same key counts once', async () => {
    const o = await planned('dupe', null);
    const key = `${o.tenantId}/ledger_test/${randomUUID()}.pdf`;
    for (let i = 0; i < 3; i++) {
      await ledger.reserve({
        tenantId: o.tenantId,
        key,
        size: SIZE,
        quota: 'enforce',
      });
    }
    expect(await used(o.tenantId)).toBe(SIZE);
    await ledger.release(key);
    await ledger.release(key);
    expect(await used(o.tenantId)).toBe(0);
  });

  it('purging a whole prefix (offboarding) clears the clinic’s ledger', async () => {
    const o = await planned('purge', null);
    await upload(o.tenantId);
    await upload(o.tenantId);
    await storage.purgeTenantPrefix(o.tenantId);
    expect(await used(o.tenantId)).toBe(0);
    expect((await ledger.sumRows(o.tenantId)).objects).toBe(0);
  });

  // ───────────────────────── who is (not) limited ───────────────────────── //

  it('system-written objects are counted but never refused', async () => {
    const o = await planned('exempt', SIZE);
    await upload(o.tenantId);
    await expect(upload(o.tenantId)).rejects.toMatchObject({
      code: 'USAGE_LIMIT_EXCEEDED',
    });
    await upload(o.tenantId, { quota: 'exempt' }); // over the plan, still stored
    expect(await used(o.tenantId)).toBe(SIZE * 2);
    expect(s3Keys(o.tenantId)).toHaveLength(2);
  });

  it('a clinic with no plan quota (approved, no subscription) is counted but not blocked', async () => {
    const c = await createOwnerFixture(e2e, 'sl-noplan');
    plain.push(c.tenantId);
    await upload(c.tenantId);
    await upload(c.tenantId);
    expect(await used(c.tenantId)).toBe(SIZE * 2);
  });

  it('the registered-file route ignores the declared size entirely', async () => {
    const o = await planned('register', SIZE * 2);
    await upload(o.tenantId); // real usage: half the plan
    // A huge declared size neither consumes nor bypasses anything: nothing is stored by it.
    const row = await files.register(o.tenantId, {
      file_name: 'ref.pdf',
      file_url: `https://files.example.com/${randomUUID()}.pdf`,
      file_type: 'application/pdf',
      file_size: 49 * 1024 * 1024,
    } as never);
    expect(row.id).toBeTruthy();
    expect(await used(o.tenantId)).toBe(SIZE);
    // Once real storage is over the cap, registering is refused — and a declared size of 0 cannot hide it.
    await upload(o.tenantId, { quota: 'exempt' });
    await upload(o.tenantId, { quota: 'exempt' });
    await expect(
      files.register(o.tenantId, {
        file_name: 'ref2.pdf',
        file_url: `https://files.example.com/${randomUUID()}.pdf`,
        file_size: 0,
      } as never),
    ).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
    expect((await files.storageUsage(o.tenantId)).totalBytes).toBe(SIZE * 3);
  });

  // ───────────────────────────── reconciliation ───────────────────────────── //

  it('verify reports each kind of drift, and repair fixes it', async () => {
    const o = await planned('recon', null);
    const a = await upload(o.tenantId); // fine
    const b = await upload(o.tenantId); // will vanish from the bucket
    const c = await upload(o.tenantId); // will change size in the bucket
    const stray = putDirect(o.tenantId, 777); // never went through the gateway
    s3.objects.delete(b.storageKey);
    s3.objects.get(c.storageKey)!.body = pdf(SIZE + 500);
    await db().query(
      `UPDATE tenant_storage_usage SET bytes = bytes + 123 WHERE tenant_id = $1`,
      [o.tenantId],
    ); // the running total itself is wrong

    const report = await reconcile.reconcileTenant(o.tenantId, false);
    expect(report.ok).toBe(false);
    expect(report.missingInLedger).toMatchObject({
      count: 1,
      bytes: 777,
      sample: [stray],
    });
    expect(report.missingInBucket).toMatchObject({
      count: 1,
      bytes: SIZE,
      sample: [b.storageKey],
    });
    expect(report.sizeMismatch).toMatchObject({
      count: 1,
      sample: [c.storageKey],
    });
    expect(report.aggregateDriftBytes).toBe(123);
    // Read-only: nothing changed.
    expect((await ledger.sumRows(o.tenantId)).bytes).toBe(SIZE * 3);

    const fixed = await reconcile.reconcileTenant(o.tenantId, true);
    expect(fixed.ok).toBe(true);
    const after = await reconcile.reconcileTenant(o.tenantId, false);
    expect(after.ok).toBe(true);
    expect(after.s3Bytes).toBe(SIZE + (SIZE + 500) + 777);
    expect(after.ledgerBytes).toBe(after.s3Bytes);
    expect(await used(o.tenantId)).toBe(after.s3Bytes);
    expect(a.storageKey).toBeTruthy();
  });

  it('backfill: a dry run writes nothing; apply adds the legacy objects; a re-run adds none', async () => {
    const o = await planned('backfill', null);
    for (let i = 0; i < 5; i++) putDirect(o.tenantId, 1_000 + i);
    const dry = await reconcile.backfillTenant(o.tenantId, { apply: false });
    expect(dry).toMatchObject({
      scannedObjects: 5,
      newObjects: 5,
      newBytes: 5_010,
    });
    expect(await used(o.tenantId)).toBe(0);

    const applied = await reconcile.backfillTenant(o.tenantId, { apply: true });
    expect(applied).toMatchObject({ newObjects: 5, newBytes: 5_010 });
    expect(await used(o.tenantId)).toBe(5_010);

    const again = await reconcile.backfillTenant(o.tenantId, { apply: true });
    expect(again).toMatchObject({
      scannedObjects: 5,
      newObjects: 0,
      newBytes: 0,
    });
    expect(await used(o.tenantId)).toBe(5_010);
    expect((await reconcile.reconcileTenant(o.tenantId)).ok).toBe(true);
  });

  it('backfill resumes from the page it stopped at, without double counting', async () => {
    const o = await planned('resume', null);
    for (let i = 0; i < 7; i++) putDirect(o.tenantId, 100);
    // Page size is 1000 in production; shrink it for the test through the listing call.
    const original = storage.listTenantObjects.bind(storage);
    jest
      .spyOn(storage, 'listTenantObjects')
      .mockImplementation((t, token) => original(t, token, 3));
    let stopAt: string | undefined;
    await expect(
      reconcile.backfillTenant(o.tenantId, {
        apply: true,
        onPage: (token) => {
          stopAt = token;
          if (token) throw new Error('operator hit Ctrl-C');
        },
      }),
    ).rejects.toThrow('Ctrl-C');
    expect(await used(o.tenantId)).toBe(300); // first page of 3 was committed
    expect(stopAt).toBeDefined();

    const rest = await reconcile.backfillTenant(o.tenantId, {
      apply: true,
      resumeToken: stopAt,
    });
    expect(rest.newObjects).toBe(4);
    expect(await used(o.tenantId)).toBe(700);
    jest.restoreAllMocks();
    expect((await reconcile.reconcileTenant(o.tenantId)).ok).toBe(true);
  });

  it('a backfill never resurrects an object deleted while it ran, and never crosses clinics', async () => {
    const a = await planned('iso-a', null);
    const b = await planned('iso-b', null);
    const key = putDirect(a.tenantId, 500);
    // Deleted after the listing was taken but before the batch was written:
    await storage.deleteObject(key, a.tenantId);
    const r = await ledger.backfillBatch(a.tenantId, [{ key, size: 500 }]);
    expect(r.inserted).toBe(0);
    expect(await used(a.tenantId)).toBe(0);
    // A key under another clinic's prefix is ignored.
    const foreign = putDirect(b.tenantId, 900);
    const cross = await ledger.backfillBatch(a.tenantId, [
      { key: foreign, size: 900 },
    ]);
    expect(cross.inserted).toBe(0);
    expect(await used(a.tenantId)).toBe(0);
    expect(await used(b.tenantId)).toBe(0);
  });

  it('resolves a reservation orphaned by a crash against the bucket', async () => {
    const o = await planned('orphan', null);
    const present = `${o.tenantId}/ledger_test/${randomUUID()}.pdf`;
    const absent = `${o.tenantId}/ledger_test/${randomUUID()}.pdf`;
    s3.objects.set(present, {
      body: pdf(1_500),
      contentType: 'application/pdf',
    });
    await ledger.reserve({
      tenantId: o.tenantId,
      key: present,
      size: SIZE,
      quota: 'enforce',
    });
    await ledger.reserve({
      tenantId: o.tenantId,
      key: absent,
      size: SIZE,
      quota: 'enforce',
    });
    expect(await used(o.tenantId)).toBe(SIZE * 2);
    // Fresh reservations are left alone (their PUT may be in flight)…
    expect(await reconcile.sweepReservations(10 * 60_000)).toMatchObject({
      promoted: 0,
      released: 0,
    });
    await db().query(
      `UPDATE tenant_storage_objects SET created_at = now() - interval '1 hour' WHERE tenant_id = $1`,
      [o.tenantId],
    );
    // …stale ones are decided by what the bucket actually holds.
    const out = await reconcile.sweepReservations(10 * 60_000);
    expect(out).toMatchObject({ promoted: 1, released: 1, resized: 1 });
    expect(await used(o.tenantId)).toBe(1_500);
    const states = await db().query(
      `SELECT storage_key, state FROM tenant_storage_objects WHERE tenant_id = $1`,
      [o.tenantId],
    );
    expect(states).toEqual([{ storage_key: present, state: 'LIVE' }]);
  });

  it('reports bucket prefixes that belong to no clinic', async () => {
    const stray = `${randomUUID()}/orphan/x.pdf`;
    s3.objects.set(stray, { body: pdf(100) });
    expect(await reconcile.unknownPrefixes()).toContain(stray.split('/')[0]);
    s3.objects.delete(stray);
  });

  it('the ledger tables reject impossible rows', async () => {
    const o = await planned('checks', null);
    await expect(
      db().query(
        `INSERT INTO tenant_storage_objects (storage_key, tenant_id, size_bytes, state)
         VALUES ($1, $2, 1, 'LIVE')`,
        [`${randomUUID()}/x.pdf`, o.tenantId], // another clinic's prefix
      ),
    ).rejects.toThrow();
    await expect(
      db().query(
        `INSERT INTO tenant_storage_objects (storage_key, tenant_id, size_bytes, state)
         VALUES ($1, $2, -1, 'LIVE')`,
        [`${o.tenantId}/x.pdf`, o.tenantId],
      ),
    ).rejects.toThrow();
  });
});
