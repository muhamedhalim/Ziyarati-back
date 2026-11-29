/**
 * The activation gate, end to end: real HTTP, real Postgres + Redis, only Tap's
 * network stubbed (`TapSandbox`).
 *
 * A clinic that used more than a plan allows during its free trial may CHOOSE
 * that plan, but may not pay for it or activate it until its usage fits: it
 * upgrades, buys capacity or removes records.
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
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { PendingPaymentExpiryService } from '../src/modules/subscription-billing/pending-payment-expiry.service';
import { SubscriptionInvoiceRefundService } from '../src/modules/subscription-billing/subscription-invoice-refund.service';
import { BillingCycle, SubscriptionStatus } from '../src/entities/enums';

const API = '/api/v1';

describe('Plan-fit activation gate — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let small: SubscriptionPlan; // 100.00, 10 patients, 2 campaigns
  let big: SubscriptionPlan; // 500.00, 100 patients, 3 campaigns
  let negotiated: SubscriptionPlan;

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const api = {
    get: (token: string, url: string) =>
      http()
        .get(`${API}${url}`)
        .set(...authHeader(token)),
    post: (token: string, url: string, body?: object) =>
      http()
        .post(`${API}${url}`)
        .set(...authHeader(token))
        .send(body ?? {}),
  };
  const data = (res: request.Response) => res.body.data ?? res.body;

  async function plan(
    name: string,
    price: string,
    extra: Partial<SubscriptionPlan>,
  ): Promise<SubscriptionPlan> {
    const plans = db().getRepository(SubscriptionPlan);
    return plans.save(
      plans.create({
        name: `PF ${name} ${randomUUID().slice(0, 6)}`,
        price,
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        ...extra,
      }),
    );
  }

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
    small = await plan('Small', '100.00', {
      max_customers: 10,
      max_campaigns: 2,
    });
    big = await plan('Big', '500.00', {
      max_customers: 100,
      max_campaigns: 3,
    });
    negotiated = await plan('Negotiated', '50.00', { is_custom: true });
    await db().query(
      `INSERT INTO resource_price_catalog (item_key, kind, unit_label, unit_size, unit_price_minor, currency, is_active)
       VALUES ('CAMPAIGNS','credit','campaign',1,300,'SAR',true)
       ON CONFLICT (item_key) DO UPDATE SET unit_size=1, unit_price_minor=300, currency='SAR', is_active=true`,
    );
  }, 90_000);

  afterAll(async () => {
    for (const p of [small, big, negotiated]) {
      await db()
        .getRepository(SubscriptionPlan)
        .update({ id: p.id }, { is_active: false });
    }
    await db().query(
      `UPDATE resource_price_catalog SET is_active = false WHERE item_key = 'CAMPAIGNS'`,
    );
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  /** An approved clinic 3 days into its trial, with rows created during it. */
  async function trialClinic(
    label: string,
    rows: { patients?: number; campaigns?: number },
  ): Promise<OwnerFixture> {
    const clinic = await createOwnerFixture(e2e, `pf-${label}`);
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
      [clinic.tenantId],
    );
    for (let i = 0; i < (rows.patients ?? 0); i++) {
      await db().query(
        `INSERT INTO customers (phone, "tenantId", created_at) VALUES ($1, $2, now() - interval '1 day')`,
        [
          `+96650${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}${i}`,
          clinic.tenantId,
        ],
      );
    }
    const campaigns = rows.campaigns ?? 0;
    for (let i = 0; i < campaigns; i++) {
      await db().query(
        `INSERT INTO campaigns (name, type, "tenantId", created_at)
         VALUES ($1, 'PROMOTION', $2, now() - interval '1 day')`,
        [`PF campaign ${i}`, clinic.tenantId],
      );
    }
    if (campaigns > 0) {
      await db().query(
        `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, campaigns_used)
         VALUES ($1, NULL, to_char((now() - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM'), $2)`,
        [clinic.tenantId, campaigns],
      );
    }
    return clinic;
  }

  const subscribe = (clinic: OwnerFixture, p: SubscriptionPlan) =>
    api.post(clinic.token, '/subscriptions', { planId: p.id });
  const checkout = (clinic: OwnerFixture, invoiceId: string) =>
    api.post(clinic.token, `/billing/invoices/${invoiceId}/checkout`);
  const planFit = (clinic: OwnerFixture, planId?: string) =>
    api.get(
      clinic.token,
      `/subscriptions/plan-fit${planId ? `?planId=${planId}` : ''}`,
    );
  const removePatients = (tenantId: string, n: number) =>
    db().query(
      `UPDATE customers SET deleted_at = now()
        WHERE id IN (SELECT id FROM customers WHERE "tenantId" = $1 AND deleted_at IS NULL LIMIT $2)`,
      [tenantId, n],
    );

  it('creates the pending subscription, says why it cannot be paid, and takes no money', async () => {
    const clinic = await trialClinic('over', { patients: 15 });

    const created = await subscribe(clinic, small);
    expect(created.status).toBe(201);
    const body = data(created);
    expect(body.subscription.status).toBe(SubscriptionStatus.PENDING_PAYMENT);
    // Capacity is never charged: the invoice is the plan price alone.
    expect(Number(body.openInvoice.amount)).toBe(100);
    expect(body.planFit).toMatchObject({
      fits: false,
      exceeded: ['customers'],
    });
    expect(
      body.planFit.upgradeCandidates.map((c: { planId: string }) => c.planId),
    ).toContain(big.id);
    expect(
      body.planFit.upgradeCandidates.map((c: { planId: string }) => c.planId),
    ).not.toContain(negotiated.id);

    const charges = tap.charges.size;
    for (const door of ['checkout', 'pay']) {
      const res = await api.post(
        clinic.token,
        `/billing/invoices/${body.openInvoice.id}/${door}`,
      );
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('PLAN_USAGE_EXCEEDED');
      expect(res.body.context.exceeded).toEqual([
        expect.objectContaining({
          resource: 'customers',
          current: 15,
          effectiveLimit: 10,
          excess: 5,
        }),
      ]);
    }
    expect(tap.charges.size).toBe(charges);
    // The refused saved-card claim was handed back.
    const [invoice] = await db().query(
      `SELECT status, charge_started_at FROM subscription_invoices WHERE id = $1`,
      [body.openInvoice.id],
    );
    expect(invoice).toEqual({ status: 'OPEN', charge_started_at: null });
  });

  it('lets the clinic pay once it has removed the excess', async () => {
    const clinic = await trialClinic('reduce', { patients: 15 });
    const { openInvoice } = data(await subscribe(clinic, small));

    await removePatients(clinic.tenantId, 4);
    expect(data(await planFit(clinic)).resources).toContainEqual(
      expect.objectContaining({ resource: 'customers', excess: 1 }),
    );
    expect((await checkout(clinic, openInvoice.id)).status).toBe(422);

    await removePatients(clinic.tenantId, 1); // now exactly at the limit
    expect(data(await planFit(clinic)).fits).toBe(true);
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
  });

  it('lets the clinic pay once an add-on or override raises the limit', async () => {
    const clinic = await trialClinic('capacity', { patients: 12 });
    const { openInvoice } = data(await subscribe(clinic, small));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(422);

    await db().query(
      `INSERT INTO tenant_entitlement_ledger ("tenantId", metric, kind, direction, amount_units, reason)
       VALUES ($1, 'customers', 'capacity', 'grant', 2, 'admin_grant')`,
      [clinic.tenantId],
    );
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
  });

  it('lets the clinic choose another plan while unpaid, and re-prices the trial’s metered use', async () => {
    const clinic = await trialClinic('switch', { patients: 15, campaigns: 5 });
    const first = data(await subscribe(clinic, small));
    expect(Number(first.openInvoice.amount)).toBe(109); // 100 + 3 campaigns over

    const changed = await api.post(clinic.token, '/subscriptions/change-plan', {
      planId: big.id,
    });
    expect(changed.status).toBe(200);
    const next = data(changed);
    expect(next.mode).toBe('checkout');

    const lines = await db().query(
      `SELECT kind, item_key, amount_minor::int AS amount FROM subscription_invoice_lines
        WHERE invoice_id = $1 ORDER BY kind`,
      [next.invoiceId],
    );
    expect(lines).toEqual([
      { kind: 'PLAN', item_key: '', amount: 50000 },
      { kind: 'TRIAL_OVERAGE', item_key: 'CAMPAIGNS', amount: 600 },
    ]);
    expect(data(await planFit(clinic)).fits).toBe(true);
    expect((await checkout(clinic, next.invoiceId)).status).toBe(200);
  });

  it('is scoped to the caller: no other clinic’s invoice or negotiated plan', async () => {
    const mine = await trialClinic('mine', { patients: 1 });
    const other = await trialClinic('other', { patients: 40 });
    const theirs = data(await subscribe(other, small));
    await subscribe(mine, small);

    expect((await checkout(mine, theirs.openInvoice.id)).status).toBe(404);
    expect(data(await planFit(mine)).fits).toBe(true);
    expect((await planFit(mine, negotiated.id)).status).toBe(404);
    expect((await planFit(mine, 'not-a-uuid')).status).toBe(400);
    expect((await http().get(`${API}/subscriptions/plan-fit`)).status).toBe(
      401,
    );
  });

  // ── The two doors that activate without taking a payment ─────────────────

  it('refuses a free plan that would be active at once, and saves nothing', async () => {
    const free = await plan('Free', '0.00', {
      is_public_free_tier: true,
      max_customers: 10,
    });
    const clinic = await trialClinic('free', { patients: 12 });

    const res = await subscribe(clinic, free);

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('PLAN_USAGE_EXCEEDED');
    const [{ n }] = await db().query(
      `SELECT count(*)::int AS n FROM subscriptions WHERE "tenantId" = $1`,
      [clinic.tenantId],
    );
    expect(n).toBe(0);
    await db()
      .getRepository(SubscriptionPlan)
      .update({ id: free.id }, { is_active: false });
  });

  it('refuses to resume a cancelled but still-paid period the clinic no longer fits', async () => {
    const clinic = await trialClinic('resume', { patients: 15 });
    const { subscription, openInvoice } = data(await subscribe(clinic, small));
    await db().query(
      `UPDATE subscriptions SET status = 'CANCELLED', ends_at = now() + interval '20 days' WHERE id = $1`,
      [subscription.id],
    );
    await db().query(
      `UPDATE subscription_invoices SET status = 'PAID', paid_at = now(), period_end = now() + interval '20 days' WHERE id = $1`,
      [openInvoice.id],
    );

    const res = await api.post(clinic.token, '/subscriptions/reactivate');

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('PLAN_USAGE_EXCEEDED');
    const [row] = await db().query(
      `SELECT status FROM subscriptions WHERE id = $1`,
      [subscription.id],
    );
    expect(row.status).toBe('CANCELLED');
  });

  // ── Usage grew between the checkout and the capture: the payment is held ───

  const addPatients = async (tenantId: string, n: number) => {
    for (let i = 0; i < n; i++) {
      await db().query(
        `INSERT INTO customers (phone, "tenantId") VALUES ($1, $2)`,
        [
          `+96655${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}${i}`,
          tenantId,
        ],
      );
    }
  };
  /** Tap captures the charge just opened and delivers its webhook. */
  const capture = async () => {
    const charge = tap.capture(tap.lastCharge().id);
    expect((await tap.deliver(e2e.app, charge)).status).toBe(200);
    await settle();
    return charge;
  };
  const invoiceRow = async (id: string) => {
    const [row] = await db().query(
      `SELECT status, held_at IS NOT NULL AS held, period_start FROM subscription_invoices WHERE id = $1`,
      [id],
    );
    return row;
  };
  const subscriptionRow = async (id: string) => {
    const [row] = await db().query(
      `SELECT status, "planId" FROM subscriptions WHERE id = $1`,
      [id],
    );
    return row;
  };
  const applyPaid = (clinic: OwnerFixture) =>
    api.post(clinic.token, '/subscriptions/apply-paid');

  it('holds the payment, and activates it once — without a charge — when the clinic fits', async () => {
    const clinic = await trialClinic('held', { patients: 10 });
    const { subscription, openInvoice } = data(await subscribe(clinic, small));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
    await addPatients(clinic.tenantId, 1); // still unmetered: the trial runs

    const charge = await capture();
    const charges = tap.charges.size;

    expect(await invoiceRow(openInvoice.id)).toMatchObject({
      status: 'PAID',
      held: true,
    });
    expect(await subscriptionRow(subscription.id)).toMatchObject({
      status: 'PENDING_PAYMENT',
    });
    const [{ running }] = await db().query(
      `SELECT trial_ends_at > now() AS running FROM tenants WHERE id = $1`,
      [clinic.tenantId],
    );
    expect(running).toBe(true);

    const verified = await api.post(clinic.token, '/billing/checkout/verify', {
      chargeId: charge.id,
    });
    expect(data(verified)).toMatchObject({ status: 'paid', applied: false });

    const report = data(await planFit(clinic));
    expect(report).toMatchObject({
      fits: false,
      upgradeCandidates: [],
      heldPayment: { invoiceId: openInvoice.id, planId: small.id },
    });

    // Nothing may replace what was paid for, or charge again.
    for (const [url, body] of [
      ['/subscriptions/change-plan', { planId: big.id }],
      ['/subscriptions/cancel', {}],
      ['/subscriptions/reactivate', {}],
    ] as const) {
      const res = await api.post(clinic.token, url, body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('PLAN_PAYMENT_HELD');
    }
    expect((await checkout(clinic, openInvoice.id)).status).toBe(409);

    const refused = await applyPaid(clinic);
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('PLAN_USAGE_EXCEEDED');

    // The abandoned-checkout sweep leaves it alone, however old.
    await db().query(
      `UPDATE subscriptions SET updated_at = now() - interval '30 days' WHERE id = $1`,
      [subscription.id],
    );
    await e2e.app.get(PendingPaymentExpiryService).expireAbandoned();
    expect(await subscriptionRow(subscription.id)).toMatchObject({
      status: 'PENDING_PAYMENT',
    });

    await removePatients(clinic.tenantId, 1);
    const [first, second] = await Promise.all([
      applyPaid(clinic),
      applyPaid(clinic),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses[0]).toBe(200);
    expect([404, 409]).toContain(statuses[1]);

    expect(await subscriptionRow(subscription.id)).toEqual({
      status: 'ACTIVE',
      planId: small.id,
    });
    const applied = await invoiceRow(openInvoice.id);
    expect(applied).toMatchObject({ status: 'PAID', held: false });
    expect(Date.now() - new Date(applied.period_start).getTime()).toBeLessThan(
      60_000,
    );
    expect(tap.charges.size).toBe(charges);
    expect((await applyPaid(clinic)).status).toBe(404);
    expect(data(await planFit(clinic)).heldPayment).toBeNull();
  });

  it('refunding a held upgrade leaves the current paid subscription running', async () => {
    const premium = await plan('Premium', '900.00', { max_customers: 10 });
    const clinic = await trialClinic('upheld', { patients: 5 });
    const { subscription, openInvoice } = data(await subscribe(clinic, big));
    expect((await checkout(clinic, openInvoice.id)).status).toBe(200);
    await capture();

    const upgrade = data(
      await api.post(clinic.token, '/subscriptions/change-plan', {
        planId: premium.id,
      }),
    );
    expect((await checkout(clinic, upgrade.invoiceId)).status).toBe(200);
    await addPatients(clinic.tenantId, 8); // within Big, over Premium
    const charge = await capture();

    expect(await invoiceRow(upgrade.invoiceId)).toMatchObject({
      status: 'PAID',
      held: true,
    });
    expect(await subscriptionRow(subscription.id)).toEqual({
      status: 'ACTIVE',
      planId: big.id,
    });

    await e2e.app
      .get(SubscriptionInvoiceRefundService)
      .applyGatewayRefund(charge.id, {
        reference: `re_${randomUUID().slice(0, 8)}`,
        outcome: 'succeeded',
      });

    expect(await invoiceRow(upgrade.invoiceId)).toMatchObject({
      status: 'REFUNDED',
    });
    expect(await subscriptionRow(subscription.id)).toEqual({
      status: 'ACTIVE',
      planId: big.id,
    });
    expect(data(await planFit(clinic)).heldPayment).toBeNull();
    await db()
      .getRepository(SubscriptionPlan)
      .update({ id: premium.id }, { is_active: false });
  });
});
