/**
 * SIA-07 (019 audit): per-client throttling behind the shared edge, proven over real HTTP.
 *
 * Production topology: browser -> Vercel (a handful of egress addresses) -> ALB -> API. The ALB appends
 * Vercel's address to X-Forwarded-For, and `TRUST_PROXY_HOPS=1` makes that the request's `req.ip`. Two
 * different clinics therefore arrive with the SAME `req.ip`. This suite reproduces that with a fixed
 * proxy address and checks the three ways the global throttler tells clients apart:
 *
 *   1. With a valid X-ZT-Edge-Token, the client address the edge forwarded is the key, so one noisy
 *      client is throttled (and, on login, locked out) while a second client behind the same proxy is
 *      not. This is the app-side half of the audit's "one client gets 429, a second is unaffected",
 *      on low test ceilings.
 *   2. Without the token (or with a wrong one), the forwarded address is ignored. Everyone behind the
 *      proxy shares one bucket, which is why the Vercel `EDGE_PROXY_TOKEN` rollout matters.
 *   3. Upload routes never carry the edge token (multipart bodies use the plain rewrite), so they are
 *      keyed on the signed-in user instead.
 *
 * What this does NOT prove: that Vercel sends the token in production. That is the `edge_proof`
 * measurement in `infra/runbooks/waf-rate-rules-review.md` (owner action).
 */
import { randomBytes } from 'node:crypto';
import request from 'supertest';

// Read when the app module is built: a low global ceiling, and the edge configuration under test.
const LIMIT = 5;
const EDGE_TOKEN = randomBytes(24).toString('hex'); // throwaway, generated per run
process.env.E2E_THROTTLE_LIMIT = String(LIMIT);
process.env.TRUST_PROXY_HOPS = '1';
process.env.EDGE_PROXY_TOKEN = EDGE_TOKEN;

