/**
 * Trial-expiry audit (2026-11) regressions that need a REAL database — plan v2 phases B2, D2, F1.
 *
 *  - D2  a price-0 plan is self-subscribable only when flagged `is_public_free_tier`;
 *  - F1  a refund recorded on cancellation is capped by what the patient's payments still hold;
 *  - B2  the scheduled-campaign sweep never lets a locked clinic's campaigns occupy its batch.
 *
 * The unit specs prove the logic against mocks; these prove the SQL and the HTTP wiring against
 * the migrated schema. Every fixture is scoped under tenants/plans it creates and removed after.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  setPaidMode,
  resetBillingMode,
} from './utils/subscription-e2e-fixtures';

import { AppointmentsService } from '../src/modules/appointment/appointment.service';
import { CampaignScheduledLaunchService } from '../src/modules/campaigns/campaign-scheduled-launch.service';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { Appointment } from '../src/entities/Calendar&Appointments/Appointment';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { Customer } from '../src/entities/CRM/Customer';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import {
  AppointmentPaymentStatus,
  AppointmentStatus,
  BillingCycle,
} from '../src/entities/enums';

const API = '/api/v1';

describe('Trial-expiry audit regressions — real Postgres', () => {
  let e2e: E2eApp;
  const planIds: string[] = [];
  const tenantIds: string[] = [];

  beforeAll(async () => {
    e2e = await createE2eApp();
    await setPaidMode(e2e);
  }, 90_000);

  afterAll(async () => {
    for (const id of planIds) {
      await e2e.dataSource.query(
        `DELETE FROM subscriptions WHERE "planId" = $1`,
        [id],
      );
      await e2e.dataSource.query(
        `DELETE FROM subscription_plans WHERE id = $1`,
        [id],
      );
    }
    for (const t of tenantIds) {
      await e2e.dataSource.query(
        `DELETE FROM public_discovery_locked WHERE tenant_id = $1`,
        [t],
      );
      await e2e.dataSource.query(
        `DELETE FROM campaigns WHERE "tenantId" = $1`,
        [t],
      );
      await e2e.dataSource.query(
        `DELETE FROM notification_rules WHERE "tenantId" = $1`,
        [t],
      );
      await e2e.dataSource.query(`DELETE FROM payments WHERE "tenantId" = $1`, [
        t,
      ]);
      await e2e.dataSource.query(
        `DELETE FROM subscriptions WHERE "tenantId" = $1`,
        [t],
      );
      await cleanupTenant(e2e, t);
    }
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 60_000);

  const newOwner = async (label: string): Promise<OwnerFixture> => {
    const o = await createOwnerFixture(e2e, label);
    tenantIds.push(o.tenantId);
    return o;
  };

  // ══════════════════════ D2 — price-0 plan lock ══════════════════════════ //

  describe('D2: a price-0 plan is self-subscribable only as the flagged public free tier', () => {
    let unflagged: SubscriptionPlan;
    let flagged: SubscriptionPlan;
    let paid: SubscriptionPlan;
    let owner: OwnerFixture;

    const makePlan = (name: string, price: string, publicFree: boolean) => {
      const repo = e2e.dataSource.getRepository(SubscriptionPlan);
      return repo.save(
        repo.create({
          name: `${name} ${randomUUID().slice(0, 6)}`,
          price,
          billing_cycle: BillingCycle.MONTHLY,
          is_active: true,
          is_custom: false,
          is_public_free_tier: publicFree,
        }),
      );
    };

    beforeAll(async () => {
      unflagged = await makePlan('E2E Zero hidden', '0.00', false);
      flagged = await makePlan('E2E Zero public', '0.00', true);
      paid = await makePlan('E2E Paid', '99.00', false);
      planIds.push(unflagged.id, flagged.id, paid.id);
      owner = await newOwner('d2-plan');
    });

    it('the clinic plan list shows the flagged free tier and the paid plan, never the unflagged price-0 plan', async () => {
      const res = await request(e2e.app.getHttpServer())
        .get(`${API}/subscriptions/plans`)
        .set(...authHeader(owner.token))
        .expect(200);
      const ids = (res.body.data ?? res.body).map((p: { id: string }) => p.id);
      expect(ids).toContain(flagged.id);
      expect(ids).toContain(paid.id);
      expect(ids).not.toContain(unflagged.id);
    });

    it('subscribing to the unflagged price-0 plan is refused (422) and writes no subscription', async () => {
      await request(e2e.app.getHttpServer())
        .post(`${API}/subscriptions`)
        .set(...authHeader(owner.token))
        .send({ planId: unflagged.id })
        .expect(422);
      const rows = await e2e.dataSource.query(
        `SELECT 1 FROM subscriptions WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
      expect(rows).toHaveLength(0);
    });

    it('subscribing to the flagged free tier succeeds', async () => {
      const res = await request(e2e.app.getHttpServer())
        .post(`${API}/subscriptions`)
        .set(...authHeader(owner.token))
        .send({ planId: flagged.id });
      expect([200, 201]).toContain(res.status);
      const rows = await e2e.dataSource.query(
        `SELECT "planId" FROM subscriptions WHERE "tenantId" = $1`,
        [owner.tenantId],
      );
      expect(rows.map((r: { planId: string }) => r.planId)).toEqual([
        flagged.id,
      ]);
    });

    it('un-flagging the plan closes it again for the next clinic', async () => {
      await e2e.dataSource.query(
        `UPDATE subscription_plans SET is_public_free_tier = false WHERE id = $1`,
        [flagged.id],
      );
      const other = await newOwner('d2-plan-2');
      await request(e2e.app.getHttpServer())
        .post(`${API}/subscriptions`)
        .set(...authHeader(other.token))
        .send({ planId: flagged.id })
        .expect(422);
    });
  });

  // ══════════════════════ F1 — refund cap ═════════════════════════════════ //

  describe('F1: a recorded refund cannot exceed what the patient actually paid', () => {
    let owner: OwnerFixture;
    let branchId: string;
    let customerId: string;
    let service: AppointmentsService;

    beforeAll(async () => {
      owner = await newOwner('f1-refund');
      service = e2e.app.get(AppointmentsService);
      const ds = e2e.dataSource;
      const suffix = randomUUID().slice(0, 8);
      const branch = await ds.getRepository(Branch).save(
        ds.getRepository(Branch).create({
          tenant: { id: owner.tenantId } as Tenant,
          name: `Branch ${suffix}`,
          timezone: 'UTC',
          is_active: true,
        }),
      );
      branchId = branch.id;
      const customer = await ds.getRepository(Customer).save(
        ds.getRepository(Customer).create({
          tenant: { id: owner.tenantId } as Tenant,
          full_name: `Patient ${suffix}`,
          phone: `+9665${suffix.slice(0, 8)}`,
          email: `patient-${suffix}@example.test`,
        }),
      );
      customerId = customer.id;
    }, 60_000);

    const book = async (
      paymentStatus: AppointmentPaymentStatus,
      total: number | null,
    ): Promise<string> => {
      const repo = e2e.dataSource.getRepository(Appointment);
      const start = new Date(
        Date.now() + (7 + Math.floor(Math.random() * 300)) * 86_400_000,
      );
      const apt = await repo.save(
        repo.create({
          tenant: { id: owner.tenantId } as Tenant,
          branch: { id: branchId } as Branch,
          customer: { id: customerId } as Customer,
          start_at: start,
          end_at: new Date(start.getTime() + 30 * 60_000),
          status: AppointmentStatus.CONFIRMED,
          payment_status: paymentStatus,
          total_amount: total ?? undefined,
        } as Partial<Appointment>),
      );
      return apt.id;
    };

    const pay = (
      appointmentId: string,
      amount: number,
      refunded = 0,
      status = 'PAID',
    ) =>
      e2e.dataSource.query(
        `INSERT INTO payments ("tenantId", "appointmentId", amount, refunded_amount, status, currency, paid_at)
         VALUES ($1, $2, $3, $4, $5, 'SAR', now())`,
        [owner.tenantId, appointmentId, amount, refunded, status],
      );

    const cancel = (id: string, refundAmount: number) =>
      service.cancel(owner.tenantId, owner.userId, id, {
        reason: 'e2e',
        refundAmount,
      } as never);

    it('refuses a refund above a part-paid booking’s collected money even though it is under the total', async () => {
      const id = await book(AppointmentPaymentStatus.DEPOSIT_PAID, 200);
      await pay(id, 60);
      await expect(cancel(id, 100)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      const [row] = await e2e.dataSource.query(
        `SELECT status FROM appointments WHERE id = $1`,
        [id],
      );
      expect(row.status).toBe('CONFIRMED'); // nothing was written
    });

    it('the held amount is net of what was already refunded (100 paid, 70 refunded → 30 left)', async () => {
      const id = await book(AppointmentPaymentStatus.PARTIALLY_REFUNDED, 100);
      await pay(id, 100, 70, 'PARTIALLY_REFUNDED');
      await expect(cancel(id, 31)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(cancel(id, 30)).resolves.toBeDefined();
    });

    it('caps by the payments when the appointment has no total', async () => {
      const id = await book(AppointmentPaymentStatus.PAID, null);
      await pay(id, 40);
      await expect(cancel(id, 41)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    });

    it('refuses a refund on a booking that never collected anything', async () => {
      const id = await book(AppointmentPaymentStatus.UNPAID, 150);
      await expect(cancel(id, 50)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      const [row] = await e2e.dataSource.query(
        `SELECT payment_status FROM appointments WHERE id = $1`,
        [id],
      );
      expect(row.payment_status).toBe('UNPAID'); // not flipped to REFUNDED
    });

    it('a cancellation with no refund still works on an unpaid booking', async () => {
      const id = await book(AppointmentPaymentStatus.UNPAID, 150);
      await expect(
        service.cancel(owner.tenantId, owner.userId, id, {
          reason: 'e2e',
        } as never),
      ).resolves.toBeDefined();
    });
  });

  // ══════════════════════ B2 — campaign starvation ════════════════════════ //

  describe('B2: locked clinics’ scheduled campaigns never occupy the sweep’s batch', () => {
    it('with 55 overdue campaigns of a locked clinic, another clinic’s campaign is still picked up', async () => {
      const locked = await newOwner('b2-locked');
      const open = await newOwner('b2-open');
      const ds = e2e.dataSource;

      for (const t of [locked.tenantId, open.tenantId]) {
        await ds.query(
          `INSERT INTO notification_rules ("tenantId", rule_key, trigger_event, is_active)
           VALUES ($1, 'scheduled_promotion', 'campaign.scheduled', true)`,
          [t],
        );
      }
      await ds.query(
        `INSERT INTO public_discovery_locked (tenant_id) VALUES ($1)`,
        [locked.tenantId],
      );

      const now = new Date();
      // Older than the open clinic's campaign, so under the old query they sort FIRST and fill the
      // whole LIMIT 50 batch.
      await ds.query(
        `INSERT INTO campaigns ("tenantId", type, name, lifecycle, scheduled_at)
         SELECT $1, 'PROMOTION', 'locked ' || g, 'SCHEDULED', $2::timestamptz - (g || ' minutes')::interval - interval '1 hour'
           FROM generate_series(1, 55) g`,
        [locked.tenantId, now],
      );
      const [{ id: openCampaign }] = await ds.query(
        `INSERT INTO campaigns ("tenantId", type, name, lifecycle, scheduled_at)
         VALUES ($1, 'PROMOTION', 'open one', 'SCHEDULED', $2::timestamptz - interval '10 minutes') RETURNING id`,
        [open.tenantId, now],
      );

      const sweep = e2e.app.get(CampaignScheduledLaunchService);
      const launch = jest.spyOn(
        (
          sweep as unknown as {
            execution: { launch: (...a: unknown[]) => Promise<unknown> };
          }
        ).execution,
        'launch',
      );
      launch.mockResolvedValue(undefined);

      const res = await sweep.sweep(now);

      // The batch query saw ONLY the open clinic's campaign: the 55 older ones of the locked
      // clinic did not take its place. (Whether it then launches depends on the clinic's plan -
      // this fixture has none, so it is skipped as lapsed; what matters is that it was reached.)
      expect(res.due).toBe(1);
      expect((res.launched ?? 0) + (res.failed ?? 0) + (res.skipped ?? 0)).toBe(
        1,
      );
      for (const call of launch.mock.calls) expect(call[1]).toBe(openCampaign);
      const stillScheduled = await ds.query(
        `SELECT count(*)::int AS n FROM campaigns WHERE "tenantId" = $1 AND lifecycle = 'SCHEDULED'`,
        [locked.tenantId],
      );
      expect(stillScheduled[0].n).toBe(55); // untouched, nothing lost
      launch.mockRestore();
    });
  });
});
