/**
 * WhatsApp number allowance, end to end (plan-limits audit 2026-12-11): real HTTP,
 * real Postgres + Redis; only Meta's and Tap's networks are stubbed.
 *
 * ROOT CAUSE pinned here: a clinic whose plan sold it ONE number (and had no
 * per-clinic super-admin grant) got 403 "the whatsapp feature is not available
 * for your subscription" on every WhatsApp route, connect included, because
 * WhatsApp is default-off in the catalog and the plan's allowance did not
 * include the capability. `whatsapp-number-limit.tap.e2e-spec.ts` never saw it:
 * its fixtures grant WhatsApp per clinic. Every clinic below is an ORDINARY
 * subscriber with no grant unless the test says otherwise.
 */
// MUST be first: these set the Meta and Tap env before AppModule reads it.
import './utils/tap-e2e-env.setup';
import './utils/tap-e2e-recurring.setup';
import { TEST_META_ENV } from './utils/whatsapp-meta-env-configured.setup';
void TEST_META_ENV;

import request from 'supertest';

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
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { TapSandbox, settle } from './utils/tap-e2e';
import { TapApiClient } from '../src/modules/payments/providers/tap/tap-api.client';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { TenantService } from '../src/modules/tenant/tenant.service';
import { SubscriptionStatus } from '../src/entities/enums';

const API = '/api/v1';

