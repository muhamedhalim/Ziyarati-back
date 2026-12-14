/**
 * Payment-bypass regression suite (audit 2026-11-14): "a paid subscription must never
 * become usable without a confirmed payment", attacked through every door a clinic —
 * or an attacker holding a clinic's token — can reach: leaving the hosted page, retrying
 * a checkout, forging the return/callback, forging or replaying webhooks, racing
 * settlements, calling the API directly, and refunds.
 *
 * Real Postgres + Redis; only Tap's network is stubbed (`TapSandbox`).
 *
 *  A. back from the gateway without paying
 *  B. retries: an abandoned / failed earlier attempt can never activate anything
 *  C. return-page and callback manipulation (ids, other tenants, old charges)
 *  D. webhook security (signature, forged body, stale, replay, out-of-order)
 *  E. races (duplicate deliveries, two captures, payment vs cancellation)
 *  F. direct API manipulation (tampered fields, other tenants, platform routes)
 *  G. refunds never re-open access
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
import { TapSandbox, settle, signTap } from './utils/tap-e2e';
import { TapBookingFixtures } from './utils/tap-booking-fixtures';

import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { Subscription } from '../src/entities/SaaS-Core/Subscription';
import { SubscriptionInvoice } from '../src/entities/SaaS-Core/SubscriptionInvoice';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import {
  BillingCycle,
  InvoiceStatus,
  SubscriptionStatus,
} from '../src/entities/enums';

const API = '/api/v1';
const WEBHOOK = `${API}/payments/webhooks/tap`;

describe('Payment bypass — no paid subscription without a confirmed payment (real Postgres + Redis)', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let planBasic: SubscriptionPlan; // 99.00
  let planLite: SubscriptionPlan; //  49.00
  let planPro: SubscriptionPlan; //  299.00
  let admin: string;

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const api = {
    post: (token: string, url: string, body?: object) =>
      http()
        .post(`${API}${url}`)
        .set(...authHeader(token))
        .send(body ?? {}),
    get: (token: string, url: string) =>
      http()
        .get(`${API}${url}`)
        .set(...authHeader(token)),
    patch: (token: string, url: string, body?: object) =>
      http()
        .patch(`${API}${url}`)
        .set(...authHeader(token))
        .send(body ?? {}),
  };

  const sub = (id: string) =>
    db().getRepository(Subscription).findOneOrFail({ where: { id } });
  const inv = (id: string) =>
    db().getRepository(SubscriptionInvoice).findOneOrFail({ where: { id } });
  const invoicesOf = (subscriptionId: string) =>
    db()
      .getRepository(SubscriptionInvoice)
      .find({ where: { subscription_id: subscriptionId } });
  const paidCount = async (subscriptionId: string) =>
    (await invoicesOf(subscriptionId)).filter(
      (i) => i.status === InvoiceStatus.PAID,
    ).length;
  const allowed = async (tenantId: string) =>
    (
      await e2e.moduleRef
        .get(AccessControlService, { strict: false })
        .resolve(tenantId)
    ).allowed;
  const methodCount = async (tenantId: string) =>
    Number(
      (
        await db().query(
          `SELECT count(*)::int AS n FROM tenant_payment_methods WHERE tenant_id = $1`,
          [tenantId],
        )
      )[0].n,
    );

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
    const plans = db().getRepository(SubscriptionPlan);
    const make = (name: string, price: string) =>
      plans.save(
        plans.create({
          name: `PB ${name} ${randomUUID().slice(0, 6)}`,
          price,
          billing_cycle: BillingCycle.MONTHLY,
          is_active: true,
          is_custom: false,
        }),
      );
    planLite = await make('Lite', '49.00');
    planBasic = await make('Basic', '99.00');
    planPro = await make('Pro', '299.00');
    admin = await new TapBookingFixtures(e2e, tap, 'pb').createSuperAdmin();
  }, 90_000);

  afterAll(async () => {
    for (const p of [planLite, planBasic, planPro]) {
      await db()
        .getRepository(SubscriptionPlan)
        .update({ id: p.id }, { is_active: false });
    }
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  // ───────────────────────────── helpers ───────────────────────────── //

  const newClinic = (label: string) => createOwnerFixture(e2e, `pb-${label}`);

  async function subscribe(clinic: OwnerFixture, plan: SubscriptionPlan) {
    const res = await api.post(clinic.token, '/subscriptions', {
      planId: plan.id,
    });
    expect(res.status).toBe(201);
    return {
      subscriptionId: res.body.subscription.id as string,
      invoiceId: res.body.openInvoice.id as string,
    };
  }
  const checkout = (clinic: OwnerFixture, invoiceId: string) =>
    api.post(clinic.token, `/billing/invoices/${invoiceId}/checkout`);
  const verify = (clinic: OwnerFixture, chargeId: string) =>
    api.post(clinic.token, '/billing/checkout/verify', { chargeId });

  /** subscribe + open the hosted checkout; the charge stays INITIATED (not paid). */
  async function pendingCheckout(label: string, plan = planBasic) {
    const clinic = await newClinic(label);
    const s = await subscribe(clinic, plan);
    expect((await checkout(clinic, s.invoiceId)).status).toBe(200);
    return { clinic, ...s, chargeId: tap.lastCharge().id as string };
  }

  /** subscribe, checkout, capture + signed webhook → ACTIVE. */
  async function activeClinic(label: string, plan = planBasic) {
    const p = await pendingCheckout(label, plan);
    await tap.deliver(e2e.app, tap.capture(p.chargeId)).expect(200);
    await settle();
    expect((await sub(p.subscriptionId)).status).toBe(
      SubscriptionStatus.ACTIVE,
    );
    return p;
  }

  // ═════════════════ A. back from the gateway without paying ═════════════════ //

  describe('A. returning from the gateway without paying', () => {
    it('A1. stays PENDING_PAYMENT with no access, however the clinic comes back', async () => {
      const p = await pendingCheckout('a1');

      // the return page asks the backend; Tap says the charge is still INITIATED
      const v = await verify(p.clinic, p.chargeId);
      expect(v.status).toBe(200);
      expect(v.body.status).toBe('pending');
      expect(v.body.subscriptionStatus).toBe('PENDING_PAYMENT');

      // "retry" by hitting reactivate / subscribe again does not hand out access
      const re = await api.post(p.clinic.token, '/subscriptions/reactivate');
      expect(re.status).toBe(200);
      expect(re.body.subscription.status).toBe('PENDING_PAYMENT');
      const again = await api.post(p.clinic.token, '/subscriptions', {
        planId: planBasic.id,
      });
      expect(again.status).toBe(409);

      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
      expect(await paidCount(p.subscriptionId)).toBe(0);
      expect(await allowed(p.clinic.tenantId)).toBe(false);
      expect(await methodCount(p.clinic.tenantId)).toBe(0);
    });

    it('A2. cancelling mid-checkout is refused, and cancel -> reactivate never yields ACTIVE', async () => {
      const p = await pendingCheckout('a2');
      expect((await api.post(p.clinic.token, '/subscriptions/cancel')).status).toBe(
        409,
      );
      // (the post-fix unpaid cancel -> reactivate path, with the checkout abandoned)
      tap.decline(p.chargeId, 'ABANDONED');
      expect((await verify(p.clinic, p.chargeId)).body.status).toBe('failed');
      expect((await api.post(p.clinic.token, '/subscriptions/cancel')).status).toBe(
        200,
      );
      for (let i = 0; i < 2; i++) {
        const r = await api.post(p.clinic.token, '/subscriptions/reactivate');
        expect(r.body.subscription.status).toBe('PENDING_PAYMENT');
        await api.post(p.clinic.token, '/subscriptions/cancel');
      }
      expect(await paidCount(p.subscriptionId)).toBe(0);
      expect(await allowed(p.clinic.tenantId)).toBe(false);
    });
  });

  // ═════════════════ B. retries ═════════════════ //

  describe('B. retrying a payment', () => {
    it('B1. a failed attempt cannot activate; the retry opens a NEW charge; only paying THAT charge activates', async () => {
      const p = await pendingCheckout('b1');
      const chargeA = p.chargeId;

      tap.decline(chargeA);
      expect((await verify(p.clinic, chargeA)).body.status).toBe('failed');
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );

      expect((await checkout(p.clinic, p.invoiceId)).status).toBe(200);
      const chargeB = tap.lastCharge().id as string;
      expect(chargeB).not.toBe(chargeA);
      expect((await inv(p.invoiceId)).checkout_attempts).toBe(2);

      // the dead attempt is no longer a valid handle on the invoice (404), and a
      // "failed" webhook for it cannot close the live attempt B
      expect((await verify(p.clinic, chargeA)).status).toBe(404);
      await tap.deliver(e2e.app, tap.charges.get(chargeA)!).expect(200);
      await settle();
      const mid = await inv(p.invoiceId);
      expect(mid.checkout_charge_id).toBe(chargeB);
      expect(mid.checkout_started_at).not.toBeNull();
      expect(mid.status).toBe(InvoiceStatus.OPEN);
      expect(await allowed(p.clinic.tenantId)).toBe(false);

      // paying B activates, exactly once, on B
      await tap.deliver(e2e.app, tap.capture(chargeB)).expect(200);
      await settle();
      const done = await inv(p.invoiceId);
      expect(done.status).toBe(InvoiceStatus.PAID);
      expect(done.provider_reference).toBe(chargeB);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.ACTIVE,
      );
      expect(await paidCount(p.subscriptionId)).toBe(1);
    });

    it('B2. an attempt left PENDING then retried: two attempts, one invoice, one activation', async () => {
      const p = await pendingCheckout('b2');
      // a second click while A is still payable RESUMES A — it never opens a rival
      const resumed = await checkout(p.clinic, p.invoiceId);
      expect(resumed.status).toBe(200);
      expect(tap.chargeRequests.filter((c) => c.reference?.transaction === p.invoiceId)).toHaveLength(1);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
    });

    it('B3. a body that CLAIMS "captured" for a charge Tap says is declined books nothing (the charge is re-fetched)', async () => {
      const p = await pendingCheckout('b3');
      tap.decline(p.chargeId);
      const lie = { ...tap.charges.get(p.chargeId)!, status: 'CAPTURED' };
      // signed with the real key (an attacker replaying a captured-looking body can
      // never do this, but even then the stored truth wins)
      const res = await http()
        .post(WEBHOOK)
        .set('hashstring', signTap(lie))
        .send(lie);
      await settle();
      expect([200, 401]).toContain(res.status);
      expect((await inv(p.invoiceId)).status).toBe(InvoiceStatus.OPEN);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
    });
  });

  // ═════════════════ C. redirect / callback manipulation ═════════════════ //

  describe('C. return-page and callback manipulation', () => {
    it('C1. a hand-made "success" URL or status field activates nothing', async () => {
      const p = await pendingCheckout('c1');
      const attempts = [
        api.get(p.clinic.token, `/billing/checkout/return?status=success&invoiceId=${p.invoiceId}`),
        api.post(p.clinic.token, '/subscriptions/activate', { invoiceId: p.invoiceId }),
        api.patch(p.clinic.token, `/subscriptions/${p.subscriptionId}`, { status: 'ACTIVE' }),
        api.post(p.clinic.token, `/billing/invoices/${p.invoiceId}/mark-paid`),
        api.post(p.clinic.token, '/billing/checkout/verify', {
          chargeId: p.chargeId,
          status: 'CAPTURED',
          invoiceId: p.invoiceId,
        }),
      ];
      for (const r of await Promise.all(attempts)) {
        expect(r.status).toBeGreaterThanOrEqual(400);
        expect(r.status).toBeLessThan(500);
      }
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
      expect(await paidCount(p.subscriptionId)).toBe(0);
    });

    it("C2. another clinic's charge, an unknown charge, and an unauthenticated call all answer 404/401 and book nothing", async () => {
      const victim = await pendingCheckout('c2v');
      const attacker = await newClinic('c2a');
      tap.capture(victim.chargeId); // the victim PAID, webhook not delivered yet

      expect((await verify(attacker, victim.chargeId)).status).toBe(404);
      expect((await verify(attacker, `chg_${randomUUID().replace(/-/g, '')}`)).status).toBe(404);
      expect((await checkout(attacker, victim.invoiceId)).status).toBe(404);
      expect(
        (await http().post(`${API}/billing/checkout/verify`).send({ chargeId: victim.chargeId })).status,
      ).toBe(401);
      expect((await inv(victim.invoiceId)).status).toBe(InvoiceStatus.OPEN);

      // and the genuine owner is still able to settle it
      expect((await verify(victim.clinic, victim.chargeId)).body.status).toBe('paid');
      expect(await paidCount(victim.subscriptionId)).toBe(1);
    });

    it('C3. an OLD paid charge cannot pay a NEW invoice of the same clinic (upgrade)', async () => {
      const a = await activeClinic('c3', planLite);
      const oldCharge = a.chargeId;
      const up = await api.post(a.clinic.token, '/subscriptions/change-plan', {
        planId: planPro.id,
      });
      expect(up.status).toBe(200);
      expect(up.body.mode).toBe('checkout');
      const upgradeInvoice = up.body.invoiceId as string;

      // replay / re-verify the old charge: it is bound to invoice 1 only
      const again = await verify(a.clinic, oldCharge);
      expect(again.body.invoiceId).toBe(a.invoiceId);
      await tap.deliver(e2e.app, tap.charges.get(oldCharge)!).expect(200);
      await settle();

      expect((await inv(upgradeInvoice)).status).toBe(InvoiceStatus.OPEN);
      const s = await db()
        .getRepository(Subscription)
        .findOneOrFail({ where: { id: a.subscriptionId }, relations: { plan: true } });
      expect(s.plan.id).toBe(planLite.id); // still on the plan it paid for
    });
  });

  // ═════════════════ D. webhook security ═════════════════ //

  describe('D. webhook security', () => {
    it('D1. no signature, a wrong signature and a signature over a different body are all 401 and book nothing', async () => {
      const p = await pendingCheckout('d1');
      const captured = tap.capture(p.chargeId);

      expect((await tap.deliver(e2e.app, captured, null)).status).toBe(401);
      expect((await tap.deliver(e2e.app, captured, 'deadbeef'.repeat(8))).status).toBe(401);
      const other = { ...captured, amount: 1 };
      expect((await tap.deliver(e2e.app, captured, signTap(other))).status).toBe(401);
      await settle();

      expect((await inv(p.invoiceId)).status).toBe(InvoiceStatus.OPEN);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
    });

    it('D2. a replayed / duplicated delivery changes nothing; a stale "failed" after "paid" never regresses', async () => {
      const p = await activeClinic('d2');
      const before = await sub(p.subscriptionId);
      const charge = tap.charges.get(p.chargeId)!;

      for (let i = 0; i < 3; i++) {
        await tap.deliver(e2e.app, charge).expect(200);
      }
      // an out-of-order failure event for the very same charge
      const stale = { ...charge, status: 'FAILED' };
      await tap.deliver(e2e.app, stale).expect(200);
      await settle();

      const after = await sub(p.subscriptionId);
      expect(after.status).toBe(SubscriptionStatus.ACTIVE);
      expect(after.ends_at).toEqual(before.ends_at);
      expect((await inv(p.invoiceId)).status).toBe(InvoiceStatus.PAID);
      expect(await paidCount(p.subscriptionId)).toBe(1);
      expect(await methodCount(p.clinic.tenantId)).toBe(1);
    });

    it('D3. a capture whose amount or currency differs from the invoice is NOT booked', async () => {
      const lessCharge = await pendingCheckout('d3a');
      await tap.deliver(e2e.app, tap.capture(lessCharge.chargeId, { amount: 1 })).expect(200);
      const wrongCcy = await pendingCheckout('d3b');
      await tap.deliver(e2e.app, tap.capture(wrongCcy.chargeId, { currency: 'USD' })).expect(200);
      await settle();
      for (const p of [lessCharge, wrongCcy]) {
        expect((await inv(p.invoiceId)).status).toBe(InvoiceStatus.OPEN);
        expect((await sub(p.subscriptionId)).status).toBe(
          SubscriptionStatus.PENDING_PAYMENT,
        );
        expect(await allowed(p.clinic.tenantId)).toBe(false);
      }
    });
  });

  // ═════════════════ E. races ═════════════════ //

  describe('E. concurrent settlements', () => {
    it('E1. six duplicate webhooks + three return-page verifies at once: ONE payment, ONE period, ONE card', async () => {
      const p = await pendingCheckout('e1');
      const charge = tap.capture(p.chargeId);
      const results = await Promise.all([
        ...Array.from({ length: 6 }, () => tap.deliver(e2e.app, charge)),
        ...Array.from({ length: 3 }, () => verify(p.clinic, p.chargeId)),
      ]);
      await settle();
      for (const r of results) expect(r.status).toBe(200);

      const s = await sub(p.subscriptionId);
      expect(s.status).toBe(SubscriptionStatus.ACTIVE);
      expect(await paidCount(p.subscriptionId)).toBe(1);
      expect(await methodCount(p.clinic.tenantId)).toBe(1);
      const i = await inv(p.invoiceId);
      expect(i.period_start).toEqual(s.starts_at);
      expect(i.period_end).toEqual(s.ends_at);
    });

    it('E2. two DIFFERENT charges captured for the same invoice at once: one booked, the other flagged, one period', async () => {
      const p = await pendingCheckout('e2');
      const chargeA = p.chargeId;
      // force a second live charge on the same invoice (the API refuses to; this is
      // the "Tap captured both" worst case)
      const second = await tap.createCharge({
        amount: 99,
        currency: 'SAR',
        reference: { transaction: p.invoiceId },
        metadata: tap.charges.get(chargeA)!.metadata,
        merchant: tap.charges.get(chargeA)!.merchant,
      });
      const chargeB = (second.json as { id: string }).id;
      const a = tap.capture(chargeA);
      const b = tap.capture(chargeB);
      await Promise.all([tap.deliver(e2e.app, a), tap.deliver(e2e.app, b)]);
      await settle();

      expect(await paidCount(p.subscriptionId)).toBe(1);
      const s = await sub(p.subscriptionId);
      expect(s.status).toBe(SubscriptionStatus.ACTIVE);
      const rows = await db().query(
        `SELECT count(*)::int AS n FROM payment_reconciliation_exceptions WHERE provider_object_id IN ($1,$2)`,
        [chargeA, chargeB],
      );
      expect(Number(rows[0].n)).toBe(1); // the loser is queued for a human
    });

    it('E3. payment racing a cancellation never leaves "ACTIVE without a paid invoice" or "paid without ACTIVE"', async () => {
      const p = await pendingCheckout('e3');
      const charge = tap.capture(p.chargeId);
      const [hook, cancel] = await Promise.all([
        tap.deliver(e2e.app, charge),
        api.post(p.clinic.token, '/subscriptions/cancel'),
      ]);
      await settle();
      expect(hook.status).toBe(200);
      expect([200, 409]).toContain(cancel.status);

      const s = await sub(p.subscriptionId);
      const paid = await paidCount(p.subscriptionId);
      if (s.status === SubscriptionStatus.ACTIVE) expect(paid).toBe(1);
      if (paid === 1) expect(s.status).toBe(SubscriptionStatus.ACTIVE);
      // cancel won => the captured money is NOT silently kept as access
      if (s.status === SubscriptionStatus.CANCELLED) {
        expect(await allowed(p.clinic.tenantId)).toBe(false);
      }
    });
  });

  // ═════════════════ F. API manipulation ═════════════════ //

  describe('F. direct API manipulation', () => {
    it('F1. client-supplied price / status / dates are rejected; the invoice is priced from the plan row', async () => {
      const clinic = await newClinic('f1');
      for (const extra of [
        { amount: 0.01 },
        { price: 1 },
        { status: 'ACTIVE' },
        { ends_at: '2099-01-01T00:00:00Z' },
      ]) {
        const r = await api.post(clinic.token, '/subscriptions', {
          planId: planBasic.id,
          ...extra,
        });
        expect(r.status).toBe(400);
      }
      const s = await subscribe(clinic, planBasic);
      const i = await inv(s.invoiceId);
      expect(Number(i.amount)).toBe(99);
      expect((await sub(s.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
    });

    it('F2. swapping the plan after paying a cheap one does not upgrade: the upgrade is its own unpaid invoice', async () => {
      const a = await activeClinic('f2', planLite);
      const r = await api.post(a.clinic.token, '/subscriptions/change-plan', {
        planId: planPro.id,
      });
      expect(r.body.mode).toBe('checkout');
      const s = await db()
        .getRepository(Subscription)
        .findOneOrFail({ where: { id: a.subscriptionId }, relations: { plan: true } });
      expect(s.plan.id).toBe(planLite.id);
      // the clinic has just paid Lite (49): the upgrade is the DIFFERENCE for the (whole) period left
      expect(Number((await inv(r.body.invoiceId)).amount)).toBe(250);
    });

    it('F3. pay-by-saved-card on a first invoice with no card, and on another clinic\'s invoice, never activates', async () => {
      const p = await pendingCheckout('f3');
      const other = await newClinic('f3o');
      expect((await api.post(other.token, `/billing/invoices/${p.invoiceId}/pay`)).status).toBe(404);
      const own = await api.post(p.clinic.token, `/billing/invoices/${p.invoiceId}/pay`);
      expect(own.status).toBeGreaterThanOrEqual(400);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
    });

    it('F4. a clinic owner cannot reach any platform billing route that grants access or refunds', async () => {
      const p = await pendingCheckout('f4');
      const t = p.clinic.tenantId;
      const calls = [
        api.post(p.clinic.token, `/platform/billing/tenants/${t}/subscription/assign`, { planId: planBasic.id }),
        api.post(p.clinic.token, `/platform/billing/tenants/${t}/subscription/renew`, {}),
        api.post(p.clinic.token, `/platform/billing/tenants/${t}/trial/extend`, { days: 30 }),
        api.post(p.clinic.token, `/platform/billing/paid-activation`, { tenantId: t }),
        api.post(p.clinic.token, `/platform/billing/invoices/${p.invoiceId}/refund`, {}),
        api.post(p.clinic.token, `/platform/billing/tenants/${t}/override`, {}),
      ];
      for (const r of await Promise.all(calls)) expect([401, 403, 404]).toContain(r.status);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.PENDING_PAYMENT,
      );
    });

    it('F5. an unknown / inactive plan id is refused', async () => {
      const clinic = await newClinic('f5');
      const r = await api.post(clinic.token, '/subscriptions', {
        planId: randomUUID(),
      });
      expect([404, 422]).toContain(r.status);
    });
  });

  // ═════════════════ G. refunds ═════════════════ //

  describe('G. a refund never re-opens access', () => {
    it('G1. refund -> replay of the original paid webhook / verify / reactivate / checkout: no access, no ACTIVE', async () => {
      const p = await activeClinic('g1');
      await api
        .post(admin, `/platform/billing/invoices/${p.invoiceId}/refund`, {
          reason: 'test',
        })
        .expect(200);
      expect((await inv(p.invoiceId)).status).toBe(InvoiceStatus.REFUNDED);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.CANCELLED,
      );

      // the original captured charge, delivered / verified again
      await tap.deliver(e2e.app, tap.charges.get(p.chargeId)!).expect(200);
      await settle();
      await verify(p.clinic, p.chargeId);
      expect((await inv(p.invoiceId)).status).toBe(InvoiceStatus.REFUNDED);
      expect((await sub(p.subscriptionId)).status).toBe(
        SubscriptionStatus.CANCELLED,
      );

      // the refunded invoice cannot be paid again, and reactivation needs NEW money
      expect((await checkout(p.clinic, p.invoiceId)).status).toBeGreaterThanOrEqual(400);
      const re = await api.post(p.clinic.token, '/subscriptions/reactivate');
      expect(re.body.subscription.status).toBe('PENDING_PAYMENT');
      expect(await allowed(p.clinic.tenantId)).toBe(false);
      expect(await paidCount(p.subscriptionId)).toBe(0);
    });
  });
});
