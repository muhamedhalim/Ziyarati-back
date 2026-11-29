/**
 * The plan limit on WhatsApp numbers: real HTTP, real Postgres + Redis; only
 * Meta's and Tap's networks are stubbed.
 */
// MUST be first: these set the Meta and Tap env before AppModule reads it.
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
import {
  createSubscribedOwnerFixture,
  setPaidMode,
  resetBillingMode,
} from './utils/subscription-e2e-fixtures';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { SubscriptionPlan } from '../src/entities/SaaS-Core/SubscriptionPlan';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { BillingCycle } from '../src/entities/enums';

const API = '/api/v1';

describe('Plan limit on WhatsApp numbers — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();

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
  const live = async (tenantId: string): Promise<number> =>
    (
      await db().query(
        `SELECT count(*)::int AS n FROM whatsapp_accounts WHERE "tenantId" = $1 AND deleted_at IS NULL`,
        [tenantId],
      )
    )[0].n;
  const capped = (label: string) =>
    createSubscribedOwnerFixture(e2e, label, { max_whatsapp_numbers: 1 }, [
      'whatsapp',
    ]);

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
  }, 90_000);

  afterAll(async () => {
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  it('refuses a number over the limit and frees the slot on removal', async () => {
    const clinic = await capped('wa-cap');
    const add = () => call('post', clinic.token, '/whatsapp/accounts', {});

    const first = await add();
    expect(first.status).toBe(201);
    expect((await add()).status).toBe(422);

    const removed = await call(
      'delete',
      clinic.token,
      `/whatsapp/accounts/${data(first).id}`,
    );
    expect(removed.status).toBeLessThan(300);
    expect((await add()).status).toBe(201);
  });

  it('does not let concurrent creates pass the limit together', async () => {
    const clinic = await capped('wa-race');

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        call('post', clinic.token, '/whatsapp/accounts', {}),
      ),
    );

    expect(results.map((r) => r.status).sort()).toEqual([201, 422, 422, 422]);
    expect(await live(clinic.tenantId)).toBe(1);
  });

  it('caps Embedded Signup but lets a held number reconnect', async () => {
    const clinic = await capped('wa-signup');
    const waba = `waba-${clinic.tenantId}`;
    const connect = (body: object) =>
      call('post', clinic.token, '/whatsapp/onboarding/complete', {
        code: 'auth-code',
        ...body,
      });
    expect((await connect({ wabaId: waba })).status).toBe(200);

    // Naming a number the clinic does not hold: refused before Meta is asked.
    e2e.metaGraph.exchangeCode.mockClear();
    const named = await connect({
      wabaId: `${waba}-b`,
      phoneNumberId: `phone-${waba}-b`,
    });
    expect(named.status).toBe(422);
    expect(e2e.metaGraph.exchangeCode).not.toHaveBeenCalled();

    // Not naming it: refused once Meta says which it is, before routing events.
    e2e.metaGraph.subscribeAppToWaba.mockClear();
    expect((await connect({ wabaId: `${waba}-c` })).status).toBe(422);
    expect(e2e.metaGraph.subscribeAppToWaba).not.toHaveBeenCalled();

    expect((await connect({ wabaId: waba })).status).toBe(200);
    expect(await live(clinic.tenantId)).toBe(1);
  });

  it('lets a locked clinic remove a number to fit the plan it chose', async () => {
    const plans = db().getRepository(SubscriptionPlan);
    const plan = await plans.save(
      plans.create({
        name: `WA One ${randomUUID().slice(0, 6)}`,
        price: '100.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_whatsapp_numbers: 1,
      }),
    );
    const clinic = await createOwnerFixture(e2e, 'wa-locked');
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const [row] = await db().query(
        `INSERT INTO whatsapp_accounts ("tenantId") VALUES ($1) RETURNING id`,
        [clinic.tenantId],
      );
      ids.push(row.id);
    }
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '15 days', trial_ends_at = now() - interval '1 day' WHERE id = $1`,
      [clinic.tenantId],
    );
    e2e.app.get(AccessControlService).invalidate(clinic.tenantId);
    const subscribed = await call('post', clinic.token, '/subscriptions', {
      planId: plan.id,
    });
    expect(subscribed.status).toBe(201);
    const state = async () =>
      data(await call('get', clinic.token, '/subscriptions/access-state'))
        .reconciliation;

    expect(await state()).toMatchObject({
      exceeded: ['whatsappNumbers'],
      allowedPaths: ['/app/settings?tab=integrations'],
    });
    expect((await call('get', clinic.token, '/whatsapp/accounts')).status).toBe(
      200,
    );
    expect(
      (await call('post', clinic.token, '/whatsapp/accounts', {})).status,
    ).toBe(403);
    expect(
      (await call('delete', clinic.token, `/whatsapp/accounts/${ids[0]}`))
        .status,
    ).toBeLessThan(300);

    expect(await state()).toBeNull();
    expect((await call('get', clinic.token, '/whatsapp/accounts')).status).toBe(
      403,
    );
    await plans.update({ id: plan.id }, { is_active: false });
  });
});
