/**
 * Spec 022, tasks T030–T033 (US5, scenarios 12 and 13) — marketplace listing approval against REAL
 * PostgreSQL migrated from empty:
 *  - the grandfather step of `MarketplaceListings` (eligible → APPROVED + GRANDFATHERED, others DRAFT);
 *  - every readiness code, met and unmet, on real rows;
 *  - the state machine end to end (submit → approve → public; suspend → hidden; reinstate), the
 *    audit row in the same transaction, version conflicts and illegal transitions;
 *  - the public gate fragment with the flag on and off.
 * Only the email edge is faked (it records what would be queued).
 *
 * Skips cleanly when the DB is unreachable locally; FAILS under CI (CR-13).
 *
 * Run: npx jest --config test/jest-integration.json test/integration/marketplace-listing.int-spec.ts
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { EventEmitter2 } from '@nestjs/event-emitter';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../src/common/errors';
import { AuditLog } from '../../src/entities/Auth&RBAC/AuditLog';
import { MARKETPLACE_LISTING_EVENT } from '../../src/events/marketplace-listing.events';
import type {
  EmailService,
  SendEmailInput,
} from '../../src/modules/email/email.service';
import { ListingReadinessService } from '../../src/modules/marketplace-listing/listing-readiness.service';
import { MarketplaceListingService } from '../../src/modules/marketplace-listing/marketplace-listing.service';
import { PlatformAdminAuditService } from '../../src/modules/platform/platform-admin-audit.service';
import {
  CLINIC_HAS_PLATFORM_ACCESS,
  clinicIsMarketplaceApproved,
} from '../../src/modules/public-discovery/public-eligibility';
import { PublicDiscoveryService } from '../../src/modules/public-discovery/public-discovery.service';
import { insertFilled } from './support/row-fixtures';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_LISTING ?? 'ziyarati_inttest_listing';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource | null = null;
let available = false;

const q = (sql: string, params: unknown[] = []) => ds!.query(sql, params);

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────

async function tenant(opts: {
  approval?: string;
  active?: boolean;
  booking?: boolean;
  locked?: boolean;
  complete?: boolean;
}): Promise<string> {
  const id = await insertFilled(q, 'tenants', {
    name: `Clinic ${randomUUID().slice(0, 6)}`,
    slug: `c-${randomUUID().slice(0, 8)}`,
    approval_status: opts.approval ?? 'APPROVED',
    is_active: opts.active ?? true,
    deleted_at: null,
  });
  await insertFilled(q, 'tenant_settings', {
    tenant_id: id,
    public_booking_enabled: opts.booking ?? true,
  });
  if (opts.locked)
    await q(`INSERT INTO public_discovery_locked (tenant_id) VALUES ($1)`, [
      id,
    ]);
  if (opts.complete) await makeComplete(id);
  return id;
}

/** Everything FR-L002 asks for, on one active branch. */
async function makeComplete(tenantId: string): Promise<void> {
  await q(
    `UPDATE tenants SET logo_url = $2, contact_phone = '+966500000001', contact_email = $3 WHERE id = $1`,
    [
      tenantId,
      `${tenantId}/clinic_logo/x.png`,
      `owner-${tenantId.slice(0, 8)}@example.test`,
    ],
  );
  await q(
    `INSERT INTO clinic_marketplace_listings (tenant_id, status, description_en) VALUES ($1, 'DRAFT', $2)
     ON CONFLICT (tenant_id) DO UPDATE SET description_en = EXCLUDED.description_en`,
    [
      tenantId,
      'A family clinic offering general practice, dental care and paediatrics in the city centre.',
    ],
  );
  const cityId = await insertFilled(q, 'cities', {
    name_en: 'Riyadh',
    name_ar: 'الرياض',
  });
  const branchId = await insertFilled(q, 'branches', {
    tenantId,
    name: 'Main',
    address: 'King Fahd Road',
    city_id: cityId,
    latitude: 24.7,
    longitude: 46.7,
    is_active: true,
    deleted_at: null,
  });
  await insertFilled(q, 'working_hours', {
    tenantId,
    branchId,
    day_of_week: 0,
    start_time: '09:00',
    end_time: '17:00',
    is_closed: false,
  });
  const specialtyId = await insertFilled(q, 'specialties', {
    name_en: `Dentistry ${randomUUID().slice(0, 4)}`,
    slug: `dent-${randomUUID().slice(0, 8)}`,
    is_active: true,
  });
  await insertFilled(q, 'tenant_specialties', { tenantId, specialtyId });
  await insertFilled(q, 'services', {
    tenantId,
    name: 'Cleaning',
    base_price: 100,
    is_active: true,
    deleted_at: null,
    categoryId: null,
  });
  const userId = await insertFilled(q, 'users', {
    tenantId,
    email: `dr-${randomUUID().slice(0, 8)}@example.test`,
    is_active: true,
    deleted_at: null,
  });
  const staffId = await insertFilled(q, 'staff_profiles', {
    tenantId,
    user_id: userId,
    is_available_for_booking: true,
    is_medical_provider: true,
    professional_title: 'PHYSICIAN',
    deleted_at: null,
  });
  await insertFilled(q, 'staff_schedules', {
    tenantId,
    staffId,
    branchId,
    day_of_week: 0,
    start_time: '09:00',
    end_time: '17:00',
    is_active: true,
  });
}