import {
  cleanupTenant,
  createE2eApp,
  createOwnerFixture,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';

const API = '/api/v1';
/** The address the "ALB" appends: the shared Vercel egress address every client arrives from. */
const EDGE_EGRESS = '10.20.30.40';

describe('SIA-07: per-client throttling behind a shared edge (real HTTP)', () => {
  let e2e: E2eApp;
  let ownerA: OwnerFixture;
  let ownerB: OwnerFixture;

  beforeAll(async () => {
    e2e = await createE2eApp(); // installs trust proxy + the client-address middleware, as main.ts
    ownerA = await createOwnerFixture(e2e, 'sia07-a');
    ownerB = await createOwnerFixture(e2e, 'sia07-b');
  }, 90_000);

  afterAll(async () => {
    await cleanupTenant(e2e, ownerA.tenantId);
    await cleanupTenant(e2e, ownerB.tenantId);
    await e2e.app.close();
    delete process.env.E2E_THROTTLE_LIMIT;
    delete process.env.TRUST_PROXY_HOPS;
    delete process.env.EDGE_PROXY_TOKEN;
  });

  /** A unique client address per test, so buckets from one test never leak into the next. */
  let n = 0;
  const clientAddress = () => `198.51.100.${++n}`;

  const send = (
    path: string,
    opts: {
      client?: string;
      token?: string;
      method?: 'get' | 'post';
      cookie?: string;
    },
  ) => {
    const server = e2e.app.getHttpServer();
    const r =
      opts.method === 'post'
        ? request(server).post(path)
        : request(server).get(path);
    r.set(
      'X-Forwarded-For',
      opts.client ? `${opts.client}, ${EDGE_EGRESS}` : EDGE_EGRESS,
    );
    if (opts.token !== undefined) r.set('X-ZT-Edge-Token', opts.token);
    if (opts.cookie) r.set('Cookie', opts.cookie);
    return r;
  };

  /** `count` sequential requests; returns the statuses. */
  const burst = async (count: number, fire: () => request.Test) => {
    const out: number[] = [];
    for (let i = 0; i < count; i++) out.push((await fire()).status);
    return out;
  };

  // Login: the route's own throttle ceiling is relaxed under NODE_ENV=test, so what is exercised here
  // is the per-(account, client) lockout (RL-05 / RL-19), which reads the same resolved client address.
  const LOCK_AFTER = 5; // AUTH_LOGIN_MAX_FAILED_ATTEMPTS default
  const login = (email: string, client: string, token?: string) =>
    send(`${API}/auth/login`, { client, token, method: 'post' }).send({
      email,
      password: 'not-the-password',
    });

  it('login: a lock earned by one client behind the edge does not lock the account for another client', async () => {
    const email = `sia07-${randomBytes(6).toString('hex')}@example.test`;
    const noisy = clientAddress();
    const statuses = await burst(LOCK_AFTER + 1, () =>
      login(email, noisy, EDGE_TOKEN),
    );
    expect(statuses.slice(0, LOCK_AFTER)).not.toContain(429);
    expect(statuses[LOCK_AFTER]).toBe(429);

    // Same account, another browser behind the same Vercel address: still allowed to try.
    expect((await login(email, clientAddress(), EDGE_TOKEN)).status).not.toBe(
      429,
    );
  });

  it('login without the edge token: every browser behind the edge shares the lock (why the rollout matters)', async () => {
    const email = `sia07-${randomBytes(6).toString('hex')}@example.test`;
    const statuses = await burst(LOCK_AFTER, () =>
      login(email, clientAddress()),
    );
    expect(statuses).not.toContain(429);
    expect((await login(email, clientAddress())).status).toBe(429);
  });

  it('API route: the edge-forwarded client is the key only when the token is valid', async () => {
    const noisy = clientAddress();
    const quiet = clientAddress();
    const statuses = await burst(LIMIT + 1, () =>
      send(`${API}/branches`, { client: noisy, token: EDGE_TOKEN }),
    );
    expect(statuses[LIMIT]).toBe(429);
    expect(
      (await send(`${API}/branches`, { client: quiet, token: EDGE_TOKEN }))
        .status,
    ).not.toBe(429);
  });

  it('without the token, or with a wrong one, every client behind the edge shares one bucket', async () => {
    const wrong = randomBytes(24).toString('hex');
    // Fill the shared bucket (keyed on the egress address) from "different" clients.
    const statuses = await burst(LIMIT, () =>
      send(`${API}/branches`, { client: clientAddress(), token: wrong }),
    );
    expect(statuses).not.toContain(429);
    // A fresh client, no token: same bucket, so it is already exhausted.
    expect(
      (await send(`${API}/branches`, { client: clientAddress() })).status,
    ).toBe(429);
  });

  it('upload routes are keyed on the signed-in user: one user over the limit does not block another', async () => {
    // Uploads arrive from the edge egress with no edge token (the plain multipart rewrite). Every
    // request here is refused after the throttler (CSRF / auth: 401 or 403), which is fine: the
    // throttler counts it first, and only 429 matters.
    const upload = (token: string) =>
      send(`${API}/uploads`, {
        method: 'post',
        cookie: `access_token=${token}`,
      });

    const statuses = await burst(LIMIT + 1, () => upload(ownerA.token));
    expect(statuses.slice(0, LIMIT)).not.toContain(429);
    expect(statuses[LIMIT]).toBe(429);

    expect((await upload(ownerB.token)).status).not.toBe(429);
  });

  it('a forged upload token falls back to the shared address bucket (junk tokens buy no fresh buckets)', async () => {
    const forged = `${ownerA.token.split('.').slice(0, 2).join('.')}.${randomBytes(32).toString('base64url')}`;
    // The shared egress bucket for this route was not touched by the per-user requests above.
    const statuses = await burst(LIMIT + 1, () =>
      send(`${API}/uploads`, {
        method: 'post',
        cookie: `access_token=${forged}`,
      }),
    );
    expect(statuses[LIMIT]).toBe(429);
    // A different forged token lands in the same (exhausted) bucket.
    const forged2 = `${ownerB.token.split('.').slice(0, 2).join('.')}.${randomBytes(32).toString('base64url')}`;
    expect(
      (
        await send(`${API}/uploads`, {
          method: 'post',
          cookie: `access_token=${forged2}`,
        })
      ).status,
    ).toBe(429);
  });
});
