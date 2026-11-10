/**
 * T-202 / F-16 — temporary credentials, end to end (real Postgres + Redis, real AppModule).
 *
 * An account flagged `must_change_password` can sign in and read /auth/me, but every other
 * authenticated route answers 403 `passwordChangeRequired` until the password is replaced. The
 * replacement must differ from the current password, and once it is set the gate is gone.
 */
import './utils/auth-refresh-env.setup';

// The shared e2e environment switches the gate off for fixtures that never change a password.
process.env.ENFORCE_PASSWORD_CHANGE = 'true';

import request from 'supertest';

import {
  createE2eApp,
  cleanupTenant,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  API,
  authHeaders,
  createLoginableUser,
  loginAndGetJar,
  type LoginableUser,
} from './utils/auth-concurrency-fixtures';

describe('Temporary credentials (T-202)', () => {
  let e2e: E2eApp;
  let user: LoginableUser;
  const NEW_PASSWORD = 'Brand-New!Pass456';

  beforeAll(async () => {
    e2e = await createE2eApp();
    user = await createLoginableUser(e2e, 'temppw');
    await e2e.dataSource.query(
      `UPDATE users SET must_change_password = true WHERE id = $1`,
      [user.userId],
    );
  }, 120_000);

  afterAll(async () => {
    await cleanupTenant(e2e, user.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 120_000);

  const http = () => request(e2e.app.getHttpServer());

  it('signs in, but every route except me/change-password is refused until the password changes', async () => {
    const jar = await loginAndGetJar(e2e, user.email, user.password);

    const me = await http().get(`${API}/auth/me`).set(authHeaders(jar));
    expect(me.status).toBe(200);
    expect(me.body.mustChangePassword ?? me.body.user?.mustChangePassword).toBe(
      true,
    );

    const blocked = await http()
      .get(`${API}/auth/mfa/status`)
      .set(authHeaders(jar));
    expect(blocked.status).toBe(403);
    expect(JSON.stringify(blocked.body)).toContain('passwordChangeRequired');
  });

  it('refuses a "new" password equal to the temporary one, and the gate stays', async () => {
    const jar = await loginAndGetJar(e2e, user.email, user.password);
    const same = await http()
      .post(`${API}/auth/change-password`)
      .set(authHeaders(jar))
      .send({ currentPassword: user.password, newPassword: user.password });
    expect(same.status).toBe(400);
    const still = await http()
      .get(`${API}/auth/mfa/status`)
      .set(authHeaders(jar));
    expect(still.status).toBe(403);
  });

  it('lifts the gate once the password is changed; the old password stops working', async () => {
    const jar = await loginAndGetJar(e2e, user.email, user.password);
    const changed = await http()
      .post(`${API}/auth/change-password`)
      .set(authHeaders(jar))
      .send({ currentPassword: user.password, newPassword: NEW_PASSWORD });
    expect([200, 204]).toContain(changed.status);

    const oldLogin = await http()
      .post(`${API}/auth/login`)
      .send({ email: user.email, password: user.password });
    expect(oldLogin.status).toBe(401);

    const fresh = await loginAndGetJar(e2e, user.email, NEW_PASSWORD);
    const ok = await http()
      .get(`${API}/auth/mfa/status`)
      .set(authHeaders(fresh));
    expect(ok.status).toBe(200);
    const flag = await e2e.dataSource.query(
      `SELECT must_change_password FROM users WHERE id = $1`,
      [user.userId],
    );
    expect(flag[0].must_change_password).toBe(false);
  });
});