describe('WhatsApp number allowance — ordinary subscribers, real Postgres + Redis', () => {
  let e2e: E2eApp;
  const tap = new TapSandbox();

  const db = () => e2e.dataSource;
  const http = () => request(e2e.app.getHttpServer());
  const data = (res: request.Response) => res.body.data ?? res.body;
  const invalidate = (tenantId: string) =>
    e2e.app.get(AccessControlService).invalidate(tenantId);

  const connect = (token: string, wabaId: string, phoneNumberId?: string) =>
    http()
      .post(`${API}/whatsapp/onboarding/complete`)
      .set(...authHeader(token))
      .send({
        code: 'auth-code',
        wabaId,
        ...(phoneNumberId ? { phoneNumberId } : {}),
      });
  const status = (token: string) =>
    http()
      .get(`${API}/whatsapp/onboarding/status`)
      .set(...authHeader(token));
  const numbers = async (token: string) => {
    const res = await status(token);
    expect(res.status).toBe(200);
    return data(res).numbers;
  };
  const live = async (tenantId: string): Promise<number> =>
    (
      await db().query(
        `SELECT count(*)::int AS n FROM whatsapp_accounts WHERE "tenantId" = $1 AND deleted_at IS NULL`,
        [tenantId],
      )
    )[0].n;
  /** A plan selling `n` numbers; NO per-clinic WhatsApp grant. */
  const plain = (label: string, n: number | null, features: string[] = []) =>
    createSubscribedOwnerFixture(
      e2e,
      label,
      n === null ? {} : { max_whatsapp_numbers: n },
      features,
    );
  const waba = (c: { tenantId: string }, i: number | string) =>
    `waba-${c.tenantId}-${i}`;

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

  describe('ROOT CAUSE: a plan selling one number', () => {
    let c: SubscribedOwnerFixture;
    beforeAll(async () => {
      c = await plain('wa-root', 1);
    });

    it('sees WhatsApp as available and its allowance before connecting', async () => {
      await expect(numbers(c.token)).resolves.toEqual({
        used: 0,
        limit: 1,
        remaining: 1,
        canConnectNew: true,
      });
      const effective = data(
        await http()
          .get(`${API}/feature-flags/effective`)
          .set(...authHeader(c.token)),
      );
      const wa = (effective.features ?? effective).find(
        (f: { featureKey: string }) => f.featureKey === 'whatsapp',
      );
      expect(wa).toMatchObject({ available: true, planIncluded: true });
    });

    it('connects exactly one number, then refuses the second with a structured 422', async () => {
      const first = await connect(c.token, waba(c, 1));
      expect(first.status).toBe(200);
      await expect(numbers(c.token)).resolves.toEqual({
        used: 1,
        limit: 1,
        remaining: 0,
        canConnectNew: false,
      });

      const second = await connect(c.token, waba(c, 2));
      expect(second.status).toBe(422);
      expect(second.body).toMatchObject({
        code: 'USAGE_LIMIT_EXCEEDED',
        context: { limit: 'max_whatsapp_numbers', current: 1, max: 1 },
      });
      expect(await live(c.tenantId)).toBe(1);
    });

    it('still reconnects (token refresh) the number it holds', async () => {
      expect((await connect(c.token, waba(c, 1))).status).toBe(200);
      expect(await live(c.tenantId)).toBe(1);
    });
  });

  describe('boundaries by allowance', () => {
    it.each([1, 2, 3])(
      'allowance %i: every number up to it connects, the next is refused before Meta is called',
      async (n) => {
        const c = await plain(`wa-b${n}`, n);
        for (let i = 1; i <= n; i++) {
          expect((await connect(c.token, waba(c, i))).status).toBe(200);
        }
        expect(await numbers(c.token)).toMatchObject({
          used: n,
          limit: n,
          remaining: 0,
          canConnectNew: false,
        });

        e2e.metaGraph.exchangeCode.mockClear();
        const over = await connect(
          c.token,
          waba(c, n + 1),
          `phone-${waba(c, n + 1)}`,
        );
        expect(over.status).toBe(422);
        expect(e2e.metaGraph.exchangeCode).not.toHaveBeenCalled();
        expect(await live(c.tenantId)).toBe(n);
      },
    );

    it('allowance 0 with no grant: WhatsApp is not in the plan (403)', async () => {
      const c = await plain('wa-zero', 0);
      const refused = await status(c.token);
      expect(refused.status).toBe(403);
      // The plan refusal the clinic UI answers with "upgrade your plan".
      expect(refused.body.code).toBe('FEATURE_NOT_IN_PLAN');
      expect((await connect(c.token, waba(c, 1))).status).toBe(403);
      expect(await live(c.tenantId)).toBe(0);
    });

    it('allowance 0 with a per-clinic grant: messaging allowed, no number can be connected', async () => {
      const c = await plain('wa-zero-g', 0, ['whatsapp']);
      await expect(numbers(c.token)).resolves.toEqual({
        used: 0,
        limit: 0,
        remaining: 0,
        canConnectNew: false,
      });
      e2e.metaGraph.exchangeCode.mockClear();
      expect((await connect(c.token, waba(c, 1))).status).toBe(422);
      expect(e2e.metaGraph.exchangeCode).not.toHaveBeenCalled();
    });

    it('an undecided allowance (NULL) keeps the old rule: no grant, no WhatsApp', async () => {
      const c = await plain('wa-null', null);
      expect((await status(c.token)).status).toBe(403);
    });

    it('a support override raises the allowance (2 on a 1-number plan)', async () => {
      const c = await plain('wa-ovr', 1);
      await db().query(
        `INSERT INTO tenant_usage_limit_overrides ("tenantId", metric, override_limit, is_active)
         VALUES ($1, 'whatsappNumbers', 2, true)`,
        [c.tenantId],
      );
      invalidate(c.tenantId);
      expect((await numbers(c.token)).limit).toBe(2);
      expect((await connect(c.token, waba(c, 1))).status).toBe(200);
      expect((await connect(c.token, waba(c, 2))).status).toBe(200);
      expect((await connect(c.token, waba(c, 3))).status).toBe(422);
    });
  });

  describe('disconnect vs remove (the documented slot policy)', () => {
    it('disconnecting keeps the slot; removing frees it', async () => {
      const c = await plain('wa-disc', 1);
      const first = await connect(c.token, waba(c, 1));
      expect(first.status).toBe(200);
      const id = data(first).id;

      const disc = await http()
        .post(`${API}/whatsapp/accounts/${id}/disconnect`)
        .set(...authHeader(c.token));
      expect(disc.status).toBeLessThan(300);
      expect((await numbers(c.token)).used).toBe(1);
      expect((await connect(c.token, waba(c, 2))).status).toBe(422);
      // The disconnected number itself can come back.
      expect((await connect(c.token, waba(c, 1))).status).toBe(200);

      const removed = await http()
        .delete(`${API}/whatsapp/accounts/${id}`)
        .set(...authHeader(c.token));
      expect(removed.status).toBeLessThan(300);
      await expect(numbers(c.token)).resolves.toMatchObject({
        used: 0,
        canConnectNew: true,
      });
      expect((await connect(c.token, waba(c, 2))).status).toBe(200);
      expect(await live(c.tenantId)).toBe(1);
    });
  });

  describe('concurrency', () => {
    it('six simultaneous NEW numbers on a 2-number plan: exactly two connect', async () => {
      const c = await plain('wa-race', 2);
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => connect(c.token, waba(c, i))),
      );
      const codes = results.map((r) => r.status).sort();
      expect(codes).toEqual([200, 200, 422, 422, 422, 422]);
      expect(await live(c.tenantId)).toBe(2);
    });

    it('the SAME new number submitted four times at once: one row, no 500', async () => {
      const c = await plain('wa-dup', 1);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => connect(c.token, waba(c, 1))),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      expect(await live(c.tenantId)).toBe(1);
    });
  });

  describe('a reserved slot is filled, not doubled', () => {
    it('POST /whatsapp/accounts then Embedded Signup uses the reserved row', async () => {
      const c = await plain('wa-slot', 1);
      const slot = await http()
        .post(`${API}/whatsapp/accounts`)
        .set(...authHeader(c.token))
        .send({});
      expect(slot.status).toBe(201);
      await expect(numbers(c.token)).resolves.toMatchObject({
        used: 1,
        remaining: 0,
        canConnectNew: true,
      });

      const res = await connect(c.token, waba(c, 1));
      expect(res.status).toBe(200);
      expect(data(res).id).toBe(data(slot).id);
      expect(await live(c.tenantId)).toBe(1);
      expect((await numbers(c.token)).canConnectNew).toBe(false);
      expect((await connect(c.token, waba(c, 2))).status).toBe(422);
    });
  });

  describe('tenant isolation', () => {
    it('a number held by clinic A is refused for clinic B (409) and touches neither allowance', async () => {
      const a = await plain('wa-iso-a', 1);
      const b = await plain('wa-iso-b', 1);
      expect((await connect(a.token, waba(a, 1))).status).toBe(200);

      const stolen = await connect(b.token, waba(a, 1));
      expect(stolen.status).toBe(409);
      expect(JSON.stringify(stolen.body)).not.toContain(a.tenantId);
      expect((await numbers(a.token)).used).toBe(1);
      expect((await numbers(b.token)).used).toBe(0);
      expect((await connect(b.token, waba(b, 1))).status).toBe(200);
    });
  });

  describe('subscription lifecycle', () => {
    const lapse = async (
      c: SubscribedOwnerFixture,
      status: SubscriptionStatus,
    ) => {
      await db().query(
        `UPDATE subscriptions SET status = $2, ends_at = now() - interval '90 days' WHERE id = $1`,
        [c.subscriptionId, status],
      );
      invalidate(c.tenantId);
    };

    it.each([
      [
        'active but 90 days past its end (grace over)',
        SubscriptionStatus.ACTIVE,
      ],
      ['grace expired', SubscriptionStatus.GRACE_EXPIRED],
      ['cancelled and ended', SubscriptionStatus.CANCELLED],
      ['subscription suspended', SubscriptionStatus.SUSPENDED],
    ])('%s: refused (403), nothing written', async (_label, st) => {
      const c = await plain(`wa-${st.toLowerCase()}`, 2);
      await lapse(c, st);
      expect((await connect(c.token, waba(c, 1))).status).toBe(403);
      expect(await live(c.tenantId)).toBe(0);
    });

    it('suspended clinic: refused despite a plan selling numbers', async () => {
      const c = await plain('wa-susp', 2);
      await e2e.app.get(TenantService).suspend(c.tenantId, c.userId, 'e2e wa');
      invalidate(c.tenantId);
      expect((await connect(c.token, waba(c, 1))).status).toBe(403);
      expect(await live(c.tenantId)).toBe(0);
    });

    it('WhatsApp administratively suspended for the clinic: refused despite the plan', async () => {
      const c = await plain('wa-fsusp', 2);
      await db().query(
        `INSERT INTO feature_flags ("tenantId", feature_key, is_enabled, is_suspended, source)
         VALUES ($1, 'whatsapp', false, true, 'PLATFORM_ADMIN')`,
        [c.tenantId],
      );
      invalidate(c.tenantId);
      expect((await connect(c.token, waba(c, 1))).status).toBe(403);
    });

    it('running clinic trial: unmetered by plan (existing rule) — no limit reported', async () => {
      const c = await createOwnerFixture(e2e, 'wa-trial');
      await db().query(
        `UPDATE tenants SET trial_started_at = now(), trial_ends_at = now() + interval '14 days' WHERE id = $1`,
        [c.tenantId],
      );
      invalidate(c.tenantId);
      expect((await numbers(c.token)).limit).toBeNull();
      expect((await connect(c.token, waba(c, 1))).status).toBe(200);
      expect((await connect(c.token, waba(c, 2))).status).toBe(200);
    });

    it('admin free access on a 1-number plan: unmetered (existing precedence)', async () => {
      const c = await plain('wa-free', 1);
      await e2e.app
        .get(FreeAccessOverrideService)
        .grant(c.tenantId, { durationDays: 30, reason: 'e2e wa' } as never);
      invalidate(c.tenantId);
      expect((await numbers(c.token)).limit).toBeNull();
      expect((await connect(c.token, waba(c, 1))).status).toBe(200);
      expect((await connect(c.token, waba(c, 2))).status).toBe(200);
    });
  });
});
