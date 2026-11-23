/**
 * T-203 / F-17 — session-bound CSRF tokens, end to end (real Postgres + Redis, real AppModule).
 *
 * Proves: login issues a token bound to the session; a cookie+header pair that matches but was
 * issued for ANOTHER session (the planted-cookie attack) is refused; refresh keeps working and
 * re-issues a token bound to the same session; a legacy unbound token is refused by default
 * (SIA-17) and tolerated only through the explicit, non-production CSRF_ALLOW_LEGACY_TOKEN=true.
 */
import './utils/auth-refresh-env.setup';

import request from 'supertest';
import { randomBytes } from 'node:crypto';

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
  readCookies,
  type AuthCookies,
  type LoginableUser,
} from './utils/auth-concurrency-fixtures';
import { isBoundCsrfToken } from '../src/modules/auth/csrf-token.util';

describe('Session-bound CSRF (T-203)', () => {
  let e2e: E2eApp;
  let victim: LoginableUser;
  let attacker: LoginableUser;

  beforeAll(async () => {
    e2e = await createE2eApp();
    victim = await createLoginableUser(e2e, 'csrfvictim');
    attacker = await createLoginableUser(e2e, 'csrfattacker');
  }, 120_000);

  afterAll(async () => {
    delete process.env.CSRF_ALLOW_LEGACY_TOKEN;
    await cleanupTenant(e2e, victim.tenantId).catch(() => undefined);
    await cleanupTenant(e2e, attacker.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 120_000);

  /** A state-changing, authenticated, side-effect-free probe: a wrong current password answers 401, never 403. */
  const probe = (
    jar: AuthCookies,
    csrfCookie: string | undefined,
    csrfHeader: string | undefined,
  ) =>
    request(e2e.app.getHttpServer())
      .post(`${API}/auth/change-password`)
      .set({
        Cookie: cookieHeader({ ...jar, csrf_token: csrfCookie }),
        ...(csrfHeader ? { 'X-CSRF-Token': csrfHeader } : {}),
      })
      .send({
        currentPassword: 'definitely-wrong',
        newPassword: 'Another!Pass789',
      });

  it('login issues a session-bound csrf token that the guard accepts', async () => {
    const jar = await loginAndGetJar(e2e, victim.email, victim.password);
    expect(isBoundCsrfToken(jar.csrf_token ?? '')).toBe(true);
    const res = await probe(jar, jar.csrf_token, jar.csrf_token);
    expect(res.status).toBe(401); // passed CSRF, failed on the wrong current password
  });

  it('refuses a planted token: cookie and header match but were issued for another session', async () => {
    const victimJar = await loginAndGetJar(e2e, victim.email, victim.password);
    const attackerJar = await loginAndGetJar(
      e2e,
      attacker.email,
      attacker.password,
    );
    const res = await probe(
      victimJar,
      attackerJar.csrf_token,
      attackerJar.csrf_token,
    );
    expect(res.status).toBe(403);
  });

  it('SIA-17: refuses a random hex (unbound) token by default; only the explicit local switch tolerates it', async () => {
    const jar = await loginAndGetJar(e2e, victim.email, victim.password);
    const legacy = randomBytes(32).toString('hex');

    delete process.env.CSRF_ALLOW_LEGACY_TOKEN;
    const byDefault = await probe(jar, legacy, legacy);
    expect(byDefault.status).toBe(403);
    const bound = await probe(jar, jar.csrf_token, jar.csrf_token);
    expect(bound.status).toBe(401); // the session-bound token still passes CSRF

    process.env.CSRF_ALLOW_LEGACY_TOKEN = 'true';
    try {
      const escapeHatch = await probe(jar, legacy, legacy);
      expect(escapeHatch.status).toBe(401); // NODE_ENV=test: accepted by CSRF
    } finally {
      delete process.env.CSRF_ALLOW_LEGACY_TOKEN;
    }
  });

  it('refresh works with the bound token and re-issues one bound to the same session', async () => {
    const jar = await loginAndGetJar(e2e, victim.email, victim.password);
    const res = await request(e2e.app.getHttpServer())
      .post(`${API}/auth/refresh`)
      .set({ Cookie: cookieHeader(jar), 'X-CSRF-Token': jar.csrf_token ?? '' });
    expect(res.status).toBe(200);
    const next = readCookies(res);
    expect(isBoundCsrfToken(next.csrf_token ?? '')).toBe(true);
    const after = await probe(
      { ...jar, ...next },
      next.csrf_token,
      next.csrf_token,
    );
    expect(after.status).toBe(401);
  });
});
