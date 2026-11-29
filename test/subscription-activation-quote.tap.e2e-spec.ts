/**
 * Subscription audit 2026-11-11, Phase 5 gate (SUB-04 / SUB-13, decision D3) — the
 * activation quote end to end, over real HTTP, real Postgres + Redis, with only
 * Tap's network stubbed (`TapSandbox`).
 *
 * A clinic leaving its free trial pays the plan price PLUS what the trial used
 * above the plan's MONTHLY allowances, itemised (excess capacity is the
 * activation gate's business: `plan-fit-activation.tap.e2e-spec.ts`):
 *   - `GET /subscriptions/activation-quote` itemises it from the clinic's own rows;
 *   - subscribing issues an invoice for exactly that total, with matching lines;
 *   - a payment that omits the overage (plan price only) is NOT booked;
 *   - the full, signed payment activates the plan and CLOSES the running trial (the
 *     plan's limits apply from now on); no capacity is granted for it;
 *   - the trial's own usage is never deleted or reset.
 */
import './utils/tap-e2e-env.setup';
import './utils/tap-e2e-recurring.setup';
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';
void TEST_META_ENV;

import request from 'supertest';
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import { setPaidMode, resetBillingMode } from './utils/subscription-e2e-fixtures';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { SubscriptionInvoice } from '../src/entities/SaaS-Core/SubscriptionInvoice';
import { BillingCycle, InvoiceStatus, SubscriptionStatus } from '../src/entities/enums';

const API = '/api/v1';

