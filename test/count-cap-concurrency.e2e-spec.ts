/**
 * Real-PostgreSQL concurrency proof for BAO-06 — count-based plan caps.
 *
 * TR-003a: concurrency cannot be certified from mocks. Same pattern as
 * `max-users-concurrency.e2e-spec.ts` (FND-007).
 *
 * The bug: `CustomerService.create`, `BranchService.create` and
 * `FileUploadService.register` read the tenant's current count, asserted it
 * against the plan cap, and only THEN inserted — the check and the insert were
 * never one atomic step. N concurrent creates all counted the same pre-insert
 * total, all saw room, and all inserted: the cap was exceeded by up to N-1.
 *
 * `UsageService.withCountCap` now locks the tenant row (FOR NO KEY UPDATE),
 * counts UNDER the lock and inserts in the same transaction. Each scenario
 * leaves exactly TWO free slots and fires TEN concurrent creates: exactly two
 * must be admitted, eight refused (422), and the stored total must equal the cap.
 */
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  cleanupTenant,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  setPaidMode,
  resetBillingMode,
  cleanupSubscriptionFixture,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { CustomerService } from '../src/modules/crm/customer.service';
import { BranchService } from '../src/modules/tenant/branch.service';
import { FileUploadService } from '../src/modules/platform/file-upload.service';
import { StorageService } from '../src/modules/storage/storage.service';
import { installInMemoryS3 } from './utils/in-memory-s3';
import { UsageService } from '../src/modules/subscription-billing/usage.service';
import { countResource } from '../src/modules/subscription-billing/resource-counts';

const PARALLEL = 10;
const FREE_SLOTS = 2;

