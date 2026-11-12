/**
 * SUB-12 follow-up - platform roll-ups count a clinic's month ONCE.
 *
 * Re-subscribing in the same month seeds the new subscription's usage row with what the earlier
 * subscriptions already used (SUB-12), so the rows of one month form a chain (100, then 120 which
 * already contains the 100). A platform total that SUMs every row counts the early usage twice.
 * Proven here against real rows produced by the real `UsageService`, and read back through the
 * platform summary and the per-metric platform drilldown - with the clinic-level figure (which was
 * always right) shown to agree.
 */
import { randomUUID } from 'node:crypto';

import {
  cleanupTenant,
  createE2eApp,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  cleanupSubscriptionFixture,
  createSubscribedOwnerFixture,
  resetBillingMode,
  setPaidMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { UsageService } from '../src/modules/subscription-billing/usage.service';
import { PlatformUsageService } from '../src/modules/platform-usage/platform-usage.service';
import { Subscription } from '../src/entities/SaaS-Core/Subscription';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { SubscriptionStatus } from '../src/entities/enums';
import { USAGE_METRIC } from '../src/modules/subscription-billing/usage-metric';
import { currentPeriodMonth } from '../src/modules/ai/ai.constants';

describe('Platform usage roll-ups do not double count a re-subscription - real Postgres', () => {
  let e2e: E2eApp;
  let usage: UsageService;
  let platform: PlatformUsageService;
  const owners: SubscribedOwnerFixture[] = [];
  const db = () => e2e.dataSource;
  const period = currentPeriodMonth();

  const bookings = async () =>
    (await platform.summary(period)).totals.totalBookings;
  const drilled = async () =>
    (await platform.platformMetricDrilldown('appointments', period)).summary
      .used;
  /** Cancel the clinic's current subscription and start a new one in the same month. */
  async function resubscribe(o: SubscribedOwnerFixture): Promise<string> {
    await db().query(
      `UPDATE subscriptions SET status = $2 WHERE "tenantId" = $1 AND status <> $2`,
      [o.tenantId, SubscriptionStatus.CANCELLED],
    );
    const repo = db().getRepository(Subscription);
    const next = await repo.save(
      repo.create({
        tenant: { id: o.tenantId } as Tenant,
        plan: { id: o.planId } as SubscriptionPlan,
        status: SubscriptionStatus.ACTIVE,
        starts_at: new Date(),
        ends_at: new Date(Date.now() + 365 * 86_400_000),
        auto_renew: true,
      }),
    );
    return next.id;
  }
  const rowsOf = (tenantId: string) =>
    db().query(
      `SELECT subscription_id, appointments_used FROM subscription_usage
        WHERE tenant_id = $1 AND period_month = $2 ORDER BY appointments_used`,
      [tenantId, period],
    ) as Promise<
      Array<{ subscription_id: string | null; appointments_used: number }>
    >;

  beforeAll(async () => {
    e2e = await createE2eApp();
    usage = e2e.moduleRef.get(UsageService, { strict: false });
    platform = e2e.moduleRef.get(PlatformUsageService, { strict: false });
    await setPaidMode(e2e);
  }, 120_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    for (const o of owners) {
      await cleanupSubscriptionFixture(e2e, o.tenantId, o.planId).catch(
        () => undefined,
      );
      await db()
        .query(`DELETE FROM subscription_usage WHERE tenant_id = $1`, [
          o.tenantId,
        ])
        .catch(() => undefined);
      await db()
        .query(`DELETE FROM subscriptions WHERE "tenantId" = $1`, [o.tenantId])
        .catch(() => undefined);
      await cleanupTenant(e2e, o.tenantId).catch(() => undefined);
    }
    await e2e.app.close();
  }, 60_000);

  it('cancel + re-subscribe + re-subscribe in one month counts the clinic once, plus its trial usage', async () => {
    const before = await bookings();
    const beforeDrill = await drilled();

    // Clinic 1: three subscriptions in the same month.
    const c1 = await createSubscribedOwnerFixture(
      e2e,
      `ru-${randomUUID().slice(0, 6)}`,
      {},
    );
    owners.push(c1);
    await usage.increment(c1.tenantId, USAGE_METRIC.APPOINTMENTS, 100); // A: 100
    await resubscribe(c1);
    await usage.increment(c1.tenantId, USAGE_METRIC.APPOINTMENTS, 20); //  B: 100 (carried) + 20
    await resubscribe(c1);
    await usage.increment(c1.tenantId, USAGE_METRIC.APPOINTMENTS, 5); //   C: 120 (carried) + 5

    // The chain really is a chain, as SUB-12 promises (the thing a naive SUM would trip on).
    expect(
      (await rowsOf(c1.tenantId)).map((r) => Number(r.appointments_used)),
    ).toEqual([100, 120, 125]);

    // Clinic 2: one subscription. Clinic 3: no plan at all (its trial), usage recorded without one.
    const c2 = await createSubscribedOwnerFixture(
      e2e,
      `ru-${randomUUID().slice(0, 6)}`,
      {},
    );
    owners.push(c2);
    await usage.increment(c2.tenantId, USAGE_METRIC.APPOINTMENTS, 50);
    const c3 = await createSubscribedOwnerFixture(
      e2e,
      `ru-${randomUUID().slice(0, 6)}`,
      {},
    );
    owners.push(c3);
    await db().query(
      `UPDATE subscriptions SET status = $2 WHERE "tenantId" = $1`,
      [c3.tenantId, SubscriptionStatus.CANCELLED],
    );
    await usage.increment(c3.tenantId, USAGE_METRIC.APPOINTMENTS, 30);
    expect((await rowsOf(c3.tenantId)).map((r) => r.subscription_id)).toEqual([
      null,
    ]);

    // 125 (clinic 1, once) + 50 + 30 - NOT 100 + 120 + 125 + 50 + 30.
    expect((await bookings()) - before).toBe(205);
    expect((await drilled()) - beforeDrill).toBe(205);

    // The clinic-level figure was always right, and still is.
    const c1Used = (await usage.getBreakdown(c1.tenantId)).metrics.appointments
      .used;
    expect(c1Used).toBe(125);
  });

  it('a clinic that also used the platform before subscribing adds that trial usage to its chain', async () => {
    const before = await bookings();
    const c = await createSubscribedOwnerFixture(
      e2e,
      `ru-${randomUUID().slice(0, 6)}`,
      {},
    );
    owners.push(c);
    // Trial: no plan yet, 40 appointments recorded against the subscription-less row.
    await db().query(
      `UPDATE subscriptions SET status = $2 WHERE "tenantId" = $1`,
      [c.tenantId, SubscriptionStatus.CANCELLED],
    );
    await usage.increment(c.tenantId, USAGE_METRIC.APPOINTMENTS, 40);
    // Then it subscribes and uses 10 more (not seeded from the trial row).
    await resubscribe(c);
    await usage.increment(c.tenantId, USAGE_METRIC.APPOINTMENTS, 10);
    const rows = await rowsOf(c.tenantId);
    expect(rows.map((r) => Number(r.appointments_used))).toEqual([10, 40]);
    expect((await bookings()) - before).toBe(50);
  });
});