describe('Activation quote (SUB-04) — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let plan: SubscriptionPlan; // 300.00, 10 campaigns a month included

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const api = {
    get: (token: string, url: string) =>
      http().get(`${API}${url}`).set(...authHeader(token)),
    post: (token: string, url: string, body?: object) =>
      http().post(`${API}${url}`).set(...authHeader(token)).send(body ?? {}),
  };

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
    const plans = db().getRepository(SubscriptionPlan);
    plan = await plans.save(
      plans.create({
        name: `AQ Pro ${randomUUID().slice(0, 6)}`,
        price: '300.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_campaigns: 10,
      }),
    );
    await db().query(
      `INSERT INTO resource_price_catalog (item_key, kind, unit_label, unit_size, unit_price_minor, currency, is_active)
       VALUES ('CAMPAIGNS','credit','campaign',1,300,'SAR',true)
       ON CONFLICT (item_key) DO UPDATE SET unit_size=1, unit_price_minor=300, currency='SAR', is_active=true`,
    );
  }, 90_000);

  afterAll(async () => {
    await db().getRepository(SubscriptionPlan).update({ id: plan.id }, { is_active: false });
    await db().query(`UPDATE resource_price_catalog SET is_active = false WHERE item_key = 'CAMPAIGNS'`);
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  /** An approved clinic 3 days into its trial, with `campaigns` campaigns created during it. */
  async function trialClinic(label: string, campaigns: number): Promise<OwnerFixture> {
    const clinic = await createOwnerFixture(e2e, `aq-${label}`);
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '3 days', trial_ends_at = now() + interval '11 days' WHERE id = $1`,
      [clinic.tenantId],
    );
    for (let i = 0; i < campaigns; i++) {
      await db().query(
        `INSERT INTO campaigns (name, type, "tenantId", created_at)
         VALUES ($1, 'PROMOTION', $2, now() - interval '1 day')`,
        [`AQ campaign ${i}`, clinic.tenantId],
      );
    }
    await db().query(
      `INSERT INTO subscription_usage (tenant_id, subscription_id, period_month, campaigns_used)
       VALUES ($1, NULL, to_char((now() - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM'), $2)`,
      [clinic.tenantId, campaigns],
    );
    return clinic;
  }

  const quote = (clinic: OwnerFixture) =>
    api.get(clinic.token, `/subscriptions/activation-quote?planId=${plan.id}`);

  const ledgerCapacity = async (tenantId: string) =>
    Number(
      (
        await db().query(
          `SELECT COALESCE(SUM(amount_units),0) AS n FROM tenant_entitlement_ledger
            WHERE "tenantId" = $1 AND reason = 'trial_overage' AND direction = 'grant'`,
          [tenantId],
        )
      )[0].n,
    );

  it('itemises the plan price plus the trial overage, from the clinic’s own rows', async () => {
    const clinic = await trialClinic('q1', 15);
    const res = await quote(clinic);
    expect(res.status).toBe(200);
    const q = res.body.data ?? res.body;
    expect(q.plan.priceMinor).toBe(30000);
    expect(q.lines).toHaveLength(1);
    expect(q.lines[0]).toMatchObject({ itemKey: 'CAMPAIGNS', used: 15, included: 10, overage: 5, units: 5, amountMinor: 1500 });
    expect(q.totalMinor).toBe(31500);
    expect(q.trial.measuredUntil).toBeDefined();
  });

  it('a clinic that stayed within the plan pays the plan price alone', async () => {
    const clinic = await trialClinic('q2', 4);
    const q = (await quote(clinic)).body;
    const body = q.data ?? q;
    expect(body.lines).toEqual([]);
    expect(body.totalMinor).toBe(30000);
  });

  it('never reads another clinic’s rows', async () => {
    const mine = await trialClinic('q3-mine', 2);
    await trialClinic('q3-other', 40);
    const body = (await quote(mine)).body;
    expect((body.data ?? body).lines).toEqual([]);
  });

  it('needs a login, and a valid plan id', async () => {
    const clinic = await trialClinic('q4', 1);
    expect((await http().get(`${API}/subscriptions/activation-quote?planId=${plan.id}`)).status).toBe(401);
    expect((await api.get(clinic.token, '/subscriptions/activation-quote?planId=not-a-uuid')).status).toBe(400);
    expect((await api.get(clinic.token, '/subscriptions/activation-quote')).status).toBe(400);
    expect((await api.get(clinic.token, `/subscriptions/activation-quote?planId=${randomUUID()}`)).status).toBe(404);
  });

  it('subscribing invoices exactly the quoted total, and the lines add up to it', async () => {
    const clinic = await trialClinic('i1', 15);
    const quoted = (await quote(clinic)).body;
    const total = (quoted.data ?? quoted).totalMinor as number;

    const res = await api.post(clinic.token, '/subscriptions', { planId: plan.id });
    expect(res.status).toBe(201);
    expect(res.body.subscription.status).toBe(SubscriptionStatus.PENDING_PAYMENT);
    expect(Math.round(Number(res.body.openInvoice.amount) * 100)).toBe(total);

    const lines: Array<{ kind: string; item_key: string; amount_minor: string }> = await db().query(
      `SELECT kind, item_key, amount_minor FROM subscription_invoice_lines WHERE invoice_id = $1 ORDER BY kind DESC`,
      [res.body.openInvoice.id],
    );
    expect(lines.map((l) => [l.kind, l.item_key, Number(l.amount_minor)])).toEqual([
      ['TRIAL_OVERAGE', 'CAMPAIGNS', 1500],
      ['PLAN', '', 30000],
    ]);
    expect(lines.reduce((s, l) => s + Number(l.amount_minor), 0)).toBe(total);

    // the trial is untouched until the payment lands, and its usage is still there
    const [t] = await db().query(`SELECT trial_ends_at > now() AS running FROM tenants WHERE id = $1`, [clinic.tenantId]);
    expect(t.running).toBe(true);
    const [c] = await db().query(`SELECT count(*)::int AS n FROM campaigns WHERE "tenantId" = $1`, [clinic.tenantId]);
    expect(c.n).toBe(15);
  });

  it('a payment that leaves out the overage (plan price only) is NOT booked', async () => {
    const clinic = await trialClinic('m1', 15);
    const created = (await api.post(clinic.token, '/subscriptions', { planId: plan.id })).body;
    expect((await api.post(clinic.token, `/billing/invoices/${created.openInvoice.id}/checkout`)).status).toBe(200);

    const err = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      const charge = tap.capture(tap.lastCharge().id, { amount: 300 });
      await tap.deliver(e2e.app, charge);
      await settle();
    } finally {
      err.mockRestore();
    }
    const inv = await db().getRepository(SubscriptionInvoice).findOneByOrFail({ id: created.openInvoice.id });
    expect(inv.status).toBe(InvoiceStatus.OPEN);
    expect(await ledgerCapacity(clinic.tenantId)).toBe(0);
    const [t] = await db().query(`SELECT trial_ends_at > now() AS running FROM tenants WHERE id = $1`, [clinic.tenantId]);
    expect(t.running).toBe(true);
  });

  it('the full payment activates the plan, closes the trial, and grants no capacity', async () => {
    const clinic = await trialClinic('p1', 15);
    const created = (await api.post(clinic.token, '/subscriptions', { planId: plan.id })).body;
    expect((await api.post(clinic.token, `/billing/invoices/${created.openInvoice.id}/checkout`)).status).toBe(200);

    const charge = tap.capture(tap.lastCharge().id);
    expect((await tap.deliver(e2e.app, charge)).status).toBe(200);
    await settle();
    // a replayed webhook / the return page reach the same settle path and add nothing
    await tap.deliver(e2e.app, charge);
    await api.post(clinic.token, '/billing/checkout/verify', { chargeId: charge.id });
    await settle();

    const inv = await db().getRepository(SubscriptionInvoice).findOneByOrFail({ id: created.openInvoice.id });
    expect(inv.status).toBe(InvoiceStatus.PAID);
    expect(Number(inv.amount)).toBe(315);

    // the trial no longer shadows the plan: the clinic is on its subscription, with its limits
    const [t] = await db().query(
      `SELECT trial_ends_at <= now() AS closed, trial_started_at IS NOT NULL AS has_start FROM tenants WHERE id = $1`,
      [clinic.tenantId],
    );
    expect(t.closed).toBe(true);
    expect(t.has_start).toBe(true);
    const state = (await api.get(clinic.token, '/subscriptions/access-state')).body;
    expect((state.data ?? state).state).toBe('active');

    // the overage was consumption, not capacity: nothing is granted for it
    expect(await ledgerCapacity(clinic.tenantId)).toBe(0);
    // and the trial's usage was never reset
    const [c] = await db().query(`SELECT count(*)::int AS n FROM campaigns WHERE "tenantId" = $1`, [clinic.tenantId]);
    expect(c.n).toBe(15);

    // a later quote does not bill the trial again
    const again = (await quote(clinic)).body;
    expect((again.data ?? again).overageSkipped).toBe('ALREADY_PAID');
  });
});
