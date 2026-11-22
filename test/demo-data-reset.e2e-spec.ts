/**
 * Full DEMO DATA reset, against the real migrated schema (real foreign keys, the real immutable
 * ledger trigger, the real seeded RBAC catalogue and super admin).
 *
 * SAFETY OF THE TEST ITSELF: the reset deletes "every clinic", so each test passes every clinic it
 * did NOT create in `keepTenantIds`, and the suite refuses to run unless the database name says
 * e2e/test. Pre-existing data therefore cannot be touched.
 */
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  ResetRefusal,
  retryStoragePurge,
  runDemoDataReset,
  bindPredicate,
  type ResetOptions,
  type ResetReport,
} from '../src/maintenance/demo-reset/demo-data-reset';
import { FINANCE_GUARD_TRIGGERS } from '../src/modules/data-governance/finance-immutable-tables';
import type { ResetStorage } from '../src/maintenance/demo-reset/storage';

const TAG = randomUUID().slice(0, 6);

class FakeStorage implements ResetStorage {
  label = 'fake-bucket';
  objects = new Map<string, number[]>();
  failFor = new Set<string>();
  purged: string[] = [];
  extraPrefixes: string[] = [];
  put(tenantId: string, ...sizes: number[]) {
    this.objects.set(tenantId, sizes);
  }
  inventory(tenantId: string) {
    const o = this.objects.get(tenantId) ?? [];
    return Promise.resolve({
      objects: o.length,
      bytes: o.reduce((a, b) => a + b, 0),
    });
  }
  purge(tenantId: string) {
    if (this.failFor.has(tenantId))
      return Promise.reject(new Error('AccessDenied'));
    const n = (this.objects.get(tenantId) ?? []).length;
    this.objects.delete(tenantId);
    this.purged.push(tenantId);
    return Promise.resolve({ versionsRemoved: n });
  }
  topLevelPrefixes() {
    return Promise.resolve([...this.objects.keys(), ...this.extraPrefixes]);
  }
}

