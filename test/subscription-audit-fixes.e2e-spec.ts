/**
 * Billing audit 2026-11-13 follow-ups: custom plans are not self-served, and the
 * RBAC / targets routes close with the rest of the product when access is gone.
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
} from './utils/whatsapp-e2e-app';
import { setPaidMode, resetBillingMode } from './utils/subscription-e2e-fixtures';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { BillingCycle } from '../src/entities/enums';

const API = '/api/v1';

describe('Billing audit follow-ups — real Postgres', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let custom: SubscriptionPlan;
  let regular: SubscriptionPlan;
  const call = (t: string, m: 'get' | 'post' | 'patch', url: string, body: object = {}) =>
    (request(e2e.app.getHttpServer()) as any)[m](`${API}${url}`).set(...authHeader(t)).send(body);

  beforeAll(async () => {
    e2e = await createE2eApp((b) => b.overrideProvider(TapApiClient).useValue(tap.asClient()));
    await setPaidMode(e2e);
    const plans = e2e.dataSource.getRepository(SubscriptionPlan);
    const make = (name: string, price: string, is_custom: boolean) =>
      plans.save(
        plans.create({
          name: `${name} ${randomUUID().slice(0, 6)}`,
          price,
          billing_cycle: BillingCycle.MONTHLY,
          is_active: true,
          is_custom,
        }),
      );
    custom = await make('Audit Custom', '1.00', true);
    regular = await make('Audit Regular', '99.00', false);
  }, 90_000);

  afterAll(async () => {
    for (const p of [custom, regular])
      await e2e.dataSource.getRepository(SubscriptionPlan).update({ id: p.id }, { is_active: false });
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  it('a custom plan is neither listed nor subscribable by a clinic', async () => {
    const c = await createOwnerFixture(e2e, 'custom');
    const list = await call(c.token, 'get', '/subscriptions/plans');
    const ids = ((list.body?.data ?? list.body) as any[]).map((p) => p.id);
    expect(ids).toContain(regular.id);
    expect(ids).not.toContain(custom.id);
    const sub = await call(c.token, 'post', '/subscriptions', { planId: custom.id });
    expect(sub.status).toBe(422);
  });

  it('roles and tenant targets are locked once the trial is over', async () => {
    const c = await createOwnerFixture(e2e, 'lock');
    await e2e.dataSource.query(
      `UPDATE tenants SET trial_started_at = now() - interval '15 days',
                          trial_ends_at = now() - interval '1 day' WHERE id = $1`,
      [c.tenantId],
    );
    expect((await call(c.token, 'get', '/roles')).status).toBe(403);
    expect((await call(c.token, 'patch', '/tenants/me/targets')).status).toBe(403);
    // the way back stays open
    expect((await call(c.token, 'get', '/subscriptions/plans')).status).toBe(200);
  });
});
