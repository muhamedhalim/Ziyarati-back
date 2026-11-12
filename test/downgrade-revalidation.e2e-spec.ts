/**
 * SUB-17 - a scheduled downgrade is re-checked when it is APPLIED, not only when it was asked for.
 *
 * A plan's caps only refuse NEW rows. A clinic that scheduled a downgrade while it fitted the smaller
 * plan can have grown past it by the time the term ends; applying the downgrade then would leave it
 * silently above its limits. Both places that apply one (the scheduled-downgrade sweep and the
 * renewal that bills the next period) keep the current plan until the clinic fits again.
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
import { ScheduledPlanChangeService } from '../src/modules/subscription-billing/scheduled-plan-change.service';
import { RenewalService } from '../src/modules/subscription-billing/renewal.service';
import { Subscription } from '../src/entities/SaaS-Core/Subscription';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { BillingCycle } from '../src/entities/enums';

describe('Downgrade re-validation at apply time (SUB-17) - real Postgres', () => {
  let e2e: E2eApp;
  let scheduled: ScheduledPlanChangeService;
  let renewal: RenewalService;
  const owners: SubscribedOwnerFixture[] = [];
  const extraPlans: string[] = [];
  const db = () => e2e.dataSource;

  /** A clinic on a big plan with a downgrade to a 1-branch plan scheduled, `branches` branches live. */
  async function clinic(label: string, branches: number, autoRenew: boolean) {
    const o = await createSubscribedOwnerFixture(e2e, `dg-${label}`, {});
    owners.push(o);
    const plans = db().getRepository(SubscriptionPlan);
    const small = await plans.save(
      plans.create({
        name: `DG small ${randomUUID().slice(0, 6)}`,
        price: '10.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_branches: 1,
      }),
    );
    extraPlans.push(small.id);
    await db().query(`DELETE FROM branches WHERE "tenantId" = $1`, [
      o.tenantId,
    ]);
    for (let i = 0; i < branches; i++) {
      await db().query(
        `INSERT INTO branches (id, name, "tenantId", is_active) VALUES ($1, $2, $3, true)`,
        [randomUUID(), `DG Branch ${i}`, o.tenantId],
      );
    }
    await db().query(
      `UPDATE subscriptions
          SET pending_plan_id = $2, auto_renew = $3, ends_at = now() - interval '1 day'
        WHERE id = $1`,
      [o.subscriptionId, small.id, autoRenew],
    );
    return { o, small };
  }
  const planOf = async (subscriptionId: string) =>
    (
      await db().query(
        `SELECT "planId", pending_plan_id FROM subscriptions WHERE id = $1`,
        [subscriptionId],
      )
    )[0] as { planId: string; pending_plan_id: string | null };

  beforeAll(async () => {
    e2e = await createE2eApp();
    scheduled = e2e.moduleRef.get(ScheduledPlanChangeService, {
      strict: false,
    });
    renewal = e2e.moduleRef.get(RenewalService, { strict: false });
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
    await db()
      .query(`DELETE FROM subscription_plans WHERE id = ANY($1::uuid[])`, [
        extraPlans,
      ])
      .catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  it('the scheduled-downgrade sweep applies it when the clinic fits', async () => {
    const { o, small } = await clinic('fits', 1, false);
    const r = await scheduled.applyDueDowngrades();
    expect(r.applied).toBeGreaterThanOrEqual(1);
    expect(await planOf(o.subscriptionId)).toEqual({
      planId: small.id,
      pending_plan_id: null,
    });
  });

  it('the sweep keeps the current plan while the clinic is above the smaller plan, and applies it once it fits', async () => {
    const { o, small } = await clinic('grew', 3, false);
    await scheduled.applyDueDowngrades();
    expect(await planOf(o.subscriptionId)).toEqual({
      planId: o.planId,
      pending_plan_id: small.id,
    });

    // The clinic reduces itself to one branch; the next sweep goes through.
    await db().query(
      `UPDATE branches SET deleted_at = now()
        WHERE id IN (SELECT id FROM branches WHERE "tenantId" = $1 AND deleted_at IS NULL ORDER BY created_at OFFSET 1)`,
      [o.tenantId],
    );
    await scheduled.applyDueDowngrades();
    expect(await planOf(o.subscriptionId)).toEqual({
      planId: small.id,
      pending_plan_id: null,
    });
  });

  it('the renewal bills the CURRENT plan while the clinic does not fit the scheduled one, the scheduled one once it does', async () => {
    const { o, small } = await clinic('renew', 3, true);
    const load = () =>
      db()
        .getRepository(Subscription)
        .findOneOrFail({
          where: { id: o.subscriptionId },
          relations: { plan: true, pending_plan: true, tenant: true },
        });
    const next = (s: Subscription) =>
      (
        renewal as unknown as {
          nextPeriodPlan(s: Subscription): Promise<SubscriptionPlan>;
        }
      ).nextPeriodPlan(s);

    expect((await next(await load())).id).toBe(o.planId);
    await db().query(
      `UPDATE branches SET deleted_at = now()
        WHERE id IN (SELECT id FROM branches WHERE "tenantId" = $1 AND deleted_at IS NULL ORDER BY created_at OFFSET 1)`,
      [o.tenantId],
    );
    expect((await next(await load())).id).toBe(small.id);
  });

  it('with nothing scheduled the current plan simply continues', async () => {
    const { o } = await clinic('none', 1, true);
    await db().query(
      `UPDATE subscriptions SET pending_plan_id = NULL WHERE id = $1`,
      [o.subscriptionId],
    );
    const sub = await db()
      .getRepository(Subscription)
      .findOneOrFail({
        where: { id: o.subscriptionId },
        relations: { plan: true, pending_plan: true, tenant: true },
      });
    const planId = (
      await (
        renewal as unknown as {
          nextPeriodPlan(s: Subscription): Promise<SubscriptionPlan>;
        }
      ).nextPeriodPlan(sub)
    ).id;
    expect(planId).toBe(o.planId);
  });
});
