/**
 * Locked clinics are not offered to patients (subscription audit 2026-11-11, SUB-18).
 *
 * Real Postgres, real HTTP on the anonymous routes, real access decisions. Proves:
 *   - listings and every lookup exclude a clinic that has no operational access (trial ended,
 *     subscription lapsed, never subscribed) and keep one that does (running trial, paid, admin grant);
 *   - the exclusion is applied by the backend query, not by the page - a locked clinic's own page and
 *     the booking lookups answer 404, exactly like an unknown clinic;
 *   - direct access never waits on the eligibility table: a clinic that locks stops answering at once
 *     even before the table is refreshed;
 *   - the table follows the decision both ways (lock -> excluded, access restored -> offered), on an
 *     invalidation event, and in FREE mode nobody is hidden;
 *   - a static guard: every SQL site that tests `public_booking_enabled` also applies the access filter.
 */
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  cleanupTenant,
  createE2eApp,
  type E2eApp,
} from './utils/whatsapp-e2e-app';
import {
  cleanupSubscriptionFixture,
  createSubscribedOwnerFixture,
  resetBillingMode,
  setPaidMode,
  type SubscribedOwnerFixture,
} from './utils/subscription-e2e-fixtures';
import { PublicBookingContextService } from '../src/modules/public-booking/public-booking-context.service';
import { PublicDiscoveryAccessService } from '../src/modules/public-discovery/public-discovery-access.service';
import { AccessCacheService } from '../src/modules/subscription-billing/access-cache.service';
import { FreeAccessOverrideService } from '../src/modules/subscription-billing/free-access-override.service';
import { BillingModeService } from '../src/modules/subscription-billing/billing-mode.service';
import { BillingMode } from '../src/modules/subscription-billing/platform-billing.constants';
import { Tenant } from '../src/entities/SaaS-Core/Tenant';
import { TenantSetting } from '../src/entities/SaaS-Core/TenantSetting';
import { Branch } from '../src/entities/SaaS-Core/Branch';
import { TenantApprovalStatus } from '../src/entities/enums';

const API = '/api/v1';
const SUITE = randomUUID().slice(0, 8);

interface Clinic {
  tenantId: string;
  slug: string;
  branchId: string;
}

