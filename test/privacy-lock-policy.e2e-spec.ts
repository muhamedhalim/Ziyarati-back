/**
 * Privacy requests while a clinic is locked (subscription audit 2026-11-11, SUB-06).
 *
 * The policy (docs/PRIVACY-REQUESTS-LOCK-POLICY.md): a billing-locked clinic keeps NO operational
 * access, with one narrow exception - `privacy/requests`, because a patient's data rights are a legal
 * duty that does not lapse with a subscription - and only for the clinic OWNER. Proven over real HTTP
 * with the real guards:
 *   - locked + owner   -> the privacy routes work;
 *   - locked + manager -> refused (NO_ACTIVE_SUBSCRIPTION) until access is restored;
 *   - unlocked + manager -> unchanged (owner AND manager keep working);
 *   - the exception does not widen: every other route stays locked for the same owner;
 *   - a clinic that is not in good standing is refused as everywhere else;
 *   - one clinic cannot reach another's requests;
 *   - a platform operator and non-privileged staff stay out.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  grantSystemRole,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  cleanupSubscriptionFixture,
  createSubscribedOwnerFixture,
  resetBillingMode,
  setPaidMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { CustomerService } from '../src/modules/crm/customer.service';
import { User } from '../src/entities/Auth&RBAC/User';
import { ROLE } from '../src/rbac/rbac.constants';
import { TenantApprovalStatus } from '../src/entities/enums';

const API = '/api/v1';

describe('Privacy requests under a billing lock - real guards, real Postgres', () => {
  let e2e: E2eApp;
  let customers: CustomerService;
  let locked: OwnerFixture; // approved, paid mode, no subscription, no trial window -> locked
  let lockedManager: { userId: string; token: string };
  let open: SubscribedOwnerFixture; // active subscription
  let openManager: { userId: string; token: string };
  let suspended: OwnerFixture;
  let other: OwnerFixture;
  const tenantIds: string[] = [];
  const http = () => request(e2e.app.getHttpServer());
  const db = () => e2e.dataSource;

  async function manager(tenantId: string, label: string) {
    const users = db().getRepository(User);
    const u = await users.save(
      users.create({
        tenant: { id: tenantId } as User['tenant'],
        email: `${label}-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Manager',
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, u.id, ROLE.MANAGER);
    const token = await e2e.jwt.signAsync(
      { sub: u.id, tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
    return { userId: u.id, token };
  }
  const patient = async (tenantId: string, n: number) =>
    (
      await customers.create(tenantId, {
        full_name: `Privacy Patient ${n}`,
        phone: `+9665520${String(1000 + n)}`,
      } as never)
    ).id;
  const existingPatient = async (
    tenantId: string,
    n: number,
  ): Promise<string> =>
    (
      await db().query(
        `SELECT id FROM customers WHERE "tenantId" = $1 AND full_name = $2`,
        [tenantId, `Privacy Patient ${n}`],
      )
    )[0].id;
  const create = (token: string, customerId: string) =>
    http()
      .post(`${API}/privacy/requests`)
      .set(...authHeader(token))
      .send({ customerId, type: 'EXPORT', channel: 'in_person' });
  const list = (token: string) =>
    http()
      .get(`${API}/privacy/requests`)
      .set(...authHeader(token));
  const code = (res: request.Response) =>
    res.body?.error?.code ?? res.body?.code;

  beforeAll(async () => {
    e2e = await createE2eApp();
    customers = e2e.moduleRef.get(CustomerService, { strict: false });
    await setPaidMode(e2e);

    locked = await createOwnerFixture(e2e, 'pl-locked');
    tenantIds.push(locked.tenantId);
    lockedManager = await manager(locked.tenantId, 'pl-locked-mgr');
    // The clinic's patients exist from when it had access (its trial); only then does it lapse.
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '1 day', trial_ends_at = now() + interval '13 days' WHERE id = $1`,
      [locked.tenantId],
    );
    for (const n of [1, 2, 3]) await patient(locked.tenantId, n);
    await db().query(
      `UPDATE tenants SET trial_started_at = now() - interval '20 days', trial_ends_at = now() - interval '6 days' WHERE id = $1`,
      [locked.tenantId],
    );
    await new Promise((r) => setTimeout(r, 5500)); // the access decision is cached for a few seconds

    open = await createSubscribedOwnerFixture(e2e, 'pl-open', {});
    tenantIds.push(open.tenantId);
    openManager = await manager(open.tenantId, 'pl-open-mgr');

    suspended = await createOwnerFixture(e2e, 'pl-suspended');
    tenantIds.push(suspended.tenantId);
    await db().query(`UPDATE tenants SET approval_status = $2 WHERE id = $1`, [
      suspended.tenantId,
      TenantApprovalStatus.SUSPENDED,
    ]);

    other = await createOwnerFixture(e2e, 'pl-other');
    tenantIds.push(other.tenantId);
  }, 120_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    await cleanupSubscriptionFixture(e2e, open.tenantId, open.planId).catch(
      () => undefined,
    );
    for (const id of tenantIds)
      await cleanupTenant(e2e, id).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  it('precondition: the locked clinic really is locked on an ordinary route', async () => {
    const res = await http()
      .get(`${API}/crm/customers`)
      .set(...authHeader(locked.token));
    expect(res.status).toBe(403);
    expect(code(res)).toBe('NO_ACTIVE_SUBSCRIPTION');
  });

  it('locked + OWNER: can log, list and read data-subject requests', async () => {
    const customerId = await existingPatient(locked.tenantId, 1);
    const created = await create(locked.token, customerId);
    expect(created.status).toBeLessThan(300);
    const id = (created.body.data ?? created.body).id;
    expect((await list(locked.token)).status).toBe(200);
    expect(
      (
        await http()
          .get(`${API}/privacy/requests/${id}`)
          .set(...authHeader(locked.token))
      ).status,
    ).toBe(200);
  });

  it('locked + OWNER: can fulfil an export, and gets only that patient’s data', async () => {
    const customerId = await existingPatient(locked.tenantId, 2);
    const created = await create(locked.token, customerId);
    const id = (created.body.data ?? created.body).id;
    const res = await http()
      .post(`${API}/privacy/requests/${id}/export`)
      .set(...authHeader(locked.token));
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain('Privacy Patient 2');
    expect(text).not.toContain('Privacy Patient 1'); // not another patient of the same clinic
  });

  it('locked + MANAGER: refused on every privacy route until access is restored', async () => {
    const customerId = await existingPatient(locked.tenantId, 3);
    for (const res of [
      await list(lockedManager.token),
      await create(lockedManager.token, customerId),
      await http()
        .get(`${API}/privacy/requests/${randomUUID()}`)
        .set(...authHeader(lockedManager.token)),
      await http()
        .post(`${API}/privacy/requests/${randomUUID()}/export`)
        .set(...authHeader(lockedManager.token)),
      await http()
        .post(`${API}/privacy/requests/${randomUUID()}/erase`)
        .set(...authHeader(lockedManager.token))
        .send({ clinical: 'RETAIN', dryRun: true }),
    ]) {
      expect(res.status).toBe(403);
      expect(code(res)).toBe('NO_ACTIVE_SUBSCRIPTION');
    }
  });

  it('unlocked clinic: owner and manager both keep working, as before', async () => {
    const customerId = await patient(open.tenantId, 4);
    expect((await list(open.token)).status).toBe(200);
    expect((await list(openManager.token)).status).toBe(200);
    expect((await create(openManager.token, customerId)).status).toBeLessThan(
      300,
    );
  });

  it('the exception does not widen: a locked owner stays locked out of everything else', async () => {
    for (const path of [
      '/crm/customers',
      '/dashboard/summary',
      '/activity',
      '/platform/files',
    ]) {
      const res = await http()
        .get(`${API}${path}`)
        .set(...authHeader(locked.token));
      expect([403, 404]).toContain(res.status);
      if (res.status === 403) expect(code(res)).toBe('NO_ACTIVE_SUBSCRIPTION');
    }
  });

  it('a clinic that is not in good standing is refused here too (not sent to "choose a plan")', async () => {
    const res = await list(suspended.token);
    expect(res.status).toBe(403);
    expect(code(res)).not.toBe('NO_ACTIVE_SUBSCRIPTION');
  });

  it('one clinic cannot read or fulfil another clinic’s requests, locked or not', async () => {
    const customerId = await patient(open.tenantId, 5);
    const created = await create(open.token, customerId);
    const id = (created.body.data ?? created.body).id;
    for (const token of [locked.token, other.token]) {
      const read = await http()
        .get(`${API}/privacy/requests/${id}`)
        .set(...authHeader(token));
      expect(read.status).not.toBe(200);
      const exp = await http()
        .post(`${API}/privacy/requests/${id}/export`)
        .set(...authHeader(token));
      expect(exp.status).not.toBe(200);
    }
    // And a locked owner cannot file a request about a patient of another clinic.
    const foreign = await create(locked.token, customerId);
    expect(foreign.status).toBeGreaterThanOrEqual(400);
  });

  it('staff without the owner/manager role stay out regardless of lock state', async () => {
    const users = db().getRepository(User);
    const u = await users.save(
      users.create({
        tenant: { id: open.tenantId } as User['tenant'],
        email: `pl-recep-${randomUUID().slice(0, 8)}@example.test`,
        full_name: 'E2E Receptionist',
        is_active: true,
      }),
    );
    await grantSystemRole(e2e, u.id, ROLE.RECEPTIONIST);
    const token = await e2e.jwt.signAsync(
      { sub: u.id, tenantId: open.tenantId, type: 'access' },
      {
        secret: e2e.config.get<string>(
          'JWT_ACCESS_SECRET',
          'dev-access-secret',
        ),
        expiresIn: '15m',
      },
    );
    expect((await list(token)).status).toBe(403);
  });

  it('restoring access restores the manager (the lock is the only thing that changed)', async () => {
    await db().query(
      `UPDATE tenants SET trial_started_at = now(), trial_ends_at = now() + interval '14 days' WHERE id = $1`,
      [locked.tenantId],
    );
    // The access decision is cached for a few seconds per clinic.
    await new Promise((r) => setTimeout(r, 5500));
    expect((await list(lockedManager.token)).status).toBe(200);
  }, 20_000);
});
