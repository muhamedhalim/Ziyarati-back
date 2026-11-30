/**
 * The monthly invoice meter (`max_invoices`): real HTTP, real Postgres + Redis.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  setPaidMode,
  resetBillingMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { Customer } from '../src/entities/CRM/Customer';
import { StaffProfile } from '../src/entities/Staff/StaffProfile';
import { Payment } from '../src/entities/Payments/Payment';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { User } from '../src/entities/Auth&RBAC/User';
import {
  AppointmentSource,
  AppointmentStatus,
  BillingCycle,
  PaymentStatus,
} from '../src/entities/enums';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { TenantMetricCreditsService } from '../src/modules/subscription-billing/tenant-metric-credits.service';
import { TrialUsageService } from '../src/modules/subscription-billing/trial-usage.service';
import { USAGE_METRIC } from '../src/modules/subscription-billing/usage-metric';
import { PaymentOutcomeService } from '../src/worker/payment-outcome.service';
import { AppointmentsService } from '../src/modules/appointment/appointment.service';
import { BillingUpgradeEntitlementListener } from '../src/modules/billing-upgrades/billing-upgrade-entitlement.listener';
import { ResourceEntitlementListener } from '../src/modules/resource-pricing/resource-entitlement.listener';
import { PaymentLinkService } from '../src/modules/payments/payment-link.service';
import { UsageService } from '../src/modules/subscription-billing/usage.service';

const API = '/api/v1';

describe('Monthly invoice meter — real Postgres + Redis', () => {
  let e2e: E2eApp;

  const db = () => e2e.dataSource;
  const get = <T>(cls: new (...a: never[]) => T) =>
    e2e.moduleRef.get(cls, { strict: false });
  const post = (token: string, url: string, body: object = {}) =>
    request(e2e.app.getHttpServer())
      .post(`${API}${url}`)
      .set(...authHeader(token))
      .set('Idempotency-Key', randomUUID())
      .send(body);
  const data = (res: request.Response) => res.body.data ?? res.body;
  const count = async (table: 'invoices' | 'payments', tenantId: string) =>
    (
      await db().query(
        `SELECT count(*)::int AS n FROM ${table} WHERE "tenantId" = $1`,
        [tenantId],
      )
    )[0].n as number;
  const used = async (tenantId: string): Promise<number> =>
    (
      await db().query(
        `SELECT COALESCE(SUM(invoices_used), 0)::int AS n FROM subscription_usage WHERE tenant_id = $1`,
        [tenantId],
      )
    )[0].n;
  const capped = (label: string, max: number) =>
    createSubscribedOwnerFixture(e2e, label, { max_invoices: max });

  /** A completed visit with a fee, ready to be checked out. */
  const completedVisit = async (clinic: SubscribedOwnerFixture) => {
    const tenant = { id: clinic.tenantId } as Tenant;
    const suffix = randomUUID().slice(0, 8);
    const branch = await db()
      .getRepository(Branch)
      .save({ tenant, name: `B ${suffix}`, timezone: 'UTC', is_active: true });
    const user = await db()
      .getRepository(User)
      .save({
        tenant,
        email: `doc-${suffix}@example.test`,
        full_name: 'Doc',
        is_active: true,
      });
    const staff = await db()
      .getRepository(StaffProfile)
      .save({
        public_slug: `stf-${suffix}`,
        tenant,
        user: { id: user.id } as User,
        title: 'Doctor',
        is_available_for_booking: true,
      });
    const customer = await db()
      .getRepository(Customer)
      .save({
        tenant,
        full_name: `Patient ${suffix}`,
        phone: `+9665${suffix}`,
      });
    const startAt = new Date(Date.now() - 3_600_000);
    const visit = await db()
      .getRepository(Appointment)
      .save({
        tenant,
        branch: { id: branch.id } as Branch,
        customer: { id: customer.id } as Customer,
        staff: { id: staff.id } as StaffProfile,
        start_at: startAt,
        end_at: new Date(startAt.getTime() + 1_800_000),
        status: AppointmentStatus.COMPLETED,
        source: AppointmentSource.MANUAL,
        total_amount: 100,
        currency: 'SAR',
      });
    return visit.id;
  };

  /** Runs the worker's consumer for a captured online payment. */
  const capture = async (tenantId: string) => {
    const payment = await db()
      .getRepository(Payment)
      .save({
        tenant: { id: tenantId } as Tenant,
        amount: '50.00' as never,
        currency: 'SAR',
        status: PaymentStatus.PAID,
        purpose: 'MANUAL' as never,
        paid_at: new Date(),
      });
    const consumer = new PaymentOutcomeService(
      db(),
      get(AppointmentsService),
      get(BillingUpgradeEntitlementListener),
      get(ResourceEntitlementListener),
      get(PaymentLinkService),
      get(UsageService),
    );
    await consumer.process({
      tenantId,
      paymentId: payment.id,
      outcome: 'paid',
    });
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
  }, 90_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  it('refuses a manual invoice over the limit, and voiding does not free it', async () => {
    const clinic = await capped('inv-cap', 1);

    const first = await post(clinic.token, '/invoices');
    expect(first.status).toBe(201);
    const id = data(first).id;
    const over = await post(clinic.token, '/invoices');
    expect(over.status).toBe(422);

    expect((await post(clinic.token, `/invoices/${id}/finalize`)).status).toBe(
      200,
    );
    const voided = await post(clinic.token, `/invoices/${id}/void`, {
      reason: 'entered by mistake',
    });
    expect(voided.status).toBe(200);
    expect((await post(clinic.token, '/invoices')).status).toBe(422);
    expect(await count('invoices', clinic.tenantId)).toBe(1);
    expect(await used(clinic.tenantId)).toBe(1);
  });

  it('does not let concurrent invoices pass the limit together', async () => {
    const clinic = await capped('inv-race', 2);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => post(clinic.token, '/invoices')),
    );

    expect(results.map((r) => r.status).sort()).toEqual([
      201, 201, 422, 422, 422,
    ]);
    expect(await count('invoices', clinic.tenantId)).toBe(2);
    expect(await used(clinic.tenantId)).toBe(2);
  });

  it('spends a prepaid credit once the allowance is used up', async () => {
    const clinic = await capped('inv-credit', 1);
    expect((await post(clinic.token, '/invoices')).status).toBe(201);
    await e2e.app
      .get(TenantMetricCreditsService)
      .credit(clinic.tenantId, USAGE_METRIC.INVOICES, 1);

    expect((await post(clinic.token, '/invoices')).status).toBe(201);
    expect((await post(clinic.token, '/invoices')).status).toBe(422);
  });

  it('rolls back a counter checkout at the limit: no invoice, no payment', async () => {
    const clinic = await capped('inv-visit', 1);
    const [a, b] = [await completedVisit(clinic), await completedVisit(clinic)];
    const checkout = (visit: string) =>
      post(clinic.token, `/appointments/${visit}/checkout`, {
        payment: { method: 'cash', amount: 100, amountReceived: 100 },
      });

    expect((await checkout(a)).status).toBeLessThan(300);
    expect((await checkout(b)).status).toBe(422);

    expect(await count('invoices', clinic.tenantId)).toBe(1);
    expect(await count('payments', clinic.tenantId)).toBe(1);
    expect(await used(clinic.tenantId)).toBe(1);
  });

  it('never refuses the invoice of a captured online payment', async () => {
    const clinic = await capped('inv-capture', 1);
    expect((await post(clinic.token, '/invoices')).status).toBe(201);

    await capture(clinic.tenantId);

    expect(await count('invoices', clinic.tenantId)).toBe(2);
    expect(await used(clinic.tenantId)).toBe(2);
    const breakdown = await request(e2e.app.getHttpServer())
      .get(`${API}/usage/breakdown`)
      .set(...authHeader(clinic.token));
    expect(data(breakdown).metrics.invoices).toMatchObject({
      used: 2,
      limit: 1,
      exceeded: true,
    });
  });

  it('counts the trial’s invoices on the activation quote', async () => {
    const plans = db().getRepository(SubscriptionPlan);
    const plan = await plans.save(
      plans.create({
        name: `Inv One ${randomUUID().slice(0, 6)}`,
        price: '100.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_invoices: 1,
      }),
    );
    const clinic = await createOwnerFixture(e2e, 'inv-trial');
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '1 day', trial_ends_at = now() + interval '13 days' WHERE id = $1`,
      [clinic.tenantId],
    );
    e2e.app.get(AccessControlService).invalidate(clinic.tenantId);
    for (let i = 0; i < 3; i++) {
      expect((await post(clinic.token, '/invoices')).status).toBe(201);
    }

    const quote = await get(TrialUsageService).quote(clinic.tenantId, plan);

    // The add-on is unpriced until an admin sets it, so the 2 over are listed, not charged.
    const over = [...quote.lines, ...quote.notCharged].find(
      (l) => l.itemKey === USAGE_METRIC.INVOICES,
    );
    expect(over).toMatchObject({ overage: 2 });
    await plans.update({ id: plan.id }, { is_active: false });
  });
});
