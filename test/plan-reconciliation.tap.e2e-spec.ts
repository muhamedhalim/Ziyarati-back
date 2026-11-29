/**
 * Reconciliation access, end to end: real HTTP guards, real Postgres + Redis.
 *
 * A clinic whose trial ended with more branches and staff than the plan it chose
 * is locked and cannot pay. It may read and remove ONLY what is over, and the
 * access closes again as each resource fits.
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
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { BillingCycle } from '../src/entities/enums';

const API = '/api/v1';

describe('Plan reconciliation access — real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();
  let small: SubscriptionPlan; // 1 branch, 2 seats

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const call = (
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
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
  const one = async (sql: string, params: unknown[]): Promise<string> =>
    (await db().query(sql, params))[0].id;

  beforeAll(async () => {
    e2e = await createE2eApp((b) =>
      b.overrideProvider(TapApiClient).useValue(tap.asClient()),
    );
    await setPaidMode(e2e);
    const plans = db().getRepository(SubscriptionPlan);
    small = await plans.save(
      plans.create({
        name: `RC Small ${randomUUID().slice(0, 6)}`,
        price: '100.00',
        billing_cycle: BillingCycle.MONTHLY,
        is_active: true,
        is_custom: false,
        max_branches: 1,
        max_users: 2,
      }),
    );
  }, 90_000);

  afterAll(async () => {
    await db()
      .getRepository(SubscriptionPlan)
      .update({ id: small.id }, { is_active: false });
    await settle();
    await resetBillingMode(e2e);
    await e2e.app.close();
  }, 30_000);

  const branch = (tenantId: string, name: string) =>
    one(
      `INSERT INTO branches (name, "tenantId") VALUES ($1, $2) RETURNING id`,
      [name, tenantId],
    );

  async function staffMember(
    clinic: OwnerFixture,
    branchId: string,
    userId?: string,
  ): Promise<{ profileId: string; userId: string }> {
    const suffix = randomUUID().slice(0, 8);
    const account =
      userId ??
      (await one(
        `INSERT INTO users (email, full_name, is_active, "tenantId")
         VALUES ($1, 'Staff', true, $2) RETURNING id`,
        [`rc-${suffix}@example.test`, clinic.tenantId],
      ));
    const profileId = await one(
      `INSERT INTO staff_profiles (user_id, "tenantId", public_slug)
       VALUES ($1, $2, $3) RETURNING id`,
      [account, clinic.tenantId, `rc-${suffix}`],
    );
    await db().query(
      `INSERT INTO branch_users ("tenantId", "branchId", "userId", is_primary)
       VALUES ($1, $2, $3, true)`,
      [clinic.tenantId, branchId, account],
    );
    return { profileId, userId: account };
  }

  async function appointment(
    tenantId: string,
    branchId: string,
    offset: string,
  ): Promise<string> {
    const customerId = await one(
      `INSERT INTO customers (phone, "tenantId") VALUES ($1, $2) RETURNING id`,
      [`+9665${Math.floor(1e7 + Math.random() * 9e7)}`, tenantId],
    );
    return one(
      `INSERT INTO appointments ("tenantId", "branchId", "customerId", start_at, end_at, status)
       VALUES ($1, $2, $3, now() + $4::interval, now() + $4::interval + interval '30 minutes', 'CONFIRMED')
       RETURNING id`,
      [tenantId, branchId, customerId, offset],
    );
  }

  /** Trial over; 2 branches and 3 accounts, one more of each than `small`. */
  async function lockedClinic(label: string) {
    const clinic = await createOwnerFixture(e2e, `rc-${label}`);
    const main = await branch(clinic.tenantId, 'Main');
    const second = await branch(clinic.tenantId, 'Second');
    const nurse = await staffMember(clinic, second);
    const reception = await staffMember(clinic, main);
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '15 days', trial_ends_at = now() - interval '1 day' WHERE id = $1`,
      [clinic.tenantId],
    );
    e2e.app.get(AccessControlService).invalidate(clinic.tenantId);
    return { clinic, main, second, nurse, reception };
  }

  const subscribe = (clinic: OwnerFixture) =>
    call('post', clinic.token, '/subscriptions', { planId: small.id });
  const reconciliation = async (clinic: OwnerFixture) =>
    data(await call('get', clinic.token, '/subscriptions/access-state'))
      .reconciliation;

  it('stays fully locked until the clinic has chosen a plan', async () => {
    const { clinic, second } = await lockedClinic('noplan');

    expect(await reconciliation(clinic)).toBeNull();
    for (const url of ['/branches', '/staff']) {
      expect((await call('get', clinic.token, url)).status).toBe(403);
    }
    expect(
      (await call('delete', clinic.token, `/branches/${second}`)).status,
    ).toBe(403);
  });

  it('opens only what is over, only to read and remove, until it fits', async () => {
    const mine = await lockedClinic('flow');
    const other = await lockedClinic('foreign');
    const { clinic, main, second, nurse, reception } = mine;
    const past = await appointment(clinic.tenantId, second, '-2 days');
    const upcoming = await appointment(clinic.tenantId, second, '2 days');
    const created = await subscribe(clinic);
    expect(created.status).toBe(201);
    const { openInvoice } = data(created);

    expect(await reconciliation(clinic)).toEqual({
      pendingPlanId: small.id,
      exceeded: ['branches', 'employees'],
      allowedPaths: ['/app/branches', '/app/staff'],
    });

    // What is over can be read; nothing else, and nothing can be written.
    expect((await call('get', clinic.token, '/branches')).status).toBe(200);
    expect((await call('get', clinic.token, '/staff')).status).toBe(200);
    expect((await call('get', clinic.token, '/crm/customers')).status).toBe(
      403,
    );
    expect(
      (await call('post', clinic.token, '/branches', { name: 'New' })).status,
    ).toBe(403);
    expect(
      (
        await call('patch', clinic.token, `/branches/${second}`, {
          name: 'Renamed',
        })
      ).status,
    ).toBe(403);
    expect(
      (await call('delete', clinic.token, `/branches/${other.second}`)).status,
    ).toBe(404);

    // Releasing the second branch: its staff, then its upcoming appointments.
    expect(
      (await call('delete', clinic.token, `/branches/${second}`)).status,
    ).toBe(409);
    expect(
      (
        await call(
          'put',
          clinic.token,
          `/staff/${reception.profileId}/branches`,
          {
            branchIds: [main, second],
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call('put', clinic.token, `/staff/${nurse.profileId}/branches`, {
          branchIds: [],
        })
      ).status,
    ).toBe(200);
    expect(
      (await call('delete', clinic.token, `/branches/${second}`)).status,
    ).toBe(409);

    expect((await call('get', clinic.token, '/appointments')).status).toBe(403);
    const listed = await call(
      'get',
      clinic.token,
      `/appointments?branchId=${second}`,
    );
    expect(listed.status).toBe(200);
    const rows = data(listed);
    expect((rows.data ?? rows).map((a: { id: string }) => a.id)).toEqual([
      upcoming,
    ]);
    const cancel = (id: string, extra?: object) =>
      call('post', clinic.token, `/appointments/${id}/cancel`, {
        reason: 'Closing the branch',
        ...extra,
      });
    expect((await cancel(past)).status).toBe(403);
    expect((await cancel(upcoming, { refundAmount: 5 })).status).toBe(403);
    expect((await cancel(upcoming)).status).toBe(200);
    expect(
      (await call('delete', clinic.token, `/branches/${second}`)).status,
    ).toBeLessThan(300);

    // Branches fit now, so they close; staff are still over.
    expect(await reconciliation(clinic)).toMatchObject({
      exceeded: ['employees'],
    });
    expect((await call('get', clinic.token, '/branches')).status).toBe(403);
    expect((await cancel(past)).status).toBe(403);

    // Nobody removes themselves.
    const self = await staffMember(clinic, main, clinic.userId);
    expect(
      (await call('delete', clinic.token, `/staff/${self.profileId}`)).status,
    ).toBe(403);
    expect(
      (await call('delete', clinic.token, `/staff/${nurse.profileId}`)).status,
    ).toBeLessThan(300);

    expect(await reconciliation(clinic)).toBeNull();
    expect((await call('get', clinic.token, '/staff')).status).toBe(403);
    expect(
      (
        await call(
          'post',
          clinic.token,
          `/billing/invoices/${openInvoice.id}/checkout`,
        )
      ).status,
    ).toBe(200);
  });
});