const listingOf = async (tenantId: string) =>
  (
    await q(`SELECT * FROM clinic_marketplace_listings WHERE tenant_id = $1`, [
      tenantId,
    ])
  )[0];

const eventsOf = async (tenantId: string) =>
  (await q(
    `SELECT action, from_status, to_status, reason FROM clinic_marketplace_listing_events
      WHERE tenant_id = $1 ORDER BY created_at`,
    [tenantId],
  )) as Array<{
    action: string;
    from_status: string | null;
    to_status: string;
    reason: string | null;
  }>;

const PUBLIC_SQL =
  () => `SELECT t.id FROM tenants t LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
  WHERE t.id = $1 AND t.approval_status = 'APPROVED' AND t.is_active = true AND t.deleted_at IS NULL
    AND COALESCE(ts.public_booking_enabled, false) = true
    AND ${CLINIC_HAS_PLATFORM_ACCESS}
    AND ${clinicIsMarketplaceApproved()}`;
const isPublic = async (tenantId: string) =>
  (await q(PUBLIC_SQL(), [tenantId])).length === 1;

async function expectAppError(
  p: Promise<unknown>,
  code: ErrorCode,
): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).code).toBe(code);
    return e as AppError;
  }
  throw new Error(`expected ${code}`);
}

// ── Setup: migrate to just before the listing migration, seed, then run it ────────────────────

const pre: Record<string, string> = {};

beforeAll(async () => {
  if (!BASE) {
    if (process.env.CI) throw new Error('DATABASE_URL is required in CI');
    return;
  }
  try {
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await a.query(`CREATE DATABASE ${TEST_DB}`);
    await a.end();
    ds = new DataSource({
      type: 'postgres',
      url: testUrl,
      entities: [
        join(process.cwd(), 'src', 'entities', '**', '!(*.spec).{ts,js}'),
      ],
      migrations: [
        join(process.cwd(), 'src', 'migrations', '!(*.spec).{ts,js}'),
      ],
      synchronize: false,
      migrationsTransactionMode: 'each' as const,
    });
    await ds.initialize();
    await ds.runMigrations();
    // Roll the listing migration back, seed the shapes it must classify, and run it again.
    while (
      (
        await q(`SELECT name FROM migrations ORDER BY timestamp DESC LIMIT 1`)
      )[0]?.name !== 'MarketplaceListings1730190700000'
    ) {
      await ds.undoLastMigration({ transaction: 'each' });
    }
    await ds.undoLastMigration({ transaction: 'each' });
    pre.eligible = await tenant({});
    pre.bookingOff = await tenant({ booking: false });
    pre.locked = await tenant({ locked: true });
    pre.pending = await tenant({ approval: 'PENDING_APPROVAL' });
    pre.inactive = await tenant({ active: false });
    await ds.runMigrations({ transaction: 'each' });
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'Marketplace listing integration test skipped:',
      (e as Error).message,
    );
  }
}, 600_000);

afterAll(async () => {
  delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
  if (ds?.isInitialized) await ds.destroy();
  if (available) {
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await a.end();
  }
});

