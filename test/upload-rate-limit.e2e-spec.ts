/**
 * T-201 / F-18 — per-user upload throttle, end to end (real Postgres + Redis, real AppModule).
 *
 * The guard runs after authentication and before the multipart interceptor. The probe sends no
 * file, so an admitted request answers 400 (no file) and a refused one answers 429: the status
 * code alone tells the two apart without needing storage.
 */
import './utils/auth-refresh-env.setup';

process.env.UPLOAD_RATE_LIMIT_PER_USER = '3';
process.env.UPLOAD_RATE_LIMIT_PER_TENANT = '0';

import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

describe('Upload rate limit (T-201)', () => {
  let e2e: E2eApp;
  let a: OwnerFixture;
  let b: OwnerFixture;

  beforeAll(async () => {
    e2e = await createE2eApp();
    a = await createOwnerFixture(e2e, 'upl-a');
    b = await createOwnerFixture(e2e, 'upl-b');
  }, 120_000);

  afterAll(async () => {
    delete process.env.UPLOAD_RATE_LIMIT_PER_USER;
    delete process.env.UPLOAD_RATE_LIMIT_PER_TENANT;
    await cleanupTenant(e2e, a.tenantId).catch(() => undefined);
    await cleanupTenant(e2e, b.tenantId).catch(() => undefined);
    await e2e.app.close();
  }, 120_000);

  const probe = (o: OwnerFixture) =>
    request(e2e.app.getHttpServer())
      .post('/api/v1/uploads')
      .set(...authHeader(o.token))
      .field('type', 'document');

  it('admits the first requests, refuses the next with 429, and does not touch another user', async () => {
    for (let i = 0; i < 3; i += 1) {
      const ok = await probe(a);
      expect(ok.status).not.toBe(429);
    }
    const blocked = await probe(a);
    expect(blocked.status).toBe(429);

    const other = await probe(b);
    expect(other.status).not.toBe(429);
  });

  it('does not throttle ordinary (non-upload) routes for the throttled user', async () => {
    const me = await request(e2e.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set(...authHeader(a.token));
    expect(me.status).toBe(200);
  });
});