describe('Count-cap concurrency (BAO-06, container-backed) — real Postgres', () => {
  let e2e: E2eApp;
  let customers: CustomerService;
  let branches: BranchService;
  let files: FileUploadService;
  let storage: StorageService;
  let usage: UsageService;

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
    const get = <T>(t: new (...a: never[]) => T): T =>
      e2e.moduleRef.get(t, { strict: false });
    customers = get(CustomerService);
    branches = get(BranchService);
    files = get(FileUploadService);
    usage = get(UsageService);
    // SUB-09: storage is metered on the bytes actually stored, so the upload path is the real one.
    installInMemoryS3(e2e.app);
    storage = get(StorageService);
  }, 90_000);

  afterAll(async () => {
    // The billing-mode flip is process-wide — undo it before closing.
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  async function cleanup(owner: SubscribedOwnerFixture): Promise<void> {
    await e2e.dataSource.query(`DELETE FROM file_uploads WHERE "tenantId" = $1`, [
      owner.tenantId,
    ]);
    await e2e.dataSource.query(`DELETE FROM customers WHERE "tenantId" = $1`, [
      owner.tenantId,
    ]);
    await cleanupSubscriptionFixture(e2e, owner.tenantId, owner.planId);
    await cleanupTenant(e2e, owner.tenantId);
  }

  const count = async (table: string, tenantId: string): Promise<number> =>
    Number(
      (
        (await e2e.dataSource.query(
          `SELECT count(*)::text AS n FROM "${table}" WHERE "tenantId" = $1${
            table === 'file_uploads' ? '' : ' AND deleted_at IS NULL'
          }`,
          [tenantId],
        )) as Array<{ n: string }>
      )[0].n,
    );

  const setPlan = (planId: string, column: string, value: number) =>
    e2e.dataSource.query(
      `UPDATE subscription_plans SET ${column} = $2 WHERE id = $1`,
      [planId, value],
    );

  const settle = async (jobs: Array<Promise<unknown>>) => {
    const results = await Promise.allSettled(jobs);
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const refused = results.filter(
      (r) =>
        r.status === 'rejected' &&
        (r.reason as { code?: string }).code === 'USAGE_LIMIT_EXCEEDED',
    ).length;
    const other = results.filter(
      (r) =>
        r.status === 'rejected' &&
        (r.reason as { code?: string }).code !== 'USAGE_LIMIT_EXCEEDED',
    );
    return { ok, refused, other };
  };

  it('customers: ten concurrent creates with two slots free admit exactly two', async () => {
    const owner = await createSubscribedOwnerFixture(e2e, 'cap-customers', {});
    const existing = await count('customers', owner.tenantId);
    await setPlan(owner.planId, 'max_customers', existing + FREE_SLOTS);

    const { ok, refused, other } = await settle(
      Array.from({ length: PARALLEL }, (_, i) =>
        customers.create(owner.tenantId, {
          full_name: `Cap Patient ${i}`,
          phone: `+96655000${String(100 + i)}`,
        } as never),
      ),
    );

    expect(other.map((o) => (o as PromiseRejectedResult).reason)).toEqual([]);
    expect(ok).toBe(FREE_SLOTS);
    expect(refused).toBe(PARALLEL - FREE_SLOTS);
    expect(await count('customers', owner.tenantId)).toBe(existing + FREE_SLOTS);
    await cleanup(owner);
  });

  it('branches: ten concurrent creates with two slots free admit exactly two', async () => {
    const owner = await createSubscribedOwnerFixture(e2e, 'cap-branches', {});
    const existing = await count('branches', owner.tenantId);
    await setPlan(owner.planId, 'max_branches', existing + FREE_SLOTS);

    const { ok, refused, other } = await settle(
      Array.from({ length: PARALLEL }, (_, i) =>
        branches.create(owner.tenantId, {
          name: `Cap Branch ${i}`,
          address: `${i} Test Street`,
        } as never),
      ),
    );

    expect(other.map((o) => (o as PromiseRejectedResult).reason)).toEqual([]);
    expect(ok).toBe(FREE_SLOTS);
    expect(refused).toBe(PARALLEL - FREE_SLOTS);
    expect(await count('branches', owner.tenantId)).toBe(existing + FREE_SLOTS);
    await cleanup(owner);
  });

  it('stored bytes: ten concurrent uploads with room for two admit exactly two', async () => {
    const owner = await createSubscribedOwnerFixture(e2e, 'cap-files', {});
    const size = 1000;
    await setPlan(owner.planId, 'max_storage_bytes', size * FREE_SLOTS);
    await setPlan(owner.planId, 'max_uploaded_files', size * FREE_SLOTS);
    const pdf = () => {
      const b = Buffer.alloc(size, 0x20);
      Buffer.from(`%PDF-1.4
%${randomUUID()}
`).copy(b);
      return b;
    };

    const { ok, refused, other } = await settle(
      Array.from({ length: PARALLEL }, () =>
        storage.upload({
          tenantId: owner.tenantId,
          docType: 'cap_files',
          originalName: 'cap.pdf',
          mimeType: 'application/pdf',
          size,
          buffer: pdf(),
        }),
      ),
    );

    expect(other.map((o) => (o as PromiseRejectedResult).reason)).toEqual([]);
    expect(ok).toBe(FREE_SLOTS);
    expect(refused).toBe(PARALLEL - FREE_SLOTS);
    expect(
      Number(
        (
          await e2e.dataSource.query(
            `SELECT bytes FROM tenant_storage_usage WHERE tenant_id = $1`,
            [owner.tenantId],
          )
        )[0].bytes,
      ),
    ).toBe(size * FREE_SLOTS);
    await cleanup(owner);
  });

  it('registered files: the declared size is not a way to consume or dodge the cap', async () => {
    const owner = await createSubscribedOwnerFixture(e2e, 'cap-register', {});
    await setPlan(owner.planId, 'max_storage_bytes', 1000);
    await setPlan(owner.planId, 'max_uploaded_files', 1000);
    const results = await settle(
      Array.from({ length: PARALLEL }, (_, i) =>
        files.register(owner.tenantId, {
          file_name: `ref-${i}.pdf`,
          file_url: `https://files.example.com/${randomUUID()}.pdf`,
          file_type: 'application/pdf',
          file_size: 40_000_000, // far over the cap, but nothing is stored by it
        } as never),
      ),
    );
    expect(results.other.map((o) => (o as PromiseRejectedResult).reason)).toEqual([]);
    expect(results.ok).toBe(PARALLEL);
    expect(await count('file_uploads', owner.tenantId)).toBe(PARALLEL);
    await cleanup(owner);
  });

  // Regression guards: the ordinary paths are untouched.
  it('a create well under the cap still succeeds, and an unlimited plan admits concurrent creates', async () => {
    const owner = await createSubscribedOwnerFixture(e2e, 'cap-normal', {});
    await setPlan(owner.planId, 'max_customers', 100);
    const created = await customers.create(owner.tenantId, {
      full_name: 'Roomy Patient',
      phone: '+966550009999',
    } as never);
    expect(created.id).toBeTruthy();

    await setPlan(owner.planId, 'max_customers', null as never);
    const unlimited = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        customers.create(owner.tenantId, {
          full_name: `Unlimited ${i}`,
          phone: `+96655001${String(100 + i)}`,
        } as never),
      ),
    );
    expect(unlimited.every((r) => r.status === 'fulfilled')).toBe(true);
    await cleanup(owner);
  });

  // ── Lock before the cap is resolved ──────────────────────────────────────
  // A clinic paying during its trial: a create that saw "no cap" must not insert
  // after the plan has taken effect.

  /** A clinic in its free trial that has picked a plan and not paid yet. */
  async function trialClinic(label: string): Promise<SubscribedOwnerFixture> {
    const owner = await createSubscribedOwnerFixture(e2e, label, {});
    await e2e.dataSource.query(
      `UPDATE subscriptions SET status = 'PENDING_PAYMENT' WHERE id = $1`,
      [owner.subscriptionId],
    );
    await e2e.dataSource.query(
      `UPDATE tenants SET trial_started_at = now() - interval '1 day',
                          trial_ends_at = now() + interval '5 days'
        WHERE id = $1`,
      [owner.tenantId],
    );
    return owner;
  }

  /** TRUE once some session is blocked waiting for a tenant row lock. */
  async function someoneWaitsForTheLock(): Promise<boolean> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [{ n }] = (await e2e.dataSource.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FOR NO KEY UPDATE%'`,
      )) as Array<{ n: number }>;
      if (n > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  /**
   * Starts `create` while another transaction holds the tenant lock and activates
   * the plan, then commits. Returns what became of the create.
   */
  async function createDuringActivation(
    owner: SubscribedOwnerFixture,
    create: () => Promise<unknown>,
  ): Promise<unknown> {
    const activation = e2e.dataSource.createQueryRunner();
    await activation.connect();
    await activation.startTransaction();
    let outcome: Promise<unknown>;
    try {
      await activation.query(
        `SELECT id FROM tenants WHERE id = $1 FOR NO KEY UPDATE`,
        [owner.tenantId],
      );
      await activation.query(
        `UPDATE subscriptions SET status = 'ACTIVE' WHERE id = $1`,
        [owner.subscriptionId],
      );
      await activation.query(
        `UPDATE tenants SET trial_ends_at = clock_timestamp() - interval '1 second'
          WHERE id = $1`,
        [owner.tenantId],
      );
      outcome = create().then(
        () => 'created',
        (e: { code?: string }) => e.code,
      );
      expect(await someoneWaitsForTheLock()).toBe(true);
      await activation.commitTransaction();
    } finally {
      if (activation.isTransactionActive) {
        await activation.rollbackTransaction();
      }
      await activation.release();
    }
    return outcome;
  }

  it('a branch create racing an activation waits for it, then is capped by the new plan', async () => {
    const owner = await trialClinic('cap-race-branch');
    const existing = await count('branches', owner.tenantId);
    await setPlan(owner.planId, 'max_branches', existing);

    await expect(
      createDuringActivation(owner, () =>
        branches.create(owner.tenantId, {
          name: 'Late Branch',
          address: '1 Race Street',
        } as never),
      ),
    ).resolves.toBe('USAGE_LIMIT_EXCEEDED');
    expect(await count('branches', owner.tenantId)).toBe(existing);
    await cleanup(owner);
  });

  it('a seat check racing an activation waits for it, then is capped by the new plan', async () => {
    const owner = await trialClinic('cap-race-seat');
    await setPlan(
      owner.planId,
      'max_users',
      await countResource(e2e.dataSource, owner.tenantId, 'employees'),
    );

    await expect(
      createDuringActivation(owner, () =>
        e2e.dataSource.transaction((manager) =>
          usage.assertUserSeatWithinLimit(owner.tenantId, manager),
        ),
      ),
    ).resolves.toBe('USAGE_LIMIT_EXCEEDED');
    await cleanup(owner);
  });

  // Every create now queues on the tenant lock, so the one holding it must never
  // need a second connection: with more callers than the pool has, it would starve.
  it('an uncapped clinic can create more at once than the pool has connections', async () => {
    const owner = await trialClinic('cap-burst');
    const burst = 40;
    const existing = await count('branches', owner.tenantId);

    const results = await Promise.allSettled(
      Array.from({ length: burst }, (_, i) =>
        branches.create(owner.tenantId, {
          name: `Burst Branch ${i}`,
          address: `${i} Burst Street`,
        } as never),
      ),
    );

    expect(
      results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : [])),
    ).toEqual([]);
    expect(await count('branches', owner.tenantId)).toBe(existing + burst);
    await cleanup(owner);
  });
});