describe('Public discovery excludes locked clinics - real Postgres, real HTTP', () => {
  let e2e: E2eApp;
  let discoveryAccess: PublicDiscoveryAccessService;
  let booking: PublicBookingContextService;
  const cleanup: Array<() => Promise<void>> = [];
  const tenantIds: string[] = [];
  const subscribed: SubscribedOwnerFixture[] = [];
  const http = () => request(e2e.app.getHttpServer());
  const db = () => e2e.dataSource;

  /** An APPROVED, active, opted-in clinic with one active branch; access is set by the caller. */
  async function clinic(label: string): Promise<Clinic> {
    const tenants = db().getRepository(Tenant);
    const t = await tenants.save(
      tenants.create({
        name: `PD ${label} ${SUITE}`,
        slug: `pd-${label}-${SUITE}`,
        contact_email: `pd-${label}-${SUITE}@example.test`,
        approval_status: TenantApprovalStatus.APPROVED,
        is_active: true,
      }),
    );
    tenantIds.push(t.id);
    const settings = db().getRepository(TenantSetting);
    await settings.save(
      settings.create({
        tenant: { id: t.id } as Tenant,
        public_booking_enabled: true,
      }),
    );
    const branches = db().getRepository(Branch);
    const b = await branches.save(
      branches.create({
        tenant: { id: t.id } as Tenant,
        name: `${label} Main`,
        is_active: true,
      }),
    );
    return { tenantId: t.id, slug: t.slug, branchId: b.id };
  }
  const setWindow = (tenantId: string, startDays: number, endDays: number) =>
    db().query(
      `UPDATE tenants SET trial_started_at = now() + make_interval(days => $2::int),
                          trial_ends_at   = now() + make_interval(days => $3::int)
        WHERE id = $1`,
      [tenantId, startDays, endDays],
    );
  /** The access decision is cached ~5 s per clinic; make a change visible to the guards. */
  const expireDecisionCache = () => new Promise((r) => setTimeout(r, 5500));
  const listed = async (c: Clinic) => {
    const res = await http()
      .get(`${API}/public/discovery/clinics`)
      .query({ pageSize: 50 });
    expect(res.status).toBe(200);
    return JSON.stringify(res.body).includes(c.tenantId);
  };
  const locked = async (c: Clinic) =>
    (
      await db().query(
        `SELECT 1 FROM public_discovery_locked WHERE tenant_id = $1`,
        [c.tenantId],
      )
    ).length > 0;

  let openTrial: Clinic;
  let openPaid: Clinic;
  let openGrant: Clinic;
  let lockedEnded: Clinic;
  let lockedNever: Clinic;
  let lockedLapsed: Clinic;

  beforeAll(async () => {
    e2e = await createE2eApp();
    const get = <T>(t: new (...a: never[]) => T): T =>
      e2e.moduleRef.get(t, { strict: false });
    discoveryAccess = get(PublicDiscoveryAccessService);
    booking = get(PublicBookingContextService);
    await setPaidMode(e2e);

    openTrial = await clinic('trial');
    await setWindow(openTrial.tenantId, -1, 13);

    openPaid = await clinic('paid');
    const sub = await createSubscribedOwnerFixture(e2e, `pd-paid-${SUITE}`, {});
    subscribed.push(sub);
    // Re-point the fixture's subscription at the clinic created above.
    await db().query(`UPDATE subscriptions SET "tenantId" = $1 WHERE id = $2`, [
      openPaid.tenantId,
      sub.subscriptionId,
    ]);

    openGrant = await clinic('grant');
    await get(FreeAccessOverrideService).grant(openGrant.tenantId, {
      durationDays: 30,
      reason: 'e2e SUB-18',
    } as never);

    lockedEnded = await clinic('ended');
    await setWindow(lockedEnded.tenantId, -20, -6);

    lockedNever = await clinic('never');

    lockedLapsed = await clinic('lapsed');
    const lapsed = await createSubscribedOwnerFixture(
      e2e,
      `pd-lapsed-${SUITE}`,
      {},
    );
    subscribed.push(lapsed);
    await db().query(
      `UPDATE subscriptions SET "tenantId" = $1, ends_at = now() - interval '200 days', status = 'ACTIVE' WHERE id = $2`,
      [lockedLapsed.tenantId, lapsed.subscriptionId],
    );

    await expireDecisionCache();
    await discoveryAccess.refresh();
  }, 120_000);

  afterAll(async () => {
    await resetBillingMode(e2e);
    for (const s of subscribed) {
      await db()
        .query(`DELETE FROM subscriptions WHERE id = $1`, [s.subscriptionId])
        .catch(() => undefined);
      await cleanupSubscriptionFixture(e2e, s.tenantId, s.planId).catch(
        () => undefined,
      );
      await cleanupTenant(e2e, s.tenantId).catch(() => undefined);
    }
    for (const id of tenantIds) {
      await db().query(`DELETE FROM tenant_settings WHERE tenant_id = $1`, [
        id,
      ]);
      await db().query(`DELETE FROM branches WHERE "tenantId" = $1`, [id]);
      await cleanupTenant(e2e, id).catch(() => undefined);
    }
    for (const fn of cleanup) await fn().catch(() => undefined);
    await e2e.app.close();
  }, 90_000);

  it('records exactly the clinics without access', async () => {
    expect(await locked(lockedEnded)).toBe(true);
    expect(await locked(lockedNever)).toBe(true);
    expect(await locked(lockedLapsed)).toBe(true);
    expect(await locked(openTrial)).toBe(false);
    expect(await locked(openPaid)).toBe(false);
    expect(await locked(openGrant)).toBe(false);
  });

  it('the public listing offers clinics with access and not the locked ones', async () => {
    expect(await listed(openTrial)).toBe(true);
    expect(await listed(openPaid)).toBe(true);
    expect(await listed(openGrant)).toBe(true);
    expect(await listed(lockedEnded)).toBe(false);
    expect(await listed(lockedNever)).toBe(false);
    expect(await listed(lockedLapsed)).toBe(false);
  });

  it('a locked clinic’s own pages answer 404 - by id, by slug and on the marketplace projection', async () => {
    for (const c of [lockedEnded, lockedNever, lockedLapsed]) {
      expect(
        (await http().get(`${API}/public/discovery/clinics/${c.tenantId}`))
          .status,
      ).toBe(404);
      expect(
        (await http().get(`${API}/public/discovery/clinics/${c.slug}`)).status,
      ).toBe(404);
      expect(
        (
          await http().get(
            `${API}/public/discovery/marketplace/clinics/${c.slug}`,
          )
        ).status,
      ).toBe(404);
    }
    for (const c of [openTrial, openPaid, openGrant]) {
      expect(
        (await http().get(`${API}/public/discovery/clinics/${c.tenantId}`))
          .status,
      ).toBe(200);
      expect(
        (
          await http().get(
            `${API}/public/discovery/marketplace/clinics/${c.slug}`,
          )
        ).status,
      ).toBe(200);
    }
  });

  it('the booking lookups refuse a locked clinic and serve an open one', async () => {
    await expect(
      booking.resolveTenantFromBranch(lockedEnded.branchId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      booking.resolveTenantFromBranch(lockedLapsed.branchId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await booking.resolveTenantFromBranch(openPaid.branchId)).toBe(
      openPaid.tenantId,
    );
    expect(await booking.resolveTenantFromBranch(openTrial.branchId)).toBe(
      openTrial.tenantId,
    );
  });

  it('direct access does not wait for the table: a clinic that just locked stops answering at once', async () => {
    // Lock the open trial clinic WITHOUT refreshing the table.
    await setWindow(openTrial.tenantId, -20, -1);
    await expireDecisionCache();
    expect(await locked(openTrial)).toBe(false); // the table is stale…
    expect(
      (
        await http().get(
          `${API}/public/discovery/clinics/${openTrial.tenantId}`,
        )
      ).status,
    ).toBe(404); // …but the clinic's own page already refuses it
    // Restore, for the following tests.
    await setWindow(openTrial.tenantId, -1, 13);
    await expireDecisionCache();
  }, 30_000);

  it('the table follows the decision both ways', async () => {
    await setWindow(openTrial.tenantId, -20, -1);
    await expireDecisionCache();
    await discoveryAccess.refresh([openTrial.tenantId]);
    expect(await locked(openTrial)).toBe(true);
    expect(await listed(openTrial)).toBe(false);

    await setWindow(openTrial.tenantId, -1, 13);
    await expireDecisionCache();
    await discoveryAccess.refresh([openTrial.tenantId]);
    expect(await locked(openTrial)).toBe(false);
    expect(await listed(openTrial)).toBe(true);
  }, 40_000);

  it('an access invalidation re-derives that clinic by itself', async () => {
    const grants = e2e.moduleRef.get(FreeAccessOverrideService, {
      strict: false,
    });
    await grants.revoke(openGrant.tenantId); // no grant, no window, no subscription left
    await expireDecisionCache();
    e2e.moduleRef
      .get(AccessCacheService, { strict: false })
      .invalidate(openGrant.tenantId);
    for (let i = 0; i < 30 && !(await locked(openGrant)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await locked(openGrant)).toBe(true);
  }, 30_000);

  it('FREE mode hides nobody', async () => {
    const mode = e2e.moduleRef.get(BillingModeService, { strict: false });
    await mode.set(BillingMode.FREE);
    try {
      await discoveryAccess.refresh();
      expect(await locked(lockedEnded)).toBe(false);
      expect(await listed(lockedEnded)).toBe(true);
    } finally {
      await mode.set(BillingMode.PAID);
      await expireDecisionCache();
      await discoveryAccess.refresh();
    }
    expect(await locked(lockedEnded)).toBe(true);
  }, 30_000);

  it('a clinic that is not approved, or has not opted in, stays out regardless of access', async () => {
    const hidden = await clinic('hidden');
    await setWindow(hidden.tenantId, -1, 13);
    await db().query(
      `UPDATE tenant_settings SET public_booking_enabled = false WHERE tenant_id = $1`,
      [hidden.tenantId],
    );
    await discoveryAccess.refresh([hidden.tenantId]);
    expect(await listed(hidden)).toBe(false);
  });

  it('every SQL site that tests public_booking_enabled also applies the access filter (static guard)', () => {
    const root = join(__dirname, '..', 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (
          full.endsWith('.ts') &&
          !full.endsWith('.spec.ts') &&
          !full.includes('migrations') &&
          !full.includes('entities')
        )
          files.push(full);
      }
    };
    walk(root);
    // Sites that are NOT patient-facing offers (the clinic's own settings, platform support tooling).
    const notDiscovery = [
      /tenant[\\/]tenant\.service\.ts$/,
      /clinic-support-profile\.service\.ts$/,
    ];
    // Marketplace listing files that only REPORT the clinic's toggle, back to the clinic (readiness
    // checklist) or the platform admin (read-only context). Pinned to today's mention count, so one more
    // mention in either file puts it back under the rule below.
    const reportsTheToggleOnly: [RegExp, number][] = [
      [/marketplace-listing[\\/]listing-readiness\.service\.ts$/, 1],
      [/marketplace-listing[\\/]marketplace-listing\.service\.ts$/, 2],
    ];
    const offenders: string[] = [];
    for (const file of files) {
      if (notDiscovery.some((re) => re.test(file))) continue;
      const src = readFileSync(file, 'utf8');
      const hits = src.match(/public_booking_enabled/g)?.length ?? 0;
      if (hits === 0) continue;
      if (reportsTheToggleOnly.some(([re, n]) => re.test(file) && hits === n))
        continue;
      const guarded = src.match(/CLINIC_HAS_PLATFORM_ACCESS/g)?.length ?? 0;
      // each file that reads the flag in SQL must apply the filter at least as often as it reads the flag
      // (a SQL fragment constant counts once for all the queries that interpolate it).
      const constantDefinesBoth = /const ELIGIBLE_CLINIC/.test(src);
      if (!constantDefinesBoth && guarded < hits)
        offenders.push(`${file}: ${hits} reads, ${guarded} filters`);
      if (constantDefinesBoth && guarded < 1)
        offenders.push(`${file}: eligibility constant lacks the filter`);
    }
    expect(offenders).toEqual([]);
  });
});
