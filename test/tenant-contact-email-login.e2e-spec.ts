/**
 * HTTP e2e: changing the clinic contact email in /app/settings
 * (PATCH /tenants/me) must change the owner's LOGIN too, not only the clinic
 * record. Real AppModule + the migrations-built `ziyarati_e2e` database, so the
 * guard chain, the global ValidationPipe, `uq_user_email_global` and the real
 * login flow all run as in production.
 */
import request from 'supertest';
import * as bcrypt from 'bcrypt';

import {
  authHeader,
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

import { User } from '../src/entities/Auth&RBAC/User';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';

const API = '/api/v1';
const PASSWORD = 'E2e-Str0ng!Pass';

describe('Clinic contact email change re-keys the owner login (HTTP e2e)', () => {
  let e2e: E2eApp;
  let server: ReturnType<E2eApp['app']['getHttpServer']>;
  let clinic: OwnerFixture;
  let other: OwnerFixture;
  const fixtures: OwnerFixture[] = [];

  /** Registration keeps contact email == login email; mirror that here. */
  async function alignContactWithLogin(f: OwnerFixture): Promise<void> {
    await e2e.dataSource
      .getRepository(Tenant)
      .update({ id: f.tenantId }, { contact_email: f.email });
    await e2e.dataSource
      .getRepository(User)
      .update({ id: f.userId }, { password_hash: await bcrypt.hash(PASSWORD, 4) });
  }

  const login = (email: string) =>
    request(server).post(`${API}/auth/login`).send({ email, password: PASSWORD });

  beforeAll(async () => {
    e2e = await createE2eApp();
    server = e2e.app.getHttpServer();
    clinic = await createOwnerFixture(e2e, 'ce-main');
    other = await createOwnerFixture(e2e, 'ce-other');
    fixtures.push(clinic, other);
    await alignContactWithLogin(clinic);
    await alignContactWithLogin(other);
  });

  afterAll(async () => {
    for (const f of fixtures) await cleanupTenant(e2e, f.tenantId);
    await e2e.app.close();
  });

  it('refuses an email already used by another account (409) and changes nothing', async () => {
    const auth = authHeader(clinic.token);
    await request(server)
      .patch(`${API}/tenants/me`)
      .set(...auth)
      .send({ contactEmail: other.email })
      .expect(409);
    await request(server)
      .patch(`${API}/tenants/me`)
      .set(...auth)
      .send({ contactEmail: other.email.toUpperCase() })
      .expect(409);

    const user = await e2e.dataSource
      .getRepository(User)
      .findOneByOrFail({ id: clinic.userId });
    expect(user.email).toBe(clinic.email);
    await login(clinic.email).expect(200);
  });

  it('rejects a malformed email with 400', async () => {
    await request(server)
      .patch(`${API}/tenants/me`)
      .set(...authHeader(clinic.token))
      .send({ contactEmail: 'not-an-email' })
      .expect(400);
  });

  it('updates clinic + login + sessions; old address stops working, new one signs in', async () => {
    const oldEmail = clinic.email;
    const newEmail = `Changed-${Date.now()}@Example.test`;
    const canonical = newEmail.toLowerCase();

    const session = await login(oldEmail).expect(200);
    const cookies = session.get('Set-Cookie') ?? [];

    const res = await request(server)
      .patch(`${API}/tenants/me`)
      .set(...authHeader(clinic.token))
      .send({ contactEmail: newEmail })
      .expect(200);
    expect(res.body.contact_email).toBe(canonical);

    // Both stores agree, same user id (nothing recreated).
    const tenant = await e2e.dataSource
      .getRepository(Tenant)
      .findOneByOrFail({ id: clinic.tenantId });
    const user = await e2e.dataSource
      .getRepository(User)
      .findOneByOrFail({ id: clinic.userId });
    expect(tenant.contact_email).toBe(canonical);
    expect(user.email).toBe(canonical);

    // The pre-change session is dead.
    await request(server).get(`${API}/auth/me`).set('Cookie', cookies).expect(401);

    // Old address refused; new one (any casing) works and is the same account.
    await login(oldEmail).expect(401);
    const relogin = await login(newEmail).expect(200);
    expect(relogin.body.user).toMatchObject({ id: clinic.userId, email: canonical });
    clinic.email = canonical;
  });

  it('writes an activity-log row for the change', async () => {
    const rows: Array<{ action: string }> = await e2e.dataSource.query(
      `SELECT action FROM audit_logs WHERE "tenantId" = $1 AND action = 'tenant.contact_email_changed'`,
      [clinic.tenantId],
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  it('a plain profile edit (same email) does not touch the login or sessions', async () => {
    const session = await login(clinic.email).expect(200);
    const cookies = session.get('Set-Cookie') ?? [];
    await request(server)
      .patch(`${API}/tenants/me`)
      .set(...authHeader(clinic.token))
      .send({ name: 'Renamed Clinic', contactEmail: clinic.email.toUpperCase() })
      .expect(200);
    await request(server).get(`${API}/auth/me`).set('Cookie', cookies).expect(200);
  });
});
