/**
 * Regression (billing audit 2026-11-13): subscribe -> cancel -> reactivate must NOT
 * activate a paid plan that was never paid for.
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
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { BillingCycle } from '../src/entities/enums';

const API = '/api/v1';

describe('Reactivating a never-paid subscription — real Postgres', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let plan: SubscriptionPlan;
  const post = (t: string, url: string, body: object = {}) =>
    request(e2e.app.getHttpServer())
      .post(`${API}${url}`)
      .set(...authHeader(t))
      .send(body);

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
    const plans = e2e.dataSource.getRepository(SubscriptionPlan);
    plan = await plans.save(
      plans.create({
        name: `Reactivate ${randomUUID().slice(0, 6)}`,
        price: '99.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
      }),
    );
  }, 90_000);

  afterAll(async () => {
    await e2e.dataSource
      .getRepository(SubscriptionPlan)
      .update({ id: plan.id }, { is_active: false });
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  it('subscribe -> cancel -> reactivate stays unpaid (PENDING_PAYMENT + invoice), no access', async () => {
    const c = await createOwnerFixture(e2e, 'react');
    const created = await post(c.token, '/subscriptions', { planId: plan.id });
    expect(created.body.subscription.status).toBe('PENDING_PAYMENT');
    expect((await post(c.token, '/subscriptions/cancel')).status).toBe(200);

    for (let i = 0; i < 2; i++) {
      const r = await post(c.token, '/subscriptions/reactivate');
      expect(r.status).toBe(200);
      expect(r.body.subscription.status).toBe('PENDING_PAYMENT');
      expect(r.body.openInvoice).toMatchObject({ kind: 'REACTIVATION' });
      await post(c.token, '/subscriptions/cancel');
    }
    const access = e2e.moduleRef.get(AccessControlService, { strict: false });
    access.invalidate(c.tenantId);
    expect((await access.resolve(c.tenantId)).allowed).toBe(false);
  }, 60_000);
});