const it_ = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!available) return;
    await fn();
  });

function service() {
  const emails: SendEmailInput[] = [];
  const emitted: Array<{ name: string; payload: any }> = [];
  const events = new EventEmitter2();
  const emit = events.emit.bind(events);
  events.emit = ((name: string, payload: unknown) => {
    emitted.push({ name, payload });
    return emit(name, payload);
  }) as typeof events.emit;
  const email = {
    send: async (i: SendEmailInput) => void emails.push(i),
  } as unknown as EmailService;
  const svc = new MarketplaceListingService(
    ds!,
    new ListingReadinessService(ds!),
    new PlatformAdminAuditService(ds!.getRepository(AuditLog)),
    email,
    events,
  );
  return { svc, emails, emitted };
}

// ── T030: grandfather ─────────────────────────────────────────────────────────────────────────

describe('MarketplaceListings migration — grandfather step (FR-L005)', () => {
  it_(
    'an eligible clinic is APPROVED with one GRANDFATHERED event',
    async () => {
      const l = await listingOf(pre.eligible);
      expect(l.status).toBe('APPROVED');
      expect(l.decision_reason).toBe('grandfathered');
      expect(await eventsOf(pre.eligible)).toEqual([
        expect.objectContaining({
          action: 'GRANDFATHERED',
          from_status: null,
          to_status: 'APPROVED',
        }),
      ]);
    },
  );

  it_(
    'clinics the marketplace did not offer are DRAFT, with no event',
    async () => {
      for (const id of [
        pre.bookingOff,
        pre.locked,
        pre.pending,
        pre.inactive,
      ]) {
        expect((await listingOf(id)).status).toBe('DRAFT');
        expect(await eventsOf(id)).toEqual([]);
      }
    },
  );

  it_(
    'nothing that was public disappears when enforcement is switched on',
    async () => {
      process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = 'true';
      try {
        expect(await isPublic(pre.eligible)).toBe(true);
        expect(await isPublic(pre.bookingOff)).toBe(false);
      } finally {
        delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
      }
    },
  );
});

// ── T032: readiness ───────────────────────────────────────────────────────────────────────────

