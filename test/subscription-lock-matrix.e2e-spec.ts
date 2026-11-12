/**
 * The full lock — every clinic state x every operational route, real PostgreSQL.
 *
 * SCOPE: subscription audit 2026-11-11, Phase 1 (SUB-05, SUB-06, SUB-03's
 * backend half). A clinic that has no platform access — an ended trial, or a
 * paid subscription that ran past its grace window (owner decision D2) — must be
 * refused by EVERY operational route, including the ones that belong to the
 * always-on shell (`dashboard`, `activity`, `staff-targets`, `platform/files`),
 * which used to stay open because `@NoEntitlementRequired` is metadata only.
 * The routes the clinic needs in order to PAY (and to learn why it is locked)
 * must stay reachable in every state.
 *
 * Time is moved by rewriting the rows, never by fake timers: the trial predicate
 * is SQL (`trial_ends_at > clock_timestamp()`).
 */
import './utils/sales-self-env.setup';

import request from 'supertest';

import {
  createE2eApp,
  createOwnerFixture,
  authHeader,
  cleanupTenant,
  type E2eApp,
  type OwnerFixture,
} from './utils/whatsapp-e2e-app';
import {
  createSubscribedOwnerFixture,
  cleanupSubscriptionFixture,
  setPaidMode,
  resetBillingMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';

const API = '/api/v1';

/** Operational routes that must close when the clinic has no platform access. */
const LOCKED_WHEN_NO_ACCESS = [
  '/crm/customers', // already gated by @RequireFeature — the control group
  '/dashboard/summary', // always-on shell (SUB-06)
  '/activity',
  '/activity/actions',
  '/staff-targets?periodType=MONTHLY', // (`/me` needs staff.read_own, which an owner lacks)
  '/platform/files',
  '/platform/files/usage',
];

/** Routes the clinic must always reach: learn why it is locked, and pay. */
const ALWAYS_REACHABLE = [
  '/subscriptions/access-state',
  '/subscriptions/plans',
  '/subscriptions/trial-eligibility',
];

describe('Subscription lock matrix — real Postgres', () => {
  let e2e: E2eApp;
  let access: AccessControlService;
  const cleanup: string[] = [];

  const sql = (q: string, p: unknown[] = []) => e2e.dataSource.query(q, p);
  const get = (token: string, path: string) =>
    request(e2e.app.getHttpServer())
      .get(`${API}${path}`)
      .set(...authHeader(token));
  const body = (res: request.Response) => res.body?.data ?? res.body;

  const setTrial = async (tenantId: string, runningFor: 'running' | 'spent') => {
    await sql(
      `UPDATE tenants
          SET trial_started_at = clock_timestamp() - interval '14 days',
              trial_ends_at = ${
                runningFor === 'running'
                  ? `clock_timestamp() + interval '3 days'`
                  : `clock_timestamp() - interval '1 day'`
              }
        WHERE id = $1`,
      [tenantId],
    );
    access.invalidate(tenantId);
  };

  beforeAll(async () => {
    e2e = await createE2eApp();
    access = e2e.moduleRef.get(AccessControlService, { strict: false });
    await resetBillingMode(e2e);
  }, 90_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    for (const id of cleanup) await cleanupTenant(e2e, id).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  // ───────────────────────────── FREE mode ───────────────────────────── //

  describe('platform FREE mode (production today)', () => {
    let o: OwnerFixture;
    beforeAll(async () => {
      await resetBillingMode(e2e);
      o = await createOwnerFixture(e2e, 'lock-free');
      cleanup.push(o.tenantId);
      await setTrial(o.tenantId, 'spent'); // a spent window changes nothing in FREE
    });

    it.each(LOCKED_WHEN_NO_ACCESS)('%s is open', async (route) => {
      await get(o.token, route).expect(200);
    });

    it('access-state says free_mode', async () => {
      const res = await get(o.token, '/subscriptions/access-state').expect(200);
      expect(body(res)).toMatchObject({ state: 'free_mode', hasAccess: true });
    });
  });

  // ───────────────────────── PAID: trial running ──────────────────────── //

  describe('PAID mode — trial running', () => {
    let o: OwnerFixture;
    beforeAll(async () => {
      await setPaidMode(e2e);
      o = await createOwnerFixture(e2e, 'lock-trial-on');
      cleanup.push(o.tenantId);
      await setTrial(o.tenantId, 'running');
    });

    it.each(LOCKED_WHEN_NO_ACCESS)('%s is open', async (route) => {
      await get(o.token, route).expect(200);
    });

    it('access-state says trial with an expiry', async () => {
      const res = await get(o.token, '/subscriptions/access-state').expect(200);
      expect(body(res)).toMatchObject({ state: 'trial', hasAccess: true });
      expect(body(res).expiresAt).toEqual(expect.any(String));
    });
  });

  // ───────────────────────── PAID: trial ended ────────────────────────── //

  describe('PAID mode — trial ended, nothing bought', () => {
    let o: OwnerFixture;
    beforeAll(async () => {
      await setPaidMode(e2e);
      o = await createOwnerFixture(e2e, 'lock-trial-off');
      cleanup.push(o.tenantId);
      await setTrial(o.tenantId, 'spent');
    });

    it.each(LOCKED_WHEN_NO_ACCESS)('%s is refused (403)', async (route) => {
      const res = await get(o.token, route).expect(403);
      expect(JSON.stringify(res.body)).toContain('NO_ACTIVE_SUBSCRIPTION');
    });

    it.each(ALWAYS_REACHABLE)('%s stays reachable', async (route) => {
      await get(o.token, route).expect(200);
    });

    it('access-state says trial_ended, no access', async () => {
      const res = await get(o.token, '/subscriptions/access-state').expect(200);
      expect(body(res)).toMatchObject({ state: 'trial_ended', hasAccess: false });
      expect(body(res).trialEndsAt).toEqual(expect.any(String));
    });
  });

  // ───────────── PAID: paid subscription past its grace window ─────────── //

  describe('PAID mode — subscription past its grace window (D2: full lock)', () => {
    let p: SubscribedOwnerFixture;
    beforeAll(async () => {
      await setPaidMode(e2e);
      p = await createSubscribedOwnerFixture(e2e, 'lock-lapsed');
      await setTrial(p.tenantId, 'spent');
    });
    afterAll(async () => {
      await cleanupSubscriptionFixture(e2e, p.tenantId, p.planId);
      await cleanupTenant(e2e, p.tenantId);
    });

    const setSub = async (status: string, endedDaysAgo: number) => {
      await sql(
        `UPDATE subscriptions
            SET status = $2, auto_renew = true,
                ends_at = now() - make_interval(days => $3::int),
                grace_started_at = NULL
          WHERE id = $1`,
        [p.subscriptionId, status, endedDaysAgo],
      );
      access.invalidate(p.tenantId);
    };

    it('a current subscription is open', async () => {
      await setSub('ACTIVE', -10);
      for (const route of LOCKED_WHEN_NO_ACCESS) {
        await get(p.token, route).expect(200);
      }
      const res = await get(p.token, '/subscriptions/access-state').expect(200);
      expect(body(res)).toMatchObject({ state: 'active', hasAccess: true });
    });

    it('PAST_DUE inside the grace window keeps FULL access', async () => {
      await setSub('PAST_DUE', 2);
      for (const route of LOCKED_WHEN_NO_ACCESS) {
        await get(p.token, route).expect(200);
      }
      const res = await get(p.token, '/subscriptions/access-state').expect(200);
      expect(body(res)).toMatchObject({ state: 'grace', hasAccess: true });
      expect(body(res).graceEndsAt).toEqual(expect.any(String));
    });

    it('GRACE_EXPIRED locks EVERY operational route — reads included', async () => {
      await setSub('GRACE_EXPIRED', 40);
      for (const route of LOCKED_WHEN_NO_ACCESS) {
        const res = await get(p.token, route).expect(403);
        expect(JSON.stringify(res.body)).toContain('NO_ACTIVE_SUBSCRIPTION');
      }
    });

    it('the 403 tells the client the subscription LAPSED', async () => {
      const res = await get(p.token, '/crm/customers').expect(403);
      expect(JSON.stringify(res.body)).toContain('"lapsed":true');
    });

    it('the billing / access-state routes still work, and say lapsed', async () => {
      for (const route of ALWAYS_REACHABLE) await get(p.token, route).expect(200);
      const res = await get(p.token, '/subscriptions/access-state').expect(200);
      expect(body(res)).toMatchObject({ state: 'lapsed', hasAccess: false });
    });

    it('an unswept ACTIVE row that ran past grace is locked live, with no sweep', async () => {
      await setSub('ACTIVE', 30);
      await get(p.token, '/crm/customers').expect(403);
      await get(p.token, '/dashboard/summary').expect(403);
    });
  });
});
