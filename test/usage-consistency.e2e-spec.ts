/**
 * Usage dashboard == enforcement (subscription audit 2026-11-11, "usage dashboard consistency").
 *
 * For every plan-capped resource this puts the clinic into a state full of lookalikes - soft-deleted
 * rows, platform accounts, training-file chunks, deleted objects - then proves that
 *   (1) the platform usage dashboard's `used` figure,
 *   (2) the shared count rule (`countResource`, also behind the plan-fit check), and
 *   (3) the point where the REAL create path refuses
 * are the same number. A dashboard that read "5 of 5" while the server admitted a sixth (or refused a
 * fifth) is exactly what this guards against.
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
import { installInMemoryS3 } from './utils/in-memory-s3';
import { BranchService } from '../src/modules/tenant/branch.service';
import { CustomerService } from '../src/modules/crm/customer.service';
import { UsageService } from '../src/modules/subscription-billing/usage.service';
import { StorageService } from '../src/modules/storage/storage.service';
import { StorageLedgerService } from '../src/modules/storage/storage-ledger.service';
import { PlatformUsageService } from '../src/modules/platform-usage/platform-usage.service';
import { AiKnowledgeBaseService } from '../src/modules/ai/ai-knowledge-base.service';
import {
  countResource,
  RESOURCE_COUNT_RULES,
} from '../src/modules/subscription-billing/resource-counts';
import { findPlanMisfits } from '../src/modules/subscription-billing/plan-fit';
import { TenantEntitlementLedgerService } from '../src/modules/subscription-billing/tenant-entitlement-ledger.service';
import type { ResourceMetric } from '../src/modules/subscription-billing/usage-metric';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';

const pdf = (bytes: number): Buffer => {
  const b = Buffer.alloc(bytes, 0x20);
  Buffer.from(`%PDF-1.4\n%${randomUUID()}\n`).copy(b);
  return b;
};

describe('Usage dashboard == enforcement - real Postgres', () => {
  let e2e: E2eApp;
  let branches: BranchService;
  let customers: CustomerService;
  let usage: UsageService;
  let storage: StorageService;
  let ledger: StorageLedgerService;
  let dashboard: PlatformUsageService;
  let knowledge: AiKnowledgeBaseService;
  const owners: SubscribedOwnerFixture[] = [];
  const helperTenants: string[] = [];
  const db = () => e2e.dataSource;

  async function clinic(label: string, features: string[] = []) {
    const o = await createSubscribedOwnerFixture(
      e2e,
      `uc-${label}`,
      {},
      features,
    );
    owners.push(o);
    return o;
  }
  const setLimit = (planId: string, column: string, value: number | null) =>
    db().query(`UPDATE subscription_plans SET ${column} = $2 WHERE id = $1`, [
      planId,
      value,
    ]);
  /** What the super-admin dashboard shows for this clinic and metric. */
  async function shown(tenantId: string, metric: string): Promise<number> {
    const detail = await dashboard.tenantDetail(tenantId);
    const cell = detail.metrics.find((m) => m.key === metric);
    if (!cell) throw new Error(`dashboard has no "${metric}" cell`);
    return cell.used;
  }
  const refused = async (p: Promise<unknown>) =>
    p.then(
      () => false,
      (e: { code?: string }) => {
        if (e.code === 'USAGE_LIMIT_EXCEEDED') return true;
        throw e;
      },
    );

  beforeAll(async () => {
    e2e = await createE2eApp();
    installInMemoryS3(e2e.app);
    const get = <T>(t: new (...a: never[]) => T): T =>
      e2e.moduleRef.get(t, { strict: false });
    branches = get(BranchService);
    customers = get(CustomerService);
    usage = get(UsageService);
    storage = get(StorageService);
    ledger = get(StorageLedgerService);
    dashboard = get(PlatformUsageService);
    knowledge = get(AiKnowledgeBaseService);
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
    for (const id of helperTenants)
      await cleanupTenant(e2e, id).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  it('every enforced resource has exactly one counting rule, and the registry reads it', () => {
    for (const metric of [
      'branches',
      'employees',
      'customers',
      'knowledgeBaseFiles',
      'trainingFiles',
      'storageBytes',
      'uploadedFiles',
    ] as ResourceMetric[]) {
      expect(RESOURCE_COUNT_RULES[metric]).toBeDefined();
    }
  });

  it('branches: a deleted branch is not counted - dashboard, rule and the cap agree', async () => {
    const o = await clinic('branches');
    const created: string[] = [];
    for (let i = 0; i < 3; i++) {
      created.push(
        (
          await branches.create(o.tenantId, {
            name: `UC Branch ${i}`,
            address: `${i} Test St`,
          } as never)
        ).id,
      );
    }
    await db().query(`UPDATE branches SET deleted_at = now() WHERE id = $1`, [
      created[0],
    ]);

    const live = await countResource(db(), o.tenantId, 'branches');
    expect(await shown(o.tenantId, 'branches')).toBe(live);
    // At a cap equal to the live figure the next create is refused; one more and it is admitted.
    await setLimit(o.planId, 'max_branches', live);
    expect(
      await refused(
        branches.create(o.tenantId, { name: 'Over', address: 'x' } as never),
      ),
    ).toBe(true);
    await setLimit(o.planId, 'max_branches', live + 1);
    expect(
      await refused(
        branches.create(o.tenantId, { name: 'Fits', address: 'x' } as never),
      ),
    ).toBe(false);
  });

  it('patients: soft-deleted patients are not counted', async () => {
    const o = await clinic('customers');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(
        (
          await customers.create(o.tenantId, {
            full_name: `UC Patient ${i}`,
            phone: `+9665510${String(1000 + i)}`,
          } as never)
        ).id,
      );
    }
    await db().query(`UPDATE customers SET deleted_at = now() WHERE id = $1`, [
      ids[0],
    ]);

    const live = await countResource(db(), o.tenantId, 'customers');
    expect(live).toBe(2);
    expect(await shown(o.tenantId, 'customers')).toBe(live);
    await setLimit(o.planId, 'max_customers', live);
    expect(
      await refused(
        customers.create(o.tenantId, {
          full_name: 'Over',
          phone: '+966551099999',
        } as never),
      ),
    ).toBe(true);
    await setLimit(o.planId, 'max_customers', live + 1);
    expect(
      await refused(
        customers.create(o.tenantId, {
          full_name: 'Fits',
          phone: '+966551099998',
        } as never),
      ),
    ).toBe(false);
  });

  it('seats: platform accounts and deleted users are not seats; deactivated staff still are', async () => {
    const o = await clinic('seats');
    // Three more people, relabelled into this clinic: a real colleague, a deactivated colleague, a
    // deleted one - plus the two accounts the platform creates for itself.
    const move = async (label: string, email: string, extra = '') => {
      const h = await createOwnerFixture(e2e, `uc-seat-${label}`);
      helperTenants.push(h.tenantId);
      await db().query(
        `UPDATE users SET "tenantId" = $1, email = $2 ${extra} WHERE id = $3`,
        [o.tenantId, email, h.userId],
      );
    };
    const tag = randomUUID().slice(0, 8);
    await move('colleague', `colleague-${tag}@clinic.test`);
    await move(
      'inactive',
      `inactive-${tag}@clinic.test`,
      ', is_active = false',
    );
    await move('deleted', `deleted-${tag}@clinic.test`, ', deleted_at = now()');
    await move('bot', `bot-${tag}@bot.internal`);
    await move('integration', `integrations+${tag}@service.invalid`);

    const seats = await countResource(db(), o.tenantId, 'employees');
    // owner + colleague + inactive (deleted, bot and integration accounts excluded)
    expect(seats).toBe(3);
    expect(await shown(o.tenantId, 'employees')).toBe(seats);

    const admit = () =>
      db().transaction((m) => usage.assertUserSeatWithinLimit(o.tenantId, m));
    await setLimit(o.planId, 'max_users', seats);
    expect(await refused(admit())).toBe(true);
    await setLimit(o.planId, 'max_users', seats + 1);
    expect(await refused(admit())).toBe(false);
  });

  it('knowledge entries: the chunks of a training file are not entries the clinic wrote', async () => {
    const o = await clinic('kb', ['ai.assistant']);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(
        (
          await knowledge.create(o.tenantId, {
            content: `UC fact number ${i} ${randomUUID()}`,
            sourceType: 'manual',
          } as never)
        ).id,
      );
    }
    await db().query(
      `UPDATE ai_knowledge_bases SET source_type = 'training_file' WHERE id = $1`,
      [ids[0]],
    );

    const written = await countResource(db(), o.tenantId, 'knowledgeBaseFiles');
    expect(written).toBe(2);
    expect(await shown(o.tenantId, 'knowledgeBaseFiles')).toBe(written);
    await setLimit(o.planId, 'max_knowledge_base_files', written);
    expect(
      await refused(
        knowledge.create(o.tenantId, {
          content: `UC over ${randomUUID()}`,
          sourceType: 'manual',
        } as never),
      ),
    ).toBe(true);
    await setLimit(o.planId, 'max_knowledge_base_files', written + 1);
    expect(
      await refused(
        knowledge.create(o.tenantId, {
          content: `UC fits ${randomUUID()}`,
          sourceType: 'manual',
        } as never),
      ),
    ).toBe(false);
  });

  it('storage: deleted objects and declared sizes are not counted - dashboard, ledger and the cap agree', async () => {
    const o = await clinic('storage');
    const put = (bytes: number) =>
      storage.upload({
        tenantId: o.tenantId,
        docType: 'uc_storage',
        originalName: 'f.pdf',
        mimeType: 'application/pdf',
        size: 1, // a lie: only the stored bytes count
        buffer: pdf(bytes),
      });
    const a = await put(3_000);
    await put(2_000);
    await put(1_000);
    await storage.deleteObject(a.storageKey, o.tenantId); // 3_000 gone

    const real = 3_000; // 2_000 + 1_000
    expect(await ledger.usedBytes(o.tenantId)).toBe(real);
    expect(await countResource(db(), o.tenantId, 'storageBytes')).toBe(real);
    expect(await shown(o.tenantId, 'storageBytes')).toBe(real);
    expect(await shown(o.tenantId, 'uploadedFiles')).toBe(real);

    await setLimit(o.planId, 'max_storage_bytes', real);
    await setLimit(o.planId, 'max_uploaded_files', real);
    expect(await refused(put(64))).toBe(true);
    await setLimit(o.planId, 'max_storage_bytes', real + 500);
    await setLimit(o.planId, 'max_uploaded_files', real + 500);
    expect(await refused(put(500))).toBe(false);
    expect(await refused(put(64))).toBe(true);
  });

  it('the downgrade check counts the same way as the dashboard', async () => {
    const o = await clinic('fit');
    await customers.create(o.tenantId, {
      full_name: 'Fit A',
      phone: '+966551088881',
    } as never);
    const c = await customers.create(o.tenantId, {
      full_name: 'Fit B',
      phone: '+966551088882',
    } as never);
    await db().query(`UPDATE customers SET deleted_at = now() WHERE id = $1`, [
      c.id,
    ]);
    const shownCustomers = await shown(o.tenantId, 'customers');
    expect(shownCustomers).toBe(1);

    const plans = db().getRepository(SubscriptionPlan);
    const target = plans.create({
      max_customers: shownCustomers,
    } as never) as unknown as SubscriptionPlan;
    expect(await findPlanMisfits(db(), o.tenantId, target)).toEqual([]);
    const tighter = plans.create({
      max_customers: shownCustomers - 1,
    } as never) as unknown as SubscriptionPlan;
    expect(await findPlanMisfits(db(), o.tenantId, tighter)).toEqual([
      {
        limit: 'max_customers',
        current: shownCustomers,
        max: shownCustomers - 1,
      },
    ]);
  });

  it('plan fit and the create refusal agree on the effective limit (override + purchased capacity)', async () => {
    const o = await clinic('effective');
    await setLimit(o.planId, 'max_branches', 1);
    await db().query(
      `INSERT INTO tenant_usage_limit_overrides ("tenantId", metric, override_limit, is_active)
       VALUES ($1, 'branches', 2, true)`,
      [o.tenantId],
    );
    await new TenantEntitlementLedgerService(db()).grant({
      tenantId: o.tenantId,
      metric: 'branches',
      kind: 'capacity',
      amountUnits: 1,
      reason: 'admin_grant',
    });
    const plan = () =>
      db()
        .getRepository(SubscriptionPlan)
        .findOneByOrFail({ id: o.planId });
    const add = (name: string) =>
      refused(
        branches.create(o.tenantId, { name, address: 'x' } as never),
      );

    // Effective limit 3 = max(plan 1, override 2) + 1 bought.
    while ((await countResource(db(), o.tenantId, 'branches')) < 3) {
      expect(await add(`UC Effective ${randomUUID()}`)).toBe(false);
    }
    expect(await add('UC Effective over')).toBe(true);
    expect(await findPlanMisfits(db(), o.tenantId, await plan())).toEqual([]);

    // Lower the plan's raises away and both see the same excess.
    await db().query(
      `DELETE FROM tenant_usage_limit_overrides WHERE "tenantId" = $1`,
      [o.tenantId],
    );
    expect(await findPlanMisfits(db(), o.tenantId, await plan())).toEqual([
      { limit: 'max_branches', current: 3, max: 2 },
    ]);
  });

  it("one clinic's rows never appear in another's figures", async () => {
    const a = await clinic('iso-a');
    const b = await clinic('iso-b');
    await customers.create(a.tenantId, {
      full_name: 'Only A',
      phone: '+966551077771',
    } as never);
    expect(await shown(a.tenantId, 'customers')).toBe(1);
    expect(await shown(b.tenantId, 'customers')).toBe(0);
    await storage.upload({
      tenantId: a.tenantId,
      docType: 'uc_iso',
      originalName: 'a.pdf',
      mimeType: 'application/pdf',
      size: 1,
      buffer: pdf(777),
    });
    expect(await shown(a.tenantId, 'storageBytes')).toBe(777);
    expect(await shown(b.tenantId, 'storageBytes')).toBe(0);
  });
});
