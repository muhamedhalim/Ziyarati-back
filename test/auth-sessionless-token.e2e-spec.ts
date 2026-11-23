/**
 * SIA-01 — a correctly signed access token WITHOUT a `sid` claim is refused (real Postgres + Redis,
 * real AppModule, production rule: the test-harness switch is OFF in this file).
 *
 * Attack this closes: someone who holds JWT_ACCESS_SECRET mints `{ sub, type: 'access' }` with no
 * `sid`. Before the fix the session (logout) check was skipped for such tokens, so the forged
 * token authenticated as any user whose id was known.
 */
// Must run before AppModule is imported: ConfigModule snapshots the environment on first import.
process.env.AUTH_ALLOW_SESSIONLESS_ACCESS_TOKENS = 'false';

import request from 'supertest';

import {
  createE2eApp,
  cleanupTenant,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  API,
  cookieHeader,
  createLoginableUser,
  loginAndGetJar,
  logoutRequest,
  type LoginableUser,
} from './utils/auth-concurrency-fixtures';

describe('SIA-01: access tokens must carry a live session id', () => {
  let e2e: E2eApp;
  let user: LoginableUser;

  beforeAll(async () => {
    e2e = await createE2eApp();
    user = await createLoginableUser(e2e, 'sessionless');
  }, 120_000);

  afterAll(async () => {
    await cleanupTenant(e2e, user.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 120_000);

  const me = (accessToken: string) =>
    request(e2e.app.getHttpServer())
      .get(`${API}/auth/me`)
      .set({ Cookie: cookieHeader({ access_token: accessToken }) });

  const sign = (claims: Record<string, unknown>) =>
    e2e.jwt.signAsync(claims, {
      secret: e2e.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
      expiresIn: '15m',
    });

  it('a real login session authenticates', async () => {
    const jar = await loginAndGetJar(e2e, user.email, user.password);
    const res = await me(jar.access_token as string);
    expect(res.status).toBe(200);
  });

  it('a correctly signed token without sid gets 401 (forged with the signing secret)', async () => {
    const forged = await sign({
      sub: user.userId,
      tenantId: user.tenantId,
      type: 'access',
    });
    const res = await me(forged);
    expect(res.status).toBe(401);
  });

  it('a correctly signed token with an invented sid gets 401', async () => {
    const forged = await sign({
      sub: user.userId,
      tenantId: user.tenantId,
      type: 'access',
      sid: '77777777-7777-4777-8777-777777777777',
    });
    const res = await me(forged);
    expect(res.status).toBe(401);
  });

  it('the session token stops working after logout', async () => {
    const jar = await loginAndGetJar(e2e, user.email, user.password);
    expect((await me(jar.access_token as string)).status).toBe(200);
    const out = await logoutRequest(e2e, jar)();
    expect(out.status).toBeLessThan(300);
    expect((await me(jar.access_token as string)).status).toBe(401);
  });
});