describe('ListingReadinessService (T032)', () => {
  it_('a complete clinic meets every code, in contract order', async () => {
    const id = await tenant({ complete: true });
    const r = await new ListingReadinessService(ds!).evaluate(id);
    expect(r.items.map((i) => i.code)).toEqual([
      'NAME',
      'DESCRIPTION',
      'LOGO',
      'BRANCH_ADDRESS',
      'BRANCH_LOCATION',
      'OPERATING_HOURS',
      'SPECIALTY',
      'PRICED_SERVICE',
      'BOOKABLE_DOCTOR',
      'BOOKING_ENABLED',
      'INTERNAL_CONTACT',
    ]);
    expect(r.unmet).toEqual([]);
    expect(r.ready).toBe(true);
  });

  it_('an empty clinic meets only NAME and BOOKING_ENABLED', async () => {
    const id = await tenant({});
    const r = await new ListingReadinessService(ds!).evaluate(id);
    expect(r.items.filter((i) => i.met).map((i) => i.code)).toEqual([
      'NAME',
      'BOOKING_ENABLED',
    ]);
  });

  it_('each code turns unmet when its own data goes', async () => {
    const readiness = new ListingReadinessService(ds!);
    const cases: Array<[string, (id: string) => Promise<unknown>]> = [
      [
        'DESCRIPTION',
        (id) =>
          q(
            `UPDATE clinic_marketplace_listings SET description_en = 'too short' WHERE tenant_id = $1`,
            [id],
          ),
      ],
      [
        'LOGO',
        (id) => q(`UPDATE tenants SET logo_url = NULL WHERE id = $1`, [id]),
      ],
      [
        'BRANCH_ADDRESS',
        (id) =>
          q(`UPDATE branches SET address = '  ' WHERE "tenantId" = $1`, [id]),
      ],
      [
        'BRANCH_LOCATION',
        (id) =>
          q(
            `UPDATE branches SET latitude = NULL, longitude = NULL WHERE "tenantId" = $1`,
            [id],
          ),
      ],
      [
        'OPERATING_HOURS',
        (id) =>
          q(`UPDATE working_hours SET is_closed = true WHERE "tenantId" = $1`, [
            id,
          ]),
      ],
      [
        'SPECIALTY',
        (id) => q(`DELETE FROM tenant_specialties WHERE "tenantId" = $1`, [id]),
      ],
      [
        'PRICED_SERVICE',
        (id) =>
          q(`UPDATE services SET base_price = NULL WHERE "tenantId" = $1`, [
            id,
          ]),
      ],
      [
        'BOOKABLE_DOCTOR',
        (id) =>
          q(
            `UPDATE staff_profiles SET is_available_for_booking = false WHERE "tenantId" = $1`,
            [id],
          ),
      ],
      [
        'BOOKING_ENABLED',
        (id) =>
          q(
            `UPDATE tenant_settings SET public_booking_enabled = false WHERE tenant_id = $1`,
            [id],
          ),
      ],
      [
        'INTERNAL_CONTACT',
        (id) =>
          q(`UPDATE tenants SET contact_phone = '  ' WHERE id = $1`, [id]),
      ],
    ];
    for (const [code, breakIt] of cases) {
      const id = await tenant({ complete: true });
      await breakIt(id);
      expect({ code, unmet: (await readiness.evaluate(id)).unmet }).toEqual({
        code,
        unmet: [code],
      });
    }
  });

  it_(
    'a branch price makes a service priced even without a base price; an inactive branch counts for nothing',
    async () => {
      const readiness = new ListingReadinessService(ds!);
      const id = await tenant({ complete: true });
      await q(`UPDATE services SET base_price = NULL WHERE "tenantId" = $1`, [
        id,
      ]);
      const [{ id: serviceId }] = await q(
        `SELECT id FROM services WHERE "tenantId" = $1`,
        [id],
      );
      const [{ id: branchId }] = await q(
        `SELECT id FROM branches WHERE "tenantId" = $1`,
        [id],
      );
      await insertFilled(q, 'service_prices', {
        tenantId: id,
        serviceId,
        branchId,
        price: 80,
        is_active: true,
      });
      expect((await readiness.evaluate(id)).unmet).toEqual([]);
      await q(`UPDATE branches SET is_active = false WHERE id = $1`, [
        branchId,
      ]);
      expect((await readiness.evaluate(id)).unmet).toEqual(
        expect.arrayContaining([
          'BRANCH_ADDRESS',
          'BRANCH_LOCATION',
          'OPERATING_HOURS',
          'PRICED_SERVICE',
          'BOOKABLE_DOCTOR',
        ]),
      );
    },
  );
});

// ── T033: state machine + gate ────────────────────────────────────────────────────────────────

