/**
 * One-time DEMO trial-plan cleanup, against the real migrated schema (real foreign keys, real
 * partial unique indexes). Proves both halves of the requirement:
 *   - demo plans, their subscriptions (live, trial and soft-deleted), invoices + lines, usage,
 *     trial messages and feedback are removed, with no orphan left behind;
 *   - real or unprovable data is NOT removed: real-gateway invoices, mixed plans, plans another
 *     subscription still points at, reconciliation-linked invoices — and clinics, users and saved
 *     cards are untouched. After the cleanup the general delete guard still refuses real plans.
 */
import { randomUUID } from 'node:crypto';

import {
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  analysePlans,
  discoverTrialCandidates,
  planIdsByNamePattern,
  runCleanup,
} from '../src/maintenance/trial-plan-cleanup';
import { PlanAdminService } from '../src/modules/subscription-billing/plan-admin.service';

const TAG = randomUUID().slice(0, 6);

describe('Trial plan cleanup — real schema', () => {
  let e2e: E2eApp;
  const tenants: OwnerFixture[] = [];
  const planIds: string[] = [];
  const featureKeys: string[] = [];
  const db = () => e2e.dataSource;
  const q = (sql: string, p: unknown[] = []) => db().query(sql, p);
  const n = async (sql: string, p: unknown[] = []) =>
    Number((await q(sql, p))[0].n);

  const clinic = async (label: string) => {
    const c = await createOwnerFixture(e2e, `tpc-${label}-${TAG}`);
    tenants.push(c);
    return c;
  };
  const plan = async (name: string, price = '0.00') => {
    const [r] = await q(
      `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
       VALUES ($1, $2, 'MONTHLY', true, false) RETURNING id`,
      [`${name} ${TAG}`, price],
    );
    planIds.push(r.id);
    return r.id as string;
  };
  const sub = async (
    tenantId: string,
    planId: string,
    status: string,
    opts: { pending?: string; deleted?: boolean } = {},
  ) =>
    (
      await q(
        `INSERT INTO subscriptions ("tenantId","planId",pending_plan_id,status,starts_at,ends_at,auto_renew,deleted_at)
         VALUES ($1,$2,$3,$4, now() - interval '5 days', now() + interval '9 days', false, $5) RETURNING id`,
        [
          tenantId,
          planId,
          opts.pending ?? null,
          status,
          opts.deleted ? new Date() : null,
        ],
      )
    )[0].id as string;
  const invoice = async (
    tenantId: string,
    subId: string,
    planId: string,
    o: {
      provider?: string | null;
      status?: string;
      ref?: string;
      charge?: string;
    } = {},
  ) =>
    (
      await q(
        `INSERT INTO subscription_invoices
           (tenant_id, subscription_id, amount, status, period_start, period_end, currency,
            target_plan_id, provider, provider_reference, checkout_charge_id, kind)
         VALUES ($1,$2,'50.00',$3, now() - interval '5 days', now() + interval '9 days','SAR',
                 $4,$5,$6,$7,'INITIAL') RETURNING id`,
        [
          tenantId,
          subId,
          o.status ?? 'PAID',
          planId,
          o.provider ?? null,
          o.ref ?? null,
          o.charge ?? null,
        ],
      )
    )[0].id as string;
  const line = (tenantId: string, invoiceId: string) =>
    q(
      `INSERT INTO subscription_invoice_lines (invoice_id, tenant_id, kind, amount_minor) VALUES ($1,$2,'PLAN',5000)`,
      [invoiceId, tenantId],
    );
  const usage = (tenantId: string, subId: string, month: string) =>
    q(
      `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month) VALUES ($1,$2,$3)`,
      [tenantId, subId, month],
    );
  const exists = async (table: string, id: string) =>
    (await n(`SELECT count(*)::int n FROM ${table} WHERE id = $1`, [id])) === 1;

  beforeAll(async () => {
    e2e = await createE2eApp();
  }, 120_000);

  afterAll(async () => {
    const tids = tenants.map((t) => t.tenantId);
    await q(
      `DELETE FROM payment_reconciliation_exceptions WHERE provider_object_id LIKE $1`,
      [`%${TAG}%`],
    );
    await q(
      `DELETE FROM subscription_invoice_lines WHERE tenant_id = ANY($1::uuid[])`,
      [tids],
    );
    await q(
      `DELETE FROM subscription_invoices WHERE tenant_id = ANY($1::text[])`,
      [tids],
    );
    await q(
      `DELETE FROM subscription_usage WHERE tenant_id = ANY($1::text[])`,
      [tids],
    );
    await q(`DELETE FROM trial_feedback WHERE tenant_id = ANY($1::uuid[])`, [
      tids,
    ]);
    await q(
      `DELETE FROM trial_engagement_messages WHERE tenant_id = ANY($1::uuid[])`,
      [tids],
    );
    await q(
      `DELETE FROM tenant_payment_methods WHERE tenant_id = ANY($1::uuid[])`,
      [tids],
    );
    await q(`DELETE FROM subscriptions WHERE "tenantId" = ANY($1::uuid[])`, [
      tids,
    ]);
    for (const t of tenants) await cleanupTenant(e2e, t.tenantId);
    await q(`DELETE FROM feature_plans WHERE feature_key = ANY($1::text[])`, [
      featureKeys,
    ]);
    await q(`DROP TRIGGER IF EXISTS zz_tpc_trg ON subscription_plans`);
    await q(`DROP FUNCTION IF EXISTS zz_tpc_fn()`);
    await q(`DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`, [
      planIds,
    ]);
    await e2e.app.close();
  }, 60_000);

  it('removes demo plans with every dependent row, keeps real / mixed / referenced data, and leaves no orphan', async () => {
    // ── demo plan T1: a live ACTIVE sub (status is not proof), a TRIAL sub, a soft-deleted one,
    //    a stub-gateway paid invoice with a line, usage, trial rows, a saved card pointing at the invoice
    const t1 = await plan('Trial One');
    const cA = await clinic('a');
    const cB = await clinic('b');
    const sA = await sub(cA.tenantId, t1, 'ACTIVE');
    const sB = await sub(cB.tenantId, t1, 'TRIAL');
    const sOld = await sub(cA.tenantId, t1, 'CANCELLED', { deleted: true });
    const invA = await invoice(cA.tenantId, sA, t1, {
      provider: 'stub',
      ref: `stub-${TAG}`,
    });
    await line(cA.tenantId, invA);
    await usage(cA.tenantId, sA, '2026-11');
    await usage(cB.tenantId, sB, '2026-11');
    await q(
      `INSERT INTO trial_engagement_messages (tenant_id, subscription_id, stage, sequence, due_at, trial_ends_at)
       VALUES ($1,$2,'WELCOME',1, now(), now() + interval '9 days')`,
      [cB.tenantId, sB],
    );
    await q(
      `INSERT INTO trial_feedback (tenant_id, subscription_id, rating) VALUES ($1,$2,5)`,
      [cB.tenantId, sB],
    );
    const [card] = await q(
      `INSERT INTO tenant_payment_methods (tenant_id, provider, provider_customer_id, provider_card_id,
         provider_payment_agreement_id, source_invoice_id)
       VALUES ($1,'stub','cus','card-${TAG}','agr',$2) RETURNING id`,
      [cA.tenantId, invA],
    );

    // ── demo plan T2: an unpaid, gateway-less OPEN invoice only
    const t2 = await plan('Trial Two');
    const cC = await clinic('c');
    const sC = await sub(cC.tenantId, t2, 'ACTIVE');
    const invC = await invoice(cC.tenantId, sC, t2, {
      provider: 'noop',
      status: 'OPEN',
    });

    // ── a feature restricted ONLY to T1 (must stay restricted) and one shared with a kept plan
    const real = await plan('Real Paid', '299.00');
    const onlyKey = `tpc_only_${TAG}`;
    const sharedKey = `tpc_shared_${TAG}`;
    featureKeys.push(onlyKey, sharedKey);
    await q(
      `INSERT INTO feature_plans (feature_key, plan_id) VALUES ($1,$2),($3,$2),($3,$4)`,
      [onlyKey, t1, sharedKey, real],
    );

    // ── REAL plan: a real Tap payment. Not selected for cleanup, and must survive it.
    const cD = await clinic('d');
    const sD = await sub(cD.tenantId, real, 'ACTIVE');
    const invD = await invoice(cD.tenantId, sD, real, {
      provider: 'tap',
      ref: `chg_${TAG}`,
    });

    // ── MIXED plan: selected, but one of its subscriptions has a real Tap payment → held WHOLE
    const mixed = await plan('Trial Mixed');
    const cE = await clinic('e');
    const cF = await clinic('f');
    const sE = await sub(cE.tenantId, mixed, 'ACTIVE');
    const sF = await sub(cF.tenantId, mixed, 'CANCELLED');
    const invF = await invoice(cF.tenantId, sF, mixed, {
      provider: 'tap',
      ref: `chg_m_${TAG}`,
    });

    // ── REFERENCED plan: a subscription on a kept plan has it scheduled as its next plan → held
    const t3 = await plan('Trial Referenced');
    const cG = await clinic('g');
    const keep2 = await plan('Kept Two', '99.00');
    const sG2 = await sub(cG.tenantId, keep2, 'ACTIVE', { pending: t3 });

    // ── RECONCILIATION-linked plan: a stub invoice whose charge id a reconciliation exception names
    const t4 = await plan('Trial Reconciled');
    const cH = await clinic('h');
    const sH = await sub(cH.tenantId, t4, 'ACTIVE');
    const invH = await invoice(cH.tenantId, sH, t4, {
      provider: 'stub',
      ref: `recon-${TAG}`,
    });
    await q(
      `INSERT INTO payment_reconciliation_exceptions (kind, provider, provider_object_id)
       VALUES ('UNKNOWN_CHARGE','tap',$1)`,
      [`recon-${TAG}`],
    );

    const protectedBefore = {
      tenants: await n(`SELECT count(*)::int n FROM tenants`),
      users: await n(`SELECT count(*)::int n FROM users`),
    };
    const selected = [t1, t2, mixed, t3, t4];

    // ── dry run first: exact report, nothing changes
    const dry = await runCleanup(db().manager, {
      planIds: selected,
      apply: false,
    });
    expect(dry.applied).toBe(false);
    expect(await exists('subscription_plans', t1)).toBe(true);
    expect(await exists('subscriptions', sA)).toBe(true);
    const verdict = (id: string) => dry.plans.find((p) => p.id === id)!;
    expect(verdict(t1).verdict).toBe('DELETE');
    expect(verdict(t2).verdict).toBe('DELETE');
    expect(verdict(mixed).blockers.map((b) => b.code)).toEqual([
      'REAL_MONEY_INVOICE',
    ]);
    expect(verdict(t3).blockers.map((b) => b.code)).toEqual([
      'SCHEDULED_FROM_OTHER_PLAN',
    ]);
    expect(verdict(t4).blockers.map((b) => b.code)).toEqual([
      'RECONCILIATION_EXCEPTION',
    ]);

    // ── apply
    const report = await runCleanup(db().manager, {
      planIds: selected,
      apply: true,
    });
    expect(report.applied).toBe(true);
    expect(report.deleted).toMatchObject({
      subscriptions: 4, // sA, sB, sOld (soft-deleted too), sC
      subscription_invoices: 2, // invA, invC
      subscription_invoice_lines: 1,
      subscription_usage: 2,
      trial_engagement_messages: 1,
      trial_feedback: 1,
      subscription_plans: 2, // t1, t2
    });
    expect(report.retained.heldPlans.map((p) => p.id).sort()).toEqual(
      [mixed, t3, t4].sort(),
    );
    expect(report.retained.savedCardPointersCleared).toBe(1);
    expect(report.retained.featureRestrictionsKept).toBe(1); // onlyKey
    expect(report.retained.protectedTablesUnchanged).toBe(true);
    expect(Object.values(report.orphans).every((v) => v === 0)).toBe(true);
    expect(report.after.subscription_plans).toBe(
      report.before.subscription_plans - 2,
    );

    // demo plans and everything under them are gone — including the soft-deleted subscription
    for (const id of [t1, t2])
      expect(await exists('subscription_plans', id)).toBe(false);
    for (const id of [sA, sB, sOld, sC])
      expect(await exists('subscriptions', id)).toBe(false);
    for (const id of [invA, invC])
      expect(await exists('subscription_invoices', id)).toBe(false);
    expect(
      await n(
        `SELECT count(*)::int n FROM subscription_usage WHERE subscription_id = ANY($1::text[])`,
        [[sA, sB]],
      ),
    ).toBe(0);
    expect(
      await n(
        `SELECT count(*)::int n FROM trial_feedback WHERE subscription_id = $1`,
        [sB],
      ),
    ).toBe(0);

    // the clinics, their users, and the saved card survive; the card just lost its pointer
    expect(await n(`SELECT count(*)::int n FROM tenants`)).toBe(
      protectedBefore.tenants,
    );
    expect(await n(`SELECT count(*)::int n FROM users`)).toBe(
      protectedBefore.users,
    );
    for (const c of [cA, cB, cC])
      expect(await exists('tenants', c.tenantId)).toBe(true);
    expect(
      (
        await q(
          `SELECT source_invoice_id FROM tenant_payment_methods WHERE id = $1`,
          [card.id],
        )
      )[0].source_invoice_id,
    ).toBeNull();

    // a feature restricted only to the deleted plan stays restricted; a shared one dropped just that plan
    expect(
      await n(
        `SELECT count(*)::int n FROM feature_plans WHERE feature_key = $1`,
        [onlyKey],
      ),
    ).toBe(1);
    expect(
      (
        await q(`SELECT plan_id FROM feature_plans WHERE feature_key = $1`, [
          sharedKey,
        ])
      ).map((r: any) => r.plan_id),
    ).toEqual([real]);

    // real, mixed, referenced and reconciliation-linked data: untouched, nothing partially deleted
    for (const id of [real, mixed, t3, t4])
      expect(await exists('subscription_plans', id)).toBe(true);
    for (const id of [sD, sE, sF, sH])
      expect(await exists('subscriptions', id)).toBe(true);
    for (const id of [invD, invF, invH])
      expect(await exists('subscription_invoices', id)).toBe(true);
    expect(await exists('subscriptions', sG2)).toBe(true);

    // ── the general protection is unchanged: the API service still refuses real plans afterwards
    const planAdmin = e2e.moduleRef.get(PlanAdminService, { strict: false });
    const realName = (
      await q(`SELECT name FROM subscription_plans WHERE id = $1`, [real])
    )[0].name;
    await expect(
      planAdmin.remove(real, {
        reason: 'try deleting a real plan',
        confirmName: realName,
      }),
    ).rejects.toMatchObject({
      publicContext: expect.objectContaining({ reason: 'PLAN_IN_USE' }),
    });
    expect(await exists('subscription_plans', real)).toBe(true);

    // running it again is a harmless no-op for the plans already gone (held ones stay held)
    const again = await runCleanup(db().manager, {
      planIds: [t1, t2],
      apply: true,
    });
    expect(
      again.plans.every((p) => p.blockers[0]?.code === 'PLAN_NOT_FOUND'),
    ).toBe(true);
    expect(again.deleted).toEqual({});
  }, 120_000);

  it('rolls the whole run back if anything goes wrong mid-way (a protected table would change)', async () => {
    const p = await plan('Trial Rollback');
    const c = await clinic('rb');
    const s = await sub(c.tenantId, p, 'ACTIVE');
    await q(`CREATE OR REPLACE FUNCTION zz_tpc_fn() RETURNS trigger AS $$ BEGIN
      INSERT INTO audit_logs (action, entity_type) VALUES ('tpc.sabotage','x'); RETURN OLD; END $$ LANGUAGE plpgsql`);
    await q(
      `CREATE TRIGGER zz_tpc_trg AFTER DELETE ON subscription_plans FOR EACH ROW EXECUTE FUNCTION zz_tpc_fn()`,
    );
    try {
      await expect(
        runCleanup(db().manager, { planIds: [p], apply: true }),
      ).rejects.toThrow(/Protected tables changed/);
    } finally {
      await q(`DROP TRIGGER zz_tpc_trg ON subscription_plans`);
      await q(`DROP FUNCTION zz_tpc_fn()`);
    }
    expect(await exists('subscription_plans', p)).toBe(true);
    expect(await exists('subscriptions', s)).toBe(true);
    expect(
      await n(
        `SELECT count(*)::int n FROM audit_logs WHERE action = 'tpc.sabotage'`,
      ),
    ).toBe(0);
  }, 60_000);

  it('refuses garbage input and reports a missing plan instead of guessing', async () => {
    await expect(
      runCleanup(db().manager, { planIds: ['not-a-uuid'], apply: true }),
    ).rejects.toThrow(/not a plan id/);
    await expect(
      runCleanup(db().manager, { planIds: [], apply: true }),
    ).rejects.toThrow(/No plans selected/);
    const ghost = randomUUID();
    const { verdicts, deletable } = await analysePlans(db().manager, [ghost]);
    expect(deletable).toEqual([]);
    expect(verdicts[0].blockers[0].code).toBe('PLAN_NOT_FOUND');
  });

  it('discovery flags trial-looking plans as a hint, and name patterns resolve to ids', async () => {
    const p = await plan('Discover Trial');
    const found = await discoverTrialCandidates(db().manager);
    const hit = found.find((x) => x.id === p)!;
    expect(hit.reasons).toEqual(expect.arrayContaining(['name', 'price 0']));
    expect(
      await planIdsByNamePattern(db().manager, `^Discover Trial ${TAG}$`),
    ).toEqual([p]);
  });
});
