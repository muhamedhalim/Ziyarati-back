/**
 * The activation gate's regression cases, end to end: real HTTP, real Postgres +
 * Redis, only Tap's network stubbed (`TapSandbox`).
 *
 * `plan-fit-activation` covers the gate's doors and the held payment,
 * `plan-reconciliation` the locked clinic's access. Here: several limits at once,
 * what counts as usage, add-on payments, repeated webhooks, plan changes on a
 * live subscription, and a create racing the settlement.
 */
import './utils/tap-e2e-env.setup';
import './utils/tap-e2e-recurring.setup';
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';
void TEST_META_ENV;

import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  setPaidMode,
  resetBillingMode,
} from './utils/subscription-e2e-fixtures';
import { addonPurchaseBody } from './utils/addon-packages';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { ResourcePriceCatalog } from '../src/entities/ResourcePricing/ResourcePriceCatalog';
import { BillingCycle } from '../src/entities/enums';

const API = '/api/v1';

describe('Plan-fit regression matrix — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let tight: SubscriptionPlan; // 100.00: 1 branch, 2 seats
  let mid: SubscriptionPlan; // 200.00: 2 branches, 2 seats
  let roomy: SubscriptionPlan; // 500.00: 5 branches, 10 seats
  let premium: SubscriptionPlan; // 900.00: 1 branch, 10 seats
  const plans: SubscriptionPlan[] = [];

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const call = (
    method: 'get' | 'post' | 'delete',
    token: string,
    url: string,
    body?: object,
  ) => {
    const req = http()
      [method](`${API}${url}`)
      .set(...authHeader(token));
    return body ? req.send(body) : req;
  };
  const data = (res: request.Response) => res.body.data ?? res.body;
  const one = async (sql: string, params: unknown[]): Promise<string> =>
    (await db().query(sql, params))[0].id;

  async function plan(
    name: string,
    price: string,
    extra: Partial<SubscriptionPlan>,
  ): Promise<SubscriptionPlan> {
    const repo = db().getRepository(SubscriptionPlan);
    const saved = await repo.save(
      repo.create({
        name: `PM ${name} ${randomUUID().slice(0, 6)}`,
        price,
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        ...extra,
      }),
    );
    plans.push(saved);
    return saved;
  }

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
    tight = await plan('Tight', '100.00', { max_branches: 1, max_users: 2 });
    mid = await plan('Mid', '200.00', { max_branches: 2, max_users: 2 });
    roomy = await plan('Roomy', '500.00', { max_branches: 5, max_users: 10 });
    premium = await plan('Premium', '900.00', {
      max_branches: 1,
      max_users: 10,
    });
    const catalog = db().getRepository(ResourcePriceCatalog);
    const item = await catalog.findOneOrFail({
      where: { item_key: 'branches' },
    });
    item.unit_price_minor = '5000';
    item.is_active = true;
    await catalog.save(item);
  }, 90_000);

  afterAll(async () => {
    for (const p of plans) {
      await db()
        .getRepository(SubscriptionPlan)
        .update({ id: p.id }, { is_active: false });
    }
    await db().query(
      `UPDATE resource_price_catalog SET is_active = false WHERE item_key = 'branches'`,
    );
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  const invalidate = (tenantId: string) =>
    e2e.app.get(AccessControlService).invalidate(tenantId);

  const branch = (tenantId: string, name: string, active = true) =>
    one(
      `INSERT INTO branches (name, "tenantId", is_active) VALUES ($1, $2, $3) RETURNING id`,
      [name, tenantId, active],
    );

  /** An account, with the staff profile that `DELETE /staff/:id` addresses. */
  async function staffMember(clinic: OwnerFixture, active = true) {
    const suffix = randomUUID().slice(0, 8);
    const userId = await one(
      `INSERT INTO users (email, full_name, is_active, "tenantId")
       VALUES ($1, 'Staff', $2, $3) RETURNING id`,
      [`pm-${suffix}@example.test`, active, clinic.tenantId],
    );
    const profileId = await one(
      `INSERT INTO staff_profiles (user_id, "tenantId", public_slug)
       VALUES ($1, $2, $3) RETURNING id`,
      [userId, clinic.tenantId, `pm-${suffix}`],
    );
    return { userId, profileId };
  }

  /** An approved clinic 3 days into its trial, with `branches` branches. */
  async function trialClinic(label: string, branches: number) {
    const clinic = await createOwnerFixture(e2e, `pm-${label}`);
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
      [clinic.tenantId],
    );
    const ids: string[] = [];
    for (let i = 0; i < branches; i++) {
      ids.push(await branch(clinic.tenantId, `Branch ${i}`));
    }
    invalidate(clinic.tenantId);
    return { clinic, branches: ids };
  }

  async function endTrial(tenantId: string) {
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '15 days', trial_ends_at = now() - interval '1 day' WHERE id = $1`,
      [tenantId],
    );
    invalidate(tenantId);
  }

  const subscribe = (clinic: OwnerFixture, p: SubscriptionPlan) =>
    call('post', clinic.token, '/subscriptions', { planId: p.id });
  const changePlan = (clinic: OwnerFixture, p: SubscriptionPlan) =>
    call('post', clinic.token, '/subscriptions/change-plan', { planId: p.id });
  const checkout = (clinic: OwnerFixture, invoiceId: string) =>
    call('post', clinic.token, `/billing/invoices/${invoiceId}/checkout`);
  const planFit = async (clinic: OwnerFixture) =>
    data(await call('get', clinic.token, '/subscriptions/plan-fit'));
  const resource = (
    report: { resources: Array<{ resource: string }> },
    key: string,
  ) => report.resources.find((r) => r.resource === key);
  const refusedFor = (res: request.Response): string[] => {
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('PLAN_USAGE_EXCEEDED');
    return res.body.context.exceeded.map(
      (r: { resource: string }) => r.resource,
    );
  };

  /** Tap captures the charge just opened and delivers its webhook. */
  const capture = async () => {
    const charge = tap.capture(tap.lastCharge().id);
    expect((await tap.deliver(e2e.app, charge)).status).toBe(200);
    await settle();
    return charge;
  };

  const subscriptionRows = (tenantId: string) =>
    db().query(
      `SELECT status, "planId" FROM subscriptions WHERE "tenantId" = $1`,
      [tenantId],
    );

  async function buyBranch(clinic: OwnerFixture) {
    const res = await call(
      'post',
      clinic.token,
      '/resource-purchases',
      await addonPurchaseBody(db(), 'branches', 1, randomUUID()),
    );
    expect(res.status).toBe(201);
    return tap.lastCharge().id;
  }

  // ── Several limits at once, and what counts as usage ─────────────────────

  it('lists every excess, counts inactive records, and frees a slot only on removal', async () => {
    const { clinic, branches } = await trialClinic('multi', 2);
    branches.push(await branch(clinic.tenantId, 'Switched off', false));
    const working = await staffMember(clinic);
    const deactivated = await staffMember(clinic, false);

    const created = await subscribe(clinic, tight);
    expect(created.status).toBe(201);
    const { openInvoice, planFit: first } = data(created);

    expect(first.exceeded).toEqual(['branches', 'employees']);
    // The inactive branch and the deactivated account both still take a slot.
    expect(resource(first, 'branches')).toMatchObject({
      current: 3,
      effectiveLimit: 1,
      excess: 2,
    });
    expect(resource(first, 'employees')).toMatchObject({
      current: 3,
      effectiveLimit: 2,
      excess: 1,
    });
    expect(resource(first, 'customers')).toMatchObject({
      effectiveLimit: null,
      status: 'unlimited',
    });
    expect(refusedFor(await checkout(clinic, openInvoice.id))).toEqual([
      'branches',
      'employees',
    ]);

    // The trial runs out; the locked clinic removes records through the API.
    await endTrial(clinic.tenantId);
    for (const id of branches.slice(1)) {
      const res = await call('delete', clinic.token, `/branches/${id}`);
      expect(res.status).toBeLessThan(300);
    }

    // One resource fixed, the other still over: still refused, for that one.
    expect((await planFit(clinic)).exceeded).toEqual(['employees']);
    expect(refusedFor(await checkout(clinic, openInvoice.id))).toEqual([
      'employees',
    ]);

    const removed = await call(
      'delete',
      clinic.token,
      `/staff/${deactivated.profileId}`,
    );
    expect(removed.status).toBeLessThan(300);

    const report = await planFit(clinic);
    expect(report.fits).toBe(true);
    expect(resource(report, 'employees')).toMatchObject({
      current: 2,
      status: 'at_limit',
    });
    expect(working.profileId).toBeDefined();

    // Pay: the clinic is let back in, on the plan it chose.
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
    await capture();
    expect(await subscriptionRows(clinic.tenantId)).toEqual([
      { status: 'ACTIVE', planId: tight.id },
    ]);
    expect((await call('get', clinic.token, '/branches')).status).toBe(200);
  });

  it('refuses an upgrade that is still too small, and accepts one that is not', async () => {
    const { clinic } = await trialClinic('upgrade', 3);
    const { openInvoice } = data(await subscribe(clinic, tight));
    expect(refusedFor(await checkout(clinic, openInvoice.id))).toEqual([
      'branches',
    ]);

    const stillSmall = await changePlan(clinic, mid);
    expect(stillSmall.status).toBe(200);
    expect(
      refusedFor(await checkout(clinic, data(stillSmall).invoiceId)),
    ).toEqual(['branches']);

    const enough = await changePlan(clinic, roomy);
    expect((await checkout(clinic, data(enough).invoiceId)).status).toBe(200);
  });

  it('counts capacity an older invoice charges for, because paying it grants it', async () => {
    const { clinic } = await trialClinic('legacy', 2);
    const { openInvoice } = data(await subscribe(clinic, tight));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(422);

    await db().query(
      `INSERT INTO subscription_invoice_lines
         (invoice_id, tenant_id, kind, item_key, item_kind, overage, unit_size, unit_price_minor, amount_minor)
       VALUES ($1, $2, 'TRIAL_OVERAGE', 'branches', 'capacity', 1, 1, 5000, 5000)`,
      [openInvoice.id, clinic.tenantId],
    );

    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
  });

  // ── Add-ons ──────────────────────────────────────────────────────────────

  it('counts an add-on only once its payment is confirmed', async () => {
    const { clinic } = await trialClinic('addon', 2);
    const { openInvoice } = data(await subscribe(clinic, tight));
    await endTrial(clinic.tenantId);

    // A declined purchase grants nothing.
    const declined = await buyBranch(clinic);
    expect((await tap.deliver(e2e.app, tap.decline(declined))).status).toBe(
      200,
    );
    await settle();
    let report = await planFit(clinic);
    expect(resource(report, 'branches')).toMatchObject({
      addonEntitlement: 0,
      pendingAddonUnits: 0,
      excess: 1,
    });
    expect(refusedFor(await checkout(clinic, openInvoice.id))).toEqual([
      'branches',
    ]);

    // Paid but not yet confirmed: shown as pending, never counted.
    const waiting = await buyBranch(clinic);
    report = await planFit(clinic);
    expect(resource(report, 'branches')).toMatchObject({
      addonEntitlement: 0,
      pendingAddonUnits: 1,
      effectiveLimit: 1,
    });
    expect(refusedFor(await checkout(clinic, openInvoice.id))).toEqual([
      'branches',
    ]);

    // Confirmed, twice: one grant.
    const charge = tap.capture(waiting);
    for (let i = 0; i < 2; i++) {
      expect((await tap.deliver(e2e.app, charge)).status).toBe(200);
      await settle();
    }
    report = await planFit(clinic);
    expect(resource(report, 'branches')).toMatchObject({
      addonEntitlement: 1,
      pendingAddonUnits: 0,
      effectiveLimit: 2,
    });
    expect(report.fits).toBe(true);
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
  });

  // ── Repeated confirmations ───────────────────────────────────────────────

  it('activates once however often the payment is reported', async () => {
    const { clinic } = await trialClinic('repeat', 1);
    const { openInvoice } = data(await subscribe(clinic, tight));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
    const charge = tap.capture(tap.lastCharge().id);
    const verify = () =>
      call('post', clinic.token, '/billing/checkout/verify', {
        chargeId: charge.id,
      });

    const results = await Promise.all([
      tap.deliver(e2e.app, charge),
      verify(),
      tap.deliver(e2e.app, charge),
    ]);
    for (const res of results) expect(res.status).toBe(200);
    await settle();

    expect(await subscriptionRows(clinic.tenantId)).toEqual([
      { status: 'ACTIVE', planId: tight.id },
    ]);
    expect(data(await verify())).toMatchObject({
      status: 'paid',
      applied: true,
    });
    const [{ paid }] = await db().query(
      `SELECT count(*)::int AS paid FROM subscription_invoices WHERE tenant_id = $1 AND status = 'PAID'`,
      [clinic.tenantId],
    );
    expect(paid).toBe(1);
  });

  // ── A live subscription ──────────────────────────────────────────────────

  it('holds a live subscription’s plan changes to the same fit', async () => {
    const { clinic } = await trialClinic('live', 3);
    const { openInvoice } = data(await subscribe(clinic, roomy));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
    await capture();

    // A downgrade is not paid for, so it is refused when it is chosen.
    expect((await changePlan(clinic, tight)).status).toBe(422);
    expect((await changePlan(clinic, mid)).status).toBe(422);

    // Purchased capacity counts toward the smaller plan.
    await db().query(
      `INSERT INTO tenant_entitlement_ledger ("tenantId", metric, kind, direction, amount_units, reason)
       VALUES ($1, 'branches', 'capacity', 'grant', 1, 'admin_grant')`,
      [clinic.tenantId],
    );
    invalidate(clinic.tenantId);
    const downgrade = await changePlan(clinic, mid);
    expect(downgrade.status).toBe(200);
    expect(data(downgrade).mode).toBe('scheduled');

    // An upgrade may be chosen, but not paid for while it does not fit.
    const upgrade = await changePlan(clinic, premium);
    expect(upgrade.status).toBe(200);
    expect(refusedFor(await checkout(clinic, data(upgrade).invoiceId))).toEqual(
      ['branches'],
    );
    expect(await subscriptionRows(clinic.tenantId)).toEqual([
      { status: 'ACTIVE', planId: roomy.id },
    ]);
  });

  // ── Usage changing while the money moves ─────────────────────────────────

  /** Resolves once `n` backends are queued on a lock. */
  async function queued(n: number): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const [{ waiting }] = await db().query(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (waiting >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`fewer than ${n} backends queued on a lock`);
  }

  /**
   * A paid-for clinic still in its trial, with a branch create and the capture's
   * webhook both queued on the per-tenant mutex in the given order.
   */
  async function race(first: 'create' | 'pay') {
    const { clinic } = await trialClinic(`race-${first}`, 1);
    const { openInvoice } = data(await subscribe(clinic, tight));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
    const charge = tap.capture(tap.lastCharge().id);
    const send = {
      create: () => call('post', clinic.token, '/branches', { name: 'Racing' }),
      pay: () => tap.deliver(e2e.app, charge),
    };
    const second = first === 'create' ? 'pay' : 'create';

    const holder = db().createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    await holder.query(
      'SELECT id FROM tenants WHERE id = $1 FOR NO KEY UPDATE',
      [clinic.tenantId],
    );
    let pending: Promise<request.Response[]>;
    try {
      // A supertest request is only sent once it is awaited or chained.
      const a = send[first]().then((res) => res);
      await queued(1);
      const b = send[second]().then((res) => res);
      await queued(2);
      pending = Promise.all([a, b]);
    } finally {
      await holder.commitTransaction();
      await holder.release();
    }
    const [a, b] = await pending;
    await settle();

    const [row] = await subscriptionRows(clinic.tenantId);
    const [{ branches }] = await db().query(
      `SELECT count(*)::int AS branches FROM branches WHERE "tenantId" = $1 AND deleted_at IS NULL`,
      [clinic.tenantId],
    );
    const [{ held }] = await db().query(
      `SELECT held_at IS NOT NULL AS held FROM subscription_invoices WHERE id = $1`,
      [openInvoice.id],
    );
    return {
      create: first === 'create' ? a : b,
      pay: first === 'pay' ? a : b,
      status: row.status as string,
      branches: branches as number,
      held: held as boolean,
    };
  }

  it('holds the payment when the create got in first', async () => {
    const result = await race('create');

    expect(result.pay.status).toBe(200);
    expect(result.create.status).toBe(201);
    expect(result).toMatchObject({
      status: 'PENDING_PAYMENT',
      branches: 2,
      held: true,
    });
  });

  it('caps the create when the settlement got in first', async () => {
    const result = await race('pay');

    expect(result.pay.status).toBe(200);
    expect(result.create.status).toBe(422);
    expect(result).toMatchObject({
      status: 'ACTIVE',
      branches: 1,
      held: false,
    });
  });
});