describe('MarketplaceListingService (T033) + public gate (T031)', () => {
  // A real platform user: audit_logs.userId references users.
  let admin = '';
  beforeAll(async () => {
    if (!available) return;
    admin = await insertFilled(q, 'users', {
      tenantId: null,
      email: `admin-${randomUUID().slice(0, 8)}@example.test`,
      is_active: true,
      deleted_at: null,
    });
  });

  it_(
    'submit → approve makes the clinic public; suspend hides it; reinstate brings it back',
    async () => {
      const { svc, emails, emitted } = service();
      const id = await tenant({ complete: true });
      process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = 'true';
      try {
        expect(await isPublic(id)).toBe(false); // DRAFT: hidden (scenario 12)

        const submitted = await svc.submit(id, null);
        expect(submitted.status).toBe('PENDING_REVIEW');
        expect(emitted.map((e) => e.name)).toEqual([
          MARKETPLACE_LISTING_EVENT.SUBMITTED,
        ]);
        expect(await isPublic(id)).toBe(false);

        const approved = await svc.decide(id, admin, {
          decision: 'approve',
          dto: { note: 'Welcome' },
        });
        expect(approved.status).toBe('APPROVED');
        expect(await isPublic(id)).toBe(true);

        await svc.decide(id, admin, {
          decision: 'suspend',
          dto: { reason: 'Complaints under review' },
        });
        expect(await isPublic(id)).toBe(false);

        await svc.decide(id, admin, { decision: 'reinstate', dto: {} });
        expect(await isPublic(id)).toBe(true);
      } finally {
        delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
      }

      expect(
        (await eventsOf(id)).map(
          (e) => `${e.action}:${e.from_status}->${e.to_status}`,
        ),
      ).toEqual([
        'SUBMITTED:DRAFT->PENDING_REVIEW',
        'APPROVED:PENDING_REVIEW->APPROVED',
        'SUSPENDED:APPROVED->SUSPENDED',
        'REINSTATED:SUSPENDED->APPROVED',
      ]);
      const audits = await q(
        `SELECT action FROM audit_logs WHERE entity_type = 'ClinicMarketplaceListing' AND "tenantId" = $1 ORDER BY created_at`,
        [id],
      ).catch(() =>
        q(
          `SELECT action FROM audit_logs WHERE "entityType" = 'ClinicMarketplaceListing' ORDER BY "createdAt"`,
        ),
      );
      expect(audits.map((a: { action: string }) => a.action)).toEqual(
        expect.arrayContaining([
          'platform_admin.marketplace_listing.approve',
          'platform_admin.marketplace_listing.suspend',
          'platform_admin.marketplace_listing.reinstate',
        ]),
      );
      expect(emails.map((e) => [e.template, e.variables?.decision])).toEqual([
        ['marketplace_listing_decision', 'APPROVED'],
        ['marketplace_listing_decision', 'SUSPENDED'],
        ['marketplace_listing_decision', 'REINSTATED'],
      ]);
      expect(new Set(emails.map((e) => e.idempotencyKey)).size).toBe(3);
    },
  );

  it_(
    'flag off: the fragment is TRUE and a DRAFT clinic stays exactly as public as today',
    async () => {
      const id = await tenant({});
      expect((await listingOf(id))?.status ?? 'none').not.toBe('APPROVED');
      expect(clinicIsMarketplaceApproved()).toBe('TRUE');
      expect(await isPublic(id)).toBe(true);
    },
  );

  it_(
    'submit refuses with the unmet codes (422) and from a non-submittable status (409)',
    async () => {
      const { svc } = service();
      const incomplete = await tenant({});
      const err = await expectAppError(
        svc.submit(incomplete, null),
        ErrorCode.LISTING_NOT_READY,
      );
      expect((err.publicContext?.unmet as string[]).length).toBeGreaterThan(0);
      // The refused submit rolled back: the clinic is still not under review.
      expect((await listingOf(incomplete))?.status ?? 'DRAFT').toBe('DRAFT');

      const id = await tenant({ complete: true });
      await svc.submit(id, null);
      await expectAppError(svc.submit(id, null), ErrorCode.INVALID_TRANSITION);
    },
  );

  it_('approve re-checks readiness at decision time', async () => {
    const { svc } = service();
    const id = await tenant({ complete: true });
    await svc.submit(id, null);
    await q(`UPDATE tenants SET logo_url = NULL WHERE id = $1`, [id]);
    const err = await expectAppError(
      svc.decide(id, admin, { decision: 'approve', dto: {} }),
      ErrorCode.LISTING_NOT_READY,
    );
    expect(err.publicContext?.unmet).toEqual(['LOGO']);
    expect((await listingOf(id)).status).toBe('PENDING_REVIEW');
  });

  it_('illegal transitions are 409 and change nothing', async () => {
    const { svc } = service();
    const id = await tenant({ complete: true });
    await expectAppError(
      svc.decide(id, admin, { decision: 'approve', dto: {} }),
      ErrorCode.INVALID_TRANSITION,
    );
    await expectAppError(
      svc.decide(id, admin, { decision: 'suspend', dto: { reason: 'nope' } }),
      ErrorCode.INVALID_TRANSITION,
    );
    await expectAppError(
      svc.decide(id, admin, { decision: 'reinstate', dto: {} }),
      ErrorCode.INVALID_TRANSITION,
    );
    expect((await listingOf(id)).status).toBe('DRAFT');
    expect(await eventsOf(id)).toEqual([]);
  });

  it_(
    'reject and request-changes record the reason; the clinic can resubmit',
    async () => {
      const { svc } = service();
      const id = await tenant({ complete: true });
      await svc.submit(id, null);
      await svc.decide(id, admin, {
        decision: 'request-changes',
        dto: {
          items: ['DESCRIPTION', 'Add photos of the reception'],
          note: 'Almost there',
        },
      });
      let l = await listingOf(id);
      expect(l.status).toBe('CHANGES_REQUESTED');
      expect(l.requested_items).toEqual([
        'DESCRIPTION',
        'Add photos of the reception',
      ]);
      expect(l.decision_reason).toBe('Almost there');

      await svc.submit(id, null);
      await svc.decide(id, admin, {
        decision: 'reject',
        dto: { reason: 'Not a medical clinic' },
      });
      l = await listingOf(id);
      expect(l.status).toBe('REJECTED');
      expect(l.decision_reason).toBe('Not a medical clinic');
      expect((await svc.submit(id, null)).status).toBe('PENDING_REVIEW');
    },
  );

  it_(
    'an APPROVED clinic stays public when it edits or is asked for changes, and is flagged for re-check',
    async () => {
      const { svc, emails } = service();
      const id = await tenant({ complete: true });
      await svc.submit(id, null);
      await svc.decide(id, admin, { decision: 'approve', dto: {} });

      const edited = await svc.updateMine(id, {
        descriptionAr: 'وصف جديد للعيادة',
      });
      expect(edited.status).toBe('APPROVED');
      expect(edited.needsRecheck).toBe(true);

      // The admin re-checks: approve on a flagged APPROVED listing clears the flag, tells nobody.
      const before = emails.length;
      const cleared = await svc.decide(id, admin, {
        decision: 'approve',
        dto: {},
      });
      expect(cleared.status).toBe('APPROVED');
      expect(cleared.needsRecheck).toBe(false);
      expect(emails.length).toBe(before);
      // …and a second approve without a flag is an illegal transition.
      await expectAppError(
        svc.decide(id, admin, { decision: 'approve', dto: {} }),
        ErrorCode.INVALID_TRANSITION,
      );

      const asked = await svc.decide(id, admin, {
        decision: 'request-changes',
        dto: { items: ['LOGO'], note: 'Please use a sharper logo' },
      });
      expect(asked.status).toBe('APPROVED');
      expect(asked.needsRecheck).toBe(true);
      process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED = 'true';
      try {
        expect(await isPublic(id)).toBe(true);
      } finally {
        delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
      }
    },
  );

  it_(
    'a stale version is 409 STALE_LISTING; the current one succeeds',
    async () => {
      const { svc } = service();
      const id = await tenant({ complete: true });
      const view = await svc.getMine(id);
      await svc.updateMine(id, { descriptionAr: 'وصف', version: view.version });
      await expectAppError(
        svc.updateMine(id, { descriptionAr: 'آخر', version: view.version }),
        ErrorCode.STALE_LISTING,
      );
      const fresh = await svc.getMine(id);
      await expect(
        svc.submit(id, null, { version: fresh.version }),
      ).resolves.toMatchObject({ status: 'PENDING_REVIEW' });
    },
  );

  it_('two concurrent approvals: exactly one wins', async () => {
    const { svc } = service();
    const id = await tenant({ complete: true });
    await svc.submit(id, null);
    const results = await Promise.allSettled([
      svc.decide(id, admin, { decision: 'approve', dto: {} }),
      svc.decide(id, admin, { decision: 'approve', dto: {} }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (await eventsOf(id)).filter((e) => e.action === 'APPROVED'),
    ).toHaveLength(1);
  });

  it_(
    'a clinic registered after the migration gets a DRAFT row on first read',
    async () => {
      const { svc } = service();
      const id = await tenant({});
      await q(`DELETE FROM clinic_marketplace_listings WHERE tenant_id = $1`, [
        id,
      ]);
      expect((await svc.getMine(id)).status).toBe('DRAFT');
    },
  );

  it_(
    'the admin queue filters by status, needs-recheck and search',
    async () => {
      const { svc } = service();
      const id = await tenant({ complete: true });
      await svc.submit(id, null);
      const [{ slug }] = await q(`SELECT slug FROM tenants WHERE id = $1`, [
        id,
      ]);
      const page = await svc.list({ status: 'PENDING_REVIEW', search: slug });
      expect(page.data.map((r) => r.tenantId)).toEqual([id]);
      expect(page.data[0].readinessSummary).toEqual({ total: 11, met: 11 });
      expect(
        (await svc.list({ search: '%' })).data.every((r) =>
          /%/.test(r.clinicName + r.slug),
        ),
      ).toBe(true);
    },
  );
});

// ── T036: public clinic detail v2 + cover ──────────────────────────────────────────────────────

describe('Public clinic detail v2 (T036) on real rows', () => {
  const discovery = () => new PublicDiscoveryService(ds!, {} as never);

  it_(
    'returns no phone, the specialties, branch location and hours; description and cover only once APPROVED',
    async () => {
      const id = await tenant({ complete: true });
      const coverKey = `${id}/clinic_cover/cover-v1.jpg`;
      await q(
        `UPDATE clinic_marketplace_listings SET cover_storage_key = $2 WHERE tenant_id = $1`,
        [id, coverKey],
      );
      await q(
        `UPDATE branches SET phone = '+966511111111' WHERE "tenantId" = $1`,
        [id],
      );
      const [{ slug }] = await q(`SELECT slug FROM tenants WHERE id = $1`, [
        id,
      ]);

      // DRAFT listing, gate flag off: the clinic is public, its unreviewed profile is not.
      delete process.env.MARKETPLACE_LISTING_APPROVAL_ENFORCED;
      const draft = await discovery().marketplaceClinicDetail(slug);
      expect(JSON.stringify(draft)).not.toMatch(/phone|\+9665/);
      expect(draft.clinic.description).toEqual({ ar: null, en: null });
      expect(draft.clinic.coverUrl).toBeNull();
      expect(draft.specialties).toHaveLength(1);
      expect(draft.specialties[0].slug).toMatch(/^dent-/);
      const [branch] = draft.branches.items;
      expect(branch.location).toEqual({ lat: 24.7, lng: 46.7 });
      // D1: the fixture lists Sunday only, so the other six weekdays are closed.
      expect(branch.hours).toEqual([
        { dayOfWeek: 0, open: '09:00', close: '17:00', closed: false },
        ...[1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          dayOfWeek,
          open: null,
          close: null,
          closed: true,
        })),
      ]);
      expect(await discovery().resolveClinicCoverSource(slug)).toBeNull();

      await q(
        `UPDATE clinic_marketplace_listings SET status = 'APPROVED' WHERE tenant_id = $1`,
        [id],
      );
      const approved = await discovery().marketplaceClinicDetail(slug);
      expect(approved.clinic.description.en).toMatch(/^A family clinic/);
      expect(approved.clinic.coverUrl).toBe(
        `/api/v1/public/discovery/clinics/${id}/cover?v=cover-v1`,
      );
      expect(await discovery().resolveClinicCoverSource(slug)).toEqual({
        tenantId: id,
        storageKey: coverKey,
      });
    },
  );

  it_(
    'replacing the cover flags an APPROVED listing for re-check and honours the version',
    async () => {
      const { svc } = service();
      const id = await tenant({ complete: true });
      await q(
        `UPDATE clinic_marketplace_listings SET status = 'APPROVED' WHERE tenant_id = $1`,
        [id],
      );
      const before = await listingOf(id);

      await expectAppError(
        svc.replaceCoverKey(id, `${id}/clinic_cover/a.jpg`, before.version + 5),
        ErrorCode.STALE_LISTING,
      );
      const previous = await svc.replaceCoverKey(
        id,
        `${id}/clinic_cover/a.jpg`,
        before.version,
      );
      expect(previous).toBeNull();
      const after = await listingOf(id);
      expect(after.status).toBe('APPROVED');
      expect(after.needs_recheck).toBe(true);
      expect(after.cover_storage_key).toBe(`${id}/clinic_cover/a.jpg`);
      expect((await svc.getMine(id)).coverVersion).toBe('a');

      // Replacing returns the old key for deletion; clearing returns it too.
      expect(await svc.replaceCoverKey(id, `${id}/clinic_cover/b.jpg`)).toBe(
        `${id}/clinic_cover/a.jpg`,
      );
      expect(await svc.replaceCoverKey(id, null)).toBe(
        `${id}/clinic_cover/b.jpg`,
      );
      expect(await svc.coverKey(id)).toBeNull();
    },
  );
});