describe('Demo data reset — real schema', () => {
  let e2e: E2eApp;
  let dbName: string;
  const db = () => e2e.dataSource;
  const q = (sql: string, p: unknown[] = []) => db().query(sql, p);
  const n = async (sql: string, p: unknown[] = []) =>
    Number((await q(sql, p))[0].n);
  const created: string[] = [];
  const planIds: string[] = [];

  const clinic = async (label: string): Promise<OwnerFixture> => {
    const c = await createOwnerFixture(e2e, `ddr-${label}-${TAG}`);
    created.push(c.tenantId);
    return c;
  };
  const plan = async (name: string, featureKey?: string) => {
    const [r] = await q(
      `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
       VALUES ($1,'10.00','MONTHLY',true,false) RETURNING id`,
      [`${name} ${TAG}`],
    );
    planIds.push(r.id);
    if (featureKey)
      await q(
        `INSERT INTO feature_plans (feature_key, plan_id) VALUES ($1,$2)`,
        [featureKey, r.id],
      );
    return r.id as string;
  };
  const sub = async (tenantId: string, planId: string, status = 'ACTIVE') =>
    (
      await q(
        `INSERT INTO subscriptions ("tenantId","planId",status,starts_at,ends_at,auto_renew)
         VALUES ($1,$2,$3, now() - interval '5 days', now() + interval '9 days', false) RETURNING id`,
        [tenantId, planId, status],
      )
    )[0].id as string;
  const invoice = async (
    tenantId: string,
    subId: string,
    planId: string,
    o: { provider?: string | null; status?: string; ref?: string } = {},
  ) =>
    (
      await q(
        `INSERT INTO subscription_invoices
           (tenant_id, subscription_id, amount, status, period_start, period_end, currency,
            target_plan_id, provider, provider_reference, kind)
         VALUES ($1,$2,'50.00',$3, now() - interval '5 days', now() + interval '9 days','SAR',
                 $4,$5,$6,'INITIAL') RETURNING id`,
        [
          tenantId,
          subId,
          o.status ?? 'PAID',
          planId,
          o.provider ?? null,
          o.ref ?? null,
        ],
      )
    )[0].id as string;

  /** A clinic with data in many tables, including the immutable ledger and a stored file. */
  const fillClinic = async (c: OwnerFixture, p: string) => {
    const t = c.tenantId;
    const [branch] = await q(
      `INSERT INTO branches (name, "tenantId") VALUES ($1,$2) RETURNING id`,
      [`B ${TAG}`, t],
    );
    const [cust] = await q(
      `INSERT INTO customers (full_name, phone, "tenantId") VALUES ('Demo Patient', $1, $2) RETURNING id`,
      [`+9665${Math.floor(10000000 + Math.random() * 89999999)}`, t],
    );
    await q(
      `INSERT INTO appointments (start_at, end_at, "tenantId", "branchId", "customerId")
       VALUES (now(), now() + interval '30 minutes', $1, $2, $3)`,
      [t, branch.id, cust.id],
    );
    await q(
      `INSERT INTO customer_files (file_name, file_type, "customerId", "tenantId", storage_key)
       VALUES ('x.pdf','application/pdf',$1,$2,$3)`,
      [cust.id, t, `${t}/docs/${randomUUID()}.pdf`],
    );
    const [pay] = await q(
      `INSERT INTO payments (amount, currency, status, "tenantId", "customerId", gateway, paid_at)
       VALUES ('20.00','SAR','PAID',$1,$2,'noop', now()) RETURNING id`,
      [t, cust.id],
    );
    await q(
      `INSERT INTO refunds (amount, "tenantId", "paymentId", status) VALUES ('5.00',$1,$2,'DONE')`,
      [t, pay.id],
    );
    // The immutable ledger, with a gateway reference that PROVES test mode.
    await q(
      `INSERT INTO transactions (type, amount, status, "tenantId", "paymentId", gateway_transaction_id, raw_response)
       VALUES ('CHARGE','20.00','CAPTURED',$1,$2,$3,'{"live_mode": false}')`,
      [t, pay.id, `chg_TS${TAG}${t.slice(0, 4)}`],
    );
    await q(
      `INSERT INTO audit_logs (action, entity_type, "tenantId", "userId") VALUES ('X','customer',$1,$2)`,
      [t, c.userId],
    );
    const s = await sub(t, p);
    const inv = await invoice(t, s, p, {
      provider: 'stub',
      ref: `stub-${randomUUID()}`,
    });
    await q(
      `INSERT INTO subscription_invoice_lines (invoice_id, tenant_id, kind, amount_minor) VALUES ($1,$2,'PLAN',5000)`,
      [inv, t],
    );
    await q(
      `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month) VALUES ($1,$2,'2026-11')`,
      [t, s],
    );
    await q(
      `INSERT INTO trial_feedback (tenant_id, subscription_id, rating) VALUES ($1,$2,5)`,
      [t, s],
    );
    await q(
      `INSERT INTO tenant_payment_methods (tenant_id, provider, provider_customer_id, provider_card_id, provider_payment_agreement_id, source_invoice_id)
       VALUES ($1,'stub','cus',$2,'agr',$3)`,
      [t, `card-${randomUUID()}`, inv],
    );
    await q(
      `INSERT INTO tenant_storage_objects (storage_key, tenant_id, size_bytes, state) VALUES ($1,$2,100,'LIVE')`,
      [`${t}/docs/${randomUUID()}.pdf`, t],
    );
    return { subId: s, invoiceId: inv, customerId: cust.id };
  };

  /** Every clinic except `these` — what a test must pass as keepTenantIds. */
  const allExcept = async (these: string[]) =>
    (await q(`SELECT id::text AS id FROM tenants`))
      .map((r: { id: string }) => r.id)
      .filter((id: string) => !these.includes(id));

  const reset = async (
    mine: string[],
    o: Partial<ResetOptions> = {},
  ): Promise<ResetReport> =>
    runDemoDataReset(db(), {
      mode: 'dry-run',
      database: dbName,
      keepTenantIds: await allExcept(mine),
      storage: null,
      ...o,
    });

  /** Rows of every tenant-keyed table that still reference these clinics. */
  const leftovers = async (ids: string[]) => {
    const cols: { table_name: string; column_name: string }[] = await q(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name AND t.table_type='BASE TABLE'
        WHERE c.table_schema='public' AND c.column_name IN ('tenant_id','tenantId')
          AND c.table_name NOT IN ('deletion_evidence','data_subject_requests')`,
    );
    const out: string[] = [];
    for (const c of cols) {
      const k = await n(
        `SELECT count(*)::int n FROM "${c.table_name}" WHERE "${c.column_name}"::text = ANY($1::text[])`,
        [ids],
      );
      if (k) out.push(`${c.table_name}=${k}`);
    }
    return out;
  };
  const snapshot = async () => ({
    permissions: await n(`SELECT count(*)::int n FROM permissions`),
    systemRoles: await n(
      `SELECT count(*)::int n FROM roles WHERE "tenantId" IS NULL`,
    ),
    rolePerms: await n(`SELECT count(*)::int n FROM role_permissions`),
    platformUsers: await n(
      `SELECT count(*)::int n FROM users WHERE "tenantId" IS NULL`,
    ),
    specialties: await n(`SELECT count(*)::int n FROM specialties`),
    migrations: await n(`SELECT count(*)::int n FROM migrations`),
    contactLeads: await n(`SELECT count(*)::int n FROM contact_leads`),
  });

  beforeAll(async () => {
    e2e = await createE2eApp();
    [{ db: dbName }] = await q(`SELECT current_database() AS db`);
    if (!/e2e|test/i.test(dbName))
      throw new Error(
        `refusing to run the demo reset suite against "${dbName}"`,
      );
  }, 120_000);

  afterAll(async () => {
    await q(`DROP TABLE IF EXISTS zz_ddr_ref_nn`);
    await q(`DROP TABLE IF EXISTS zz_ddr_ref_nullable`);
    await q(`DELETE FROM contact_leads WHERE email LIKE $1`, [`%${TAG}%`]);
    try {
      // fixtures a failed test left behind: the tool under test removes them
      const left = (
        await q(
          `SELECT id::text AS id FROM tenants WHERE id = ANY($1::uuid[])`,
          [created],
        )
      ).map((r: { id: string }) => r.id);
      if (left.length)
        await runDemoDataReset(db(), {
          mode: 'apply',
          database: dbName,
          keepTenantIds: await allExcept(left),
          backupAttested: 'afterAll',
          skipStorage: true,
          releaseHeldTenantIds: left,
        });
      await q(`DELETE FROM feature_plans WHERE plan_id = ANY($1::uuid[])`, [
        planIds,
      ]);
      await q(`DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`, [
        planIds,
      ]);
    } finally {
      await e2e.app.close();
    }
  }, 60_000);

  it('dry run is exact and changes nothing; apply deletes every dependent row, keeps system data and the super admin, and a re-run is a no-op', async () => {
    const p1 = await plan('Demo One', `ddr_feat_${TAG}`);
    const p2 = await plan('Demo Two');
    const a = await clinic('a');
    const b = await clinic('b');
    const ka = await fillClinic(a, p1);
    await fillClinic(b, p2);
    // The kept clinic (everyone else) must come through whole: a clinic with data and a plan.
    const kept = await clinic('kept');
    const pk = await plan('Kept Plan');
    await fillClinic(kept, pk);
    // A platform-level audit row naming a demo user as actor: history stays, the actor is detached.
    const [platformAudit] = await q(
      `INSERT INTO audit_logs (action, entity_type, "tenantId", "userId") VALUES ('PLATFORM','tenant',NULL,$1) RETURNING id`,
      [a.userId],
    );
    await q(
      `INSERT INTO data_subject_requests (tenant_id, customer_id, type, status, due_at)
       VALUES ($1,$2,'ERASURE','OPEN', now())`,
      [a.tenantId, ka.customerId],
    ).catch(() => undefined);
    await q(
      `INSERT INTO contact_leads (full_name, email, subject, message) VALUES ('Lead', $1, 'demo', 'm')`,
      [`lead-${TAG}@example.test`],
    );

    const mine = [a.tenantId, b.tenantId];
    const sys = await snapshot();
    const keptBefore = await leftovers([kept.tenantId]);
    const storage = new FakeStorage();
    storage.put(a.tenantId, 100, 250); // existing files
    // b has NO files in storage: purging nothing must succeed.

    // ── dry run
    const dry = await reset(mine, { storage });
    expect(dry.mode).toBe('dry-run');
    expect(dry.selection.selectedIds.sort()).toEqual([...mine].sort());
    expect(dry.headline.clinics).toBe(2);
    expect(dry.headline.users).toBe(2);
    expect(dry.headline.clinicPatients_customers).toBe(2);
    expect(dry.headline.appointments).toBe(2);
    expect(dry.headline.subscriptions).toBe(2);
    expect(dry.headline.subscriptionInvoices).toBe(2);
    expect(dry.headline.patientPayments).toBe(2);
    expect(dry.headline.ledgerTransactions).toBe(2);
    expect(dry.storage.filesFound).toBe(2);
    expect(dry.storage.filesPurged).toBe(0);
    expect(storage.purged).toEqual([]);
    expect(dry.detachedReferences).toContainEqual({
      table: 'audit_logs',
      column: 'userId',
      rows: 1,
    });
    // the plan catalogue: both demo plans go, the kept clinic's plan stays and says why
    expect(dry.plans.deleted).toBeGreaterThanOrEqual(2);
    expect(dry.plans.kept.map((k) => k.id)).toContain(pk);
    // nothing changed
    expect(
      await n(
        `SELECT count(*)::int n FROM tenants WHERE id = ANY($1::uuid[])`,
        [mine],
      ),
    ).toBe(2);
    expect(
      await n(
        `SELECT count(*)::int n FROM subscription_plans WHERE id = ANY($1::uuid[])`,
        [[p1, p2]],
      ),
    ).toBe(2);
    expect(await leftovers(mine)).not.toEqual([]);
    expect(
      (
        await q(`SELECT "userId" FROM audit_logs WHERE id=$1`, [
          platformAudit.id,
        ])
      )[0].userId,
    ).toBe(a.userId);

    // ── apply is refused without a backup, and without storage unless told
    await expect(reset(mine, { mode: 'apply', storage })).rejects.toThrow(
      /backup/,
    );
    await expect(
      reset(mine, { mode: 'apply', backupAttested: 'snap-1', storage: null }),
    ).rejects.toThrow(/storage/);

    // ── apply
    const applied = await reset(mine, {
      mode: 'apply',
      storage,
      backupAttested: 'snap-test',
      operator: 'jest',
    });
    expect(applied.status).toBe('COMPLETED');
    expect(applied.backup).toMatchObject({
      kind: 'attested',
      location: 'snap-test',
    });
    expect(applied.headline.clinics).toBe(2);
    expect(applied.storage.filesPurged).toBe(2);
    expect(applied.storage.outcomes.map((o) => o.status).sort()).toEqual([
      'nothing_to_purge',
      'purged',
    ]);
    expect(await leftovers(mine)).toEqual([]);
    expect(
      await n(
        `SELECT count(*)::int n FROM subscription_plans WHERE id = ANY($1::uuid[])`,
        [[p1, p2]],
      ),
    ).toBe(0);
    expect(
      await n(
        `SELECT count(*)::int n FROM feature_plans WHERE plan_id = ANY($1::uuid[])`,
        [[p1, p2]],
      ),
    ).toBe(0);
    expect(
      await n(`SELECT count(*)::int n FROM subscription_plans WHERE id = $1`, [
        pk,
      ]),
    ).toBe(1);
    // history kept, actor detached; proof records and non-clinic data kept
    expect(
      (
        await q(`SELECT "userId" FROM audit_logs WHERE id=$1`, [
          platformAudit.id,
        ])
      )[0].userId,
    ).toBeNull();
    expect(await snapshot()).toEqual(sys);
    expect(await leftovers([kept.tenantId])).toEqual(keptBefore);
    // super admin intact and still able to be loaded with its role
    expect(
      await n(
        `SELECT count(*)::int n FROM users u JOIN user_roles ur ON ur."userId"=u.id JOIN roles r ON r.id=ur."roleId" WHERE r.slug='super_admin'`,
      ),
    ).toBeGreaterThanOrEqual(1);
    // the ledger guard is back and enabled
    expect(
      await n(
        `SELECT count(*)::int n FROM pg_trigger WHERE tgname='transactions_no_mutate' AND tgenabled='O'`,
      ),
    ).toBe(1);
    // evidence survives, holds counts and no clinic name
    const [ev] = await q(
      `SELECT status, backup, report::text AS report FROM demo_reset_runs WHERE id=$1`,
      [applied.evidenceId],
    );
    expect(ev.status).toBe('COMPLETED');
    expect(ev.report).not.toMatch(/E2E Clinic/);
    expect(ev.backup.location).toBe('snap-test');

    // ── a re-run is a no-op and corrupts nothing
    const again = await reset(mine, {
      mode: 'apply',
      storage,
      backupAttested: 'snap-test',
    });
    expect(again.status).toBe('COMPLETED');
    expect(again.selection.clinicsSelected).toBe(0);
    expect(Object.values(again.headline).every((v) => v === 0)).toBe(true);
    expect(await snapshot()).toEqual(sys);
    expect(await leftovers([kept.tenantId])).toEqual(keptBefore);
  }, 180_000);

  it('holds clinics whose gateway records are not proven test data, and a protected user can never be released', async () => {
    const p = await plan('Held Plan');
    const held = await clinic('held');
    const protectedClinic = await clinic('prot');
    const clean = await clinic('clean');
    const sh = await sub(held.tenantId, p);
    await invoice(held.tenantId, sh, p, {
      provider: 'tap',
      status: 'PAID',
      ref: `chg_LV${TAG}1234`,
    });
    await grantSystemRole(e2e, protectedClinic.userId, 'super_admin');
    await fillClinic(clean, await plan('Clean Plan'));
    const mine = [held.tenantId, protectedClinic.tenantId, clean.tenantId];

    const dry = await reset(mine, {
      releaseHeldTenantIds: [protectedClinic.tenantId],
    });
    expect(dry.selection.selectedIds).toEqual([clean.tenantId]);
    const byId = new Map(dry.selection.held.map((h) => [h.tenantId, h]));
    expect(byId.get(held.tenantId)?.reasons[0]).toMatchObject({
      code: 'UNVERIFIED_GATEWAY_RECORD',
      count: 1,
    });
    expect(JSON.stringify(byId.get(held.tenantId))).not.toContain(
      `chg_LV${TAG}1234`,
    ); // masked
    expect(byId.get(protectedClinic.tenantId)?.reasons[0].code).toBe(
      'PROTECTED_USER_IN_CLINIC',
    );
    expect(dry.excluded.some((e) => e.what.includes(held.tenantId))).toBe(true);

    await reset(mine, {
      mode: 'apply',
      backupAttested: 'snap',
      skipStorage: true,
    });
    expect(await leftovers([clean.tenantId])).toEqual([]);
    expect(
      await n(`SELECT count(*)::int n FROM subscriptions WHERE "tenantId"=$1`, [
        held.tenantId,
      ]),
    ).toBe(1);
    // the plan the held clinic still uses was NOT deleted
    expect(
      await n(`SELECT count(*)::int n FROM subscription_plans WHERE id=$1`, [
        p,
      ]),
    ).toBe(1);
    expect(
      await n(`SELECT count(*)::int n FROM users WHERE "tenantId"=$1`, [
        protectedClinic.tenantId,
      ]),
    ).toBe(1);

    // released by id after the operator checked the dashboard: now it goes (the protected clinic still does not)
    const rel = await reset(mine, {
      mode: 'apply',
      backupAttested: 'snap',
      skipStorage: true,
      releaseHeldTenantIds: [held.tenantId, protectedClinic.tenantId],
    });
    expect(rel.selection.selectedIds).toEqual([held.tenantId]);
    expect(rel.selection.released).toContain(held.tenantId);
    expect(await leftovers([held.tenantId])).toEqual([]);
    expect(
      await n(`SELECT count(*)::int n FROM subscription_plans WHERE id=$1`, [
        p,
      ]),
    ).toBe(0);
    expect(
      await n(`SELECT count(*)::int n FROM tenants WHERE id=$1`, [
        protectedClinic.tenantId,
      ]),
    ).toBe(1);
    // tidy: drop the super_admin grant, then let the reset remove this fixture clinic too
    await q(`DELETE FROM user_roles WHERE "userId"=$1`, [
      protectedClinic.userId,
    ]);
    await reset([protectedClinic.tenantId], {
      mode: 'apply',
      backupAttested: 'snap',
      skipStorage: true,
    });
    expect(await leftovers([protectedClinic.tenantId])).toEqual([]);
  }, 180_000);

  it('verified-test gateway records do not hold a clinic; a live-mode ledger row does', async () => {
    const p = await plan('Mode Plan');
    const test = await clinic('modetest');
    const live = await clinic('modelive');
    for (const [c, mode] of [
      [test, 'false'],
      [live, 'true'],
    ] as const) {
      const [pay] = await q(
        `INSERT INTO payments (amount, currency, status, "tenantId", gateway, paid_at) VALUES ('1.00','SAR','PAID',$1,'tap', now()) RETURNING id`,
        [c.tenantId],
      );
      await q(
        `UPDATE payments SET gateway_payment_id=$2, metadata=$3 WHERE id=$1`,
        [
          pay.id,
          `chg_${mode}${TAG}`,
          JSON.stringify({ live_mode: mode === 'true' }),
        ],
      );
      await q(
        `INSERT INTO transactions (type, amount, status, "tenantId", "paymentId", gateway_transaction_id, raw_response) VALUES ('CHARGE','1.00','CAPTURED',$1,$2,$3,$4)`,
        [
          c.tenantId,
          pay.id,
          `chg_${mode}${TAG}`,
          JSON.stringify({ live_mode: mode === 'true' }),
        ],
      );
    }
    await sub(test.tenantId, p);
    const dry = await reset([test.tenantId, live.tenantId]);
    expect(dry.selection.selectedIds).toEqual([test.tenantId]);
    expect(dry.selection.held.map((h) => h.tenantId)).toEqual([live.tenantId]);
    await reset([test.tenantId, live.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
    expect(await leftovers([test.tenantId])).toEqual([]);
    expect(
      await n(`SELECT count(*)::int n FROM transactions WHERE "tenantId"=$1`, [
        live.tenantId,
      ]),
    ).toBe(1);
    // clean the held clinic so later tests stay isolated (operator-style release)
    await reset([live.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
      releaseHeldTenantIds: [live.tenantId],
    });
    expect(await leftovers([live.tenantId])).toEqual([]);
  }, 180_000);

  it('rolls EVERYTHING back when any step fails, re-enables the ledger guard and records FAILED', async () => {
    const c = await clinic('boom');
    await fillClinic(c, await plan('Boom Plan'));
    const before = await leftovers([c.tenantId]);
    const plansBefore = await n(
      `SELECT count(*)::int n FROM subscription_plans`,
    );
    await expect(
      reset([c.tenantId], {
        mode: 'apply',
        backupAttested: 's',
        skipStorage: true,
        onStep: (t) => {
          if (t === 'customers') throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
    expect(await leftovers([c.tenantId])).toEqual(before);
    expect(await n(`SELECT count(*)::int n FROM subscription_plans`)).toBe(
      plansBefore,
    );
    expect(
      await n(
        `SELECT count(*)::int n FROM pg_trigger WHERE tgname='transactions_no_mutate' AND tgenabled='O'`,
      ),
    ).toBe(1);
    const [last] = await q(
      `SELECT status, report::text AS report FROM demo_reset_runs ORDER BY started_at DESC LIMIT 1`,
    );
    expect(last.status).toBe('FAILED');
    expect(last.report).toContain('boom');
    // and it still works afterwards (nothing left half-done)
    const ok = await reset([c.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
    expect(ok.status).toBe('COMPLETED');
    expect(await leftovers([c.tenantId])).toEqual([]);
  }, 180_000);

  it('removes a demo clinic with append-only finance history (spec 018 T132) and leaves every guard trigger enabled', async () => {
    const c = await clinic('fin');
    await fillClinic(c, await plan('Fin Plan'));
    const t = c.tenantId;
    const [branch] = await q(
      `INSERT INTO branches ("tenantId", name) VALUES ($1, 'Fin Branch') RETURNING id`,
      [t],
    );
    const [acct] = await q(
      `INSERT INTO treasury_accounts ("tenantId", kind, currency, name, "branchId") VALUES ($1,'CASH_BOX','SAR','Box',$2) RETURNING id, "branchId"`,
      [t, branch.id],
    );
    await q(
      `INSERT INTO treasury_movements ("tenantId","accountId",direction,amount,currency,category,occurred_at,business_date,source_type,source_key)
       VALUES ($1,$2,'IN',10,'SAR','PATIENT_COLLECTION',now(),CURRENT_DATE,'payment',$3)`,
      [t, acct.id, `ddr-${TAG}`],
    );
    const [closing] = await q(
      `INSERT INTO cash_closings ("tenantId","branchId","accountId",business_date) VALUES ($1,$2,$3,CURRENT_DATE) RETURNING id`,
      [t, acct.branchId, acct.id],
    );
    const [sub] = await q(
      `INSERT INTO cash_closing_submissions ("tenantId","cashClosingId",opening_amount,cash_in,cash_out,expected_amount,counted_amount,difference,idempotency_key)
       VALUES ($1,$2,0,10,0,10,10,0,$3) RETURNING id`,
      [t, closing.id, `ddr-sub-${TAG}`],
    );
    // The cycle: closing -> latest submission -> closing.
    await q(`UPDATE cash_closings SET latest_submission_id = $2 WHERE id = $1`, [
      closing.id,
      sub.id,
    ]);
    const [cat] = await q(
      `INSERT INTO expense_categories ("tenantId", key, name) VALUES ($1,$2,'Rent') RETURNING id`,
      [t, `ddr-${TAG}`],
    );
    await q(
      `INSERT INTO expenses ("tenantId","categoryId",amount,currency,incurred_on,payee,allocation)
       VALUES ($1,$2,5,'SAR',CURRENT_DATE,'Landlord','SHARED')`,
      [t, cat.id],
    );

    const res = await reset([t], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
    expect(res.status).toBe('COMPLETED');
    expect(await leftovers([t])).toEqual([]);
    expect(
      await n(
        `SELECT count(*)::int n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'O' AND tgrelid::regclass::text = ANY($1::text[])`,
        [FINANCE_GUARD_TRIGGERS.map((g) => g.table)],
      ),
    ).toBe(0);
    // The guards still bite after the reset.
    const [keepAcct] = await q(
      `SELECT id FROM treasury_movements LIMIT 1`,
    );
    if (keepAcct)
      await expect(
        q(`DELETE FROM treasury_movements WHERE id = $1`, [keepAcct.id]),
      ).rejects.toThrow(/append-only/);
  }, 180_000);

  it('a failed backup stops the run before a single row is deleted', async () => {
    const c = await clinic('nobackup');
    await fillClinic(c, await plan('NB Plan'));
    const before = await leftovers([c.tenantId]);
    await expect(
      reset([c.tenantId], {
        mode: 'apply',
        backup: () => Promise.reject(new Error('disk full')),
        skipStorage: true,
      }),
    ).rejects.toThrow(/Backup failed/);
    expect(await leftovers([c.tenantId])).toEqual(before);
    await reset([c.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
  }, 120_000);

  it('reports files that fail to purge per clinic (database already clean) and a retry finishes them', async () => {
    const good = await clinic('sgood');
    const bad = await clinic('sbad');
    const storage = new FakeStorage();
    storage.put(good.tenantId, 10);
    storage.put(bad.tenantId, 20, 30);
    storage.failFor.add(bad.tenantId);
    storage.extraPrefixes = ['not-a-known-clinic'];
    const r = await reset([good.tenantId, bad.tenantId], {
      mode: 'apply',
      storage,
      backupAttested: 's',
    });
    expect(r.status).toBe('PARTIAL');
    expect(r.storage.failed).toBe(1);
    expect(
      r.storage.outcomes.find((o) => o.tenantId === bad.tenantId)?.status,
    ).toBe('failed');
    expect(r.storage.unknownPrefixes).toContain('not-a-known-clinic');
    expect(await leftovers([good.tenantId, bad.tenantId])).toEqual([]);
    expect(storage.objects.has(good.tenantId)).toBe(false);
    expect(storage.objects.has(bad.tenantId)).toBe(true);
    const [ev] = await q(
      `SELECT status, storage_pending FROM demo_reset_runs WHERE id=$1`,
      [r.evidenceId],
    );
    expect(ev.status).toBe('PARTIAL');
    expect(ev.storage_pending).toEqual([bad.tenantId]);

    storage.failFor.clear();
    const retried = await retryStoragePurge(db(), storage);
    expect(retried).toContainEqual(
      expect.objectContaining({ tenantId: bad.tenantId, status: 'purged' }),
    );
    expect(storage.objects.has(bad.tenantId)).toBe(false);
    const [done] = await q(
      `SELECT status, storage_pending FROM demo_reset_runs WHERE id=$1`,
      [r.evidenceId],
    );
    expect(done).toMatchObject({ status: 'COMPLETED', storage_pending: [] });
  }, 120_000);

  it('detaches a nullable reference from a table that stays, and refuses a NOT NULL one without deleting anything', async () => {
    const c = await clinic('refs');
    const other = await clinic('refs-other'); // stays: its row points at the deleted clinic's user
    await q(
      `CREATE TABLE zz_ddr_ref_nullable (id serial PRIMARY KEY, tenant_id uuid REFERENCES tenants(id), user_id uuid REFERENCES users(id))`,
    );
    await q(
      `INSERT INTO zz_ddr_ref_nullable (tenant_id, user_id) VALUES ($1,$2)`,
      [other.tenantId, c.userId],
    );
    const dry = await reset([c.tenantId]);
    expect(dry.detachedReferences).toContainEqual({
      table: 'zz_ddr_ref_nullable',
      column: 'user_id',
      rows: 1,
    });
    await q(
      `CREATE TABLE zz_ddr_ref_nn (id serial PRIMARY KEY, tenant_id uuid REFERENCES tenants(id), user_id uuid NOT NULL REFERENCES users(id))`,
    );
    await q(`INSERT INTO zz_ddr_ref_nn (tenant_id, user_id) VALUES ($1,$2)`, [
      other.tenantId,
      c.userId,
    ]);
    await expect(
      reset([c.tenantId], {
        mode: 'apply',
        backupAttested: 's',
        skipStorage: true,
      }),
    ).rejects.toThrow(ResetRefusal);
    expect(
      await n(`SELECT count(*)::int n FROM users WHERE "tenantId"=$1`, [
        c.tenantId,
      ]),
    ).toBe(1);
    expect(
      await n(
        `SELECT count(*)::int n FROM zz_ddr_ref_nullable WHERE user_id IS NOT NULL`,
      ),
    ).toBe(1);
    await q(`DROP TABLE zz_ddr_ref_nn`);
    const ok = await reset([c.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
    expect(ok.status).toBe('COMPLETED');
    expect(
      await n(
        `SELECT count(*)::int n FROM zz_ddr_ref_nullable WHERE user_id IS NOT NULL`,
      ),
    ).toBe(0);
    expect(await n(`SELECT count(*)::int n FROM zz_ddr_ref_nullable`)).toBe(1); // the row itself stays: only the dangling reference is detached
    await q(`DROP TABLE zz_ddr_ref_nullable`);
    await reset([other.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
  }, 120_000);

  it('marketplace patient accounts are excluded unless explicitly included; discover lists without changing anything', async () => {
    const c = await clinic('mkt');
    const email = `mk-${TAG}@example.test`;
    await q(
      `INSERT INTO patients (email, full_name, password_hash) VALUES ($1,'Marketplace','x')`,
      [email],
    );
    const dry = await reset([c.tenantId]);
    expect(
      dry.excluded.find((e) => e.what.includes('marketplace'))?.count,
    ).toBeGreaterThanOrEqual(1);
    await reset([c.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
    });
    expect(
      await n(`SELECT count(*)::int n FROM patients WHERE email=$1`, [email]),
    ).toBe(1);

    const d = await reset([], { mode: 'discover' });
    expect(d.mode).toBe('discover');
    expect(d.clinics?.length).toBeGreaterThan(0);
    expect(d.planCatalogue).toBeDefined();
    expect(d.protectedUsers.length).toBeGreaterThanOrEqual(1);
    expect(
      d.protectedUsers.every((u) => !u.email || u.email.includes('***')),
    ).toBe(true);

    const c2 = await clinic('mkt2');
    await reset([c2.tenantId], {
      mode: 'apply',
      backupAttested: 's',
      skipStorage: true,
      includeMarketplacePatients: true,
    });
    expect(
      await n(`SELECT count(*)::int n FROM patients WHERE email=$1`, [email]),
    ).toBe(0);
  }, 120_000);

  it('binds the planner predicate to text arrays and refuses what it cannot bind', () => {
    expect(bindPredicate('"tenant_id" = :tenant')).toBe(
      '"tenant_id"::text = ANY($1::text[])',
    );
    expect(
      bindPredicate(
        '"fk" IN (SELECT "id" FROM "p" WHERE "tenantId" = :tenant)',
      ),
    ).toContain('"tenantId"::text = ANY($1::text[])');
    expect(() => bindPredicate('lower(x) = :tenant')).toThrow(ResetRefusal);
  });
});
