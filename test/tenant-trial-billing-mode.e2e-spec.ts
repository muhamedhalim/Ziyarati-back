/**
 * The automatic clinic trial, in FREE and PAID billing mode — real Postgres.
 *
 * THE RULE. Every clinic gets ONE automatic free trial starting at its FIRST
 * platform approval (not at registration: every creation path leaves the
 * clinic PENDING_VERIFICATION, unable to use the product), whatever the
 * platform's billing mode is. These scenarios are the acceptance criteria
 * restated as assertions, against the migrations-built schema, the real
 * services and real HTTP guards:
 *
 *   - no creation path (self-registration, platform creation, the Excel
 *     import) starts a trial; the first approval stamps exactly N×24h on its
 *     own transaction, in FREE and PAID mode alike — a re-approval after a
 *     suspension never stamps another;
 *   - while awaiting approval a plan trial is refused (AWAITING_APPROVAL);
 *   - in PAID mode the window IS the clinic's free access — no plan, no
 *     "Start free trial" click — and the button refuses a second trial
 *     (TRIAL_ACTIVE while it runs, TRIAL_USED after);
 *   - after a switch to PAID a FREE-mode clinic keeps access until that
 *     ORIGINAL instant, then the existing paid rules apply;
 *   - mode switches, re-stamps (sequential or concurrent) and trial-length
 *     changes never move a window, and never create a subscription;
 *   - a spent trial is never reactivated;
 *   - one clinic's trial never grants another clinic;
 *   - DST-exact windows, and the migration backfill: only the still-running
 *     remainder of a subscription-less clinic's first-approval window.
 *
 * The expiry predicate is SQL (`trial_ends_at > clock_timestamp()`), so fake
 * timers move nothing: rows are time-travelled instead, plus one genuine
 * ~1.5s wall-clock expiry with the row untouched (same approach as
 * platform-free-access.e2e-spec.ts).
 */
// First: forces EMAIL_ENABLED=false so registration/import never send mail.
import './utils/sales-self-env.setup';

import ExcelJS from 'exceljs';
import request from 'supertest';
import { randomUUID } from 'node:crypto';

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

import { TenantApprovalStatus } from '../src/entities/enums';
import { AccessControlService } from '../src/modules/subscription-billing/access-control.service';
import { TenantTrialService } from '../src/modules/subscription-billing/tenant-trial.service';
import { SubscriptionService } from '../src/modules/subscription-billing/subscription.service';
import { FeatureKey } from '../src/modules/subscription-billing/feature-registry';
import {
  AccessSource,
  QuotaPolicy,
} from '../src/modules/subscription-billing/tenant-access-decision';
import { AuthService } from '../src/modules/auth/auth.service';
import { TenantService } from '../src/modules/tenant/tenant.service';
import { ClinicImportService } from '../src/modules/platform-sales/clinic-import.service';
import { SystemSettingService } from '../src/modules/platform/system-setting.service';
import { SettingKey } from '../src/modules/platform/settings.registry';
import { TenantTrialWindow1730146000000 } from '../src/migrations/1730146000000-TenantTrialWindow';
import { BackfillLostClinicTrials1730149000000 } from '../src/migrations/1730149000000-BackfillLostClinicTrials';

const API = '/api/v1';
const DAY_S = 86_400;
const XLSX =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * A synthetic POSIX zone (UTC-5, DST +1h) whose DST starts `daysAhead` days
 * from TODAY — so a 14-day window opened today or a few days ago always
 * crosses a DST change, whatever date the suite runs on. `Jn` counts 1–365
 * and never Feb 29.
 */
const dstZoneStartingIn = (daysAhead: number): string => {
  const d = new Date(Date.now() + daysAhead * DAY_S * 1000);
  const CUM = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const month = d.getUTCMonth();
  const j = CUM[month] + Math.min(d.getUTCDate(), month === 1 ? 28 : 31);
  const end = ((j + 120 - 1) % 365) + 1;
  return `ZTS5ZTD,J${j}/2,J${end}/2`;
};

interface WindowRow {
  trial_started_at: Date | null;
  trial_ends_at: Date | null;
  created_at: Date;
  span_s: string | null;
}

describe('Automatic clinic trial in FREE and PAID mode — real Postgres', () => {
  let e2e: E2eApp;
  let access: AccessControlService;
  let trial: TenantTrialService;
  let subs: SubscriptionService;
  let settings: SystemSettingService;
  const cleanup: string[] = [];
  let originalDuration: number;

  const sql = <T = unknown>(q: string, p: unknown[] = []): Promise<T[]> =>
    e2e.dataSource.query(q, p);

  const windowOf = async (tenantId: string): Promise<WindowRow> =>
    (
      await sql<WindowRow>(
        `SELECT trial_started_at, trial_ends_at, created_at,
                EXTRACT(EPOCH FROM (trial_ends_at - trial_started_at))::text AS span_s
           FROM tenants WHERE id = $1`,
        [tenantId],
      )
    )[0];

  /** Fresh decision: the 5s access cache must never answer a time-travel test. */
  const decide = async (
    tenantId: string,
    key: FeatureKey | null = FeatureKey.CRM,
  ) => {
    access.invalidate(tenantId);
    return access.resolve(tenantId, key);
  };

  /**
   * Give an (already-APPROVED) fixture clinic its window exactly as a first
   * approval does: real service, real transaction, a never-approved prior state.
   */
  const stamp = (tenantId: string) =>
    e2e.dataSource.transaction((m) =>
      trial.startOnFirstApproval(
        m,
        tenantId,
        TenantApprovalStatus.PENDING_VERIFICATION,
      ),
    );

  /** The platform's approval, through the real state machine. */
  const approve = (tenantId: string) =>
    e2e.moduleRef
      .get(TenantService, { strict: false })
      .approve(tenantId, randomUUID());

  const setMode = async (paid: boolean) =>
    paid ? setPaidMode(e2e) : resetBillingMode(e2e);

  const crm = (token: string) =>
    request(e2e.app.getHttpServer())
      .get(`${API}/crm/customers`)
      .set(...authHeader(token));

  beforeAll(async () => {
    e2e = await createE2eApp();
    const get = <T>(t: new (...a: never[]) => T): T =>
      e2e.moduleRef.get(t, { strict: false });
    access = get(AccessControlService);
    trial = get(TenantTrialService);
    subs = get(SubscriptionService);
    settings = get(SystemSettingService);
    originalDuration = await settings.getTyped<number>(
      SettingKey.TRIAL_DURATION_DAYS,
    );
    await settings.upsertByKey(SettingKey.TRIAL_DURATION_DAYS, 14);
    await resetBillingMode(e2e); // start in FREE ("Global") mode
  }, 90_000);

  afterAll(async () => {
    await settings.upsertByKey(
      SettingKey.TRIAL_DURATION_DAYS,
      originalDuration,
    );
    await resetBillingMode(e2e);
    for (const id of cleanup)
      await cleanupTenant(e2e, id).catch(() => undefined);
    await e2e.app.close();
  }, 60_000);

  // ═══ 1. No creation path starts a trial; the FIRST approval does, BOTH modes ═══ //

  const register = async (label: string) => {
    const suffix = `${label}-${randomUUID().slice(0, 8)}`;
    const auth = e2e.moduleRef.get(AuthService, { strict: false });
    const res = await auth.registerOwner({
      clinicName: `Trial Clinic ${suffix}`,
      slug: `trial-${suffix}`,
      email: `trial-${suffix}@example.test`,
      phone: '+966500000000',
      fullName: 'Trial Owner',
      password: 'StrongPass123!',
      commercialRegistrationNumber: `CR-${suffix}`,
    } as never);
    const tenantId = (res.user as { tenantId: string }).tenantId;
    cleanup.push(tenantId);
    return { tenantId, token: res.accessToken };
  };

  const platformCreate = async () => {
    const suffix = randomUUID().slice(0, 8);
    const tenants = e2e.moduleRef.get(TenantService, { strict: false });
    const t = await tenants.create(
      {
        name: `Platform Clinic ${suffix}`,
        slug: `plat-${suffix}`,
        contactEmail: `plat-${suffix}@example.test`,
        commercialRegistrationNumber: `CRP-${suffix}`,
      } as never,
      randomUUID(),
    );
    cleanup.push(t.id);
    return t.id;
  };

  const excelImport = async () => {
    const suffix = randomUUID().slice(0, 8);
    const actor = await createOwnerFixture(e2e, `imp-actor-${suffix}`);
    cleanup.push(actor.tenantId);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Clinics');
    ws.addRow([
      'clinic_name',
      'owner_name',
      'owner_email',
      'commercial_registration_number',
      'clinic_slug',
      'owner_phone',
    ]);
    ws.addRow([
      `Imported Clinic ${suffix}`,
      `Owner ${suffix}`,
      `imp-${suffix}@example.test`,
      // The import enforces the Saudi CR format: exactly 10 digits.
      `7${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
      `imp-${suffix}`,
      '+966501234567',
    ]);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const importer = e2e.moduleRef.get(ClinicImportService, { strict: false });
    const result = await importer.commit(
      {
        originalname: 'clinics.xlsx',
        mimetype: XLSX,
        size: buffer.length,
        buffer,
      },
      { sendInvitations: 'false' } as never,
      actor.userId,
    );
    expect(result.created).toBe(1);
    const [{ id }] = await sql<{ id: string }>(
      `SELECT id FROM tenants WHERE slug = $1`,
      [`imp-${suffix}`],
    );
    cleanup.push(id);
    return id;
  };

  const subscriptionCount = async (tenantId: string) =>
    Number(
      (
        await sql<{ n: string }>(
          `SELECT count(*)::text AS n FROM subscriptions WHERE "tenantId" = $1`,
          [tenantId],
        )
      )[0].n,
    );

  /** The window starts on the approval's own transaction: the very instant of its event. */
  const startsAtFirstApproval = async (tenantId: string, tz?: string) =>
    (
      await sql<{ same: boolean }>(
        // Events are `timestamp WITHOUT time zone`: read them in the zone they
        // were written in (the session's, unless a test says otherwise).
        `SELECT t.trial_started_at = (
                  SELECT CASE WHEN $2::text IS NULL THEN min(e.created_at)::timestamptz
                              ELSE min(e.created_at) AT TIME ZONE $2::text END
                    FROM tenant_approval_events e
                   WHERE e."tenantId" = t.id AND e.action = 'APPROVED'
                ) AS same
           FROM tenants t WHERE t.id = $1`,
        [tenantId, tz ?? null],
      )
    )[0].same;

  describe.each([
    ['FREE', false],
    ['PAID', true],
  ])('creation, then first approval, in %s mode', (_label, paid) => {
    beforeAll(() => setMode(paid));

    it.each([
      [
        'self-registration',
        async () => (await register(paid ? 'rp' : 'rf')).tenantId,
      ],
      ['platform clinic creation', platformCreate],
      ['the Excel import', excelImport],
    ])(
      '%s: no window while pending; exactly 14×24h from the first approval',
      async (_path, make) => {
        const id = await make();
        const pending = await windowOf(id);
        expect(pending.trial_started_at).toBeNull();
        expect(pending.trial_ends_at).toBeNull();

        await approve(id);
        const w = await windowOf(id);
        expect(w.trial_started_at).not.toBeNull();
        expect(Number(w.span_s)).toBe(14 * DAY_S);
        expect(await startsAtFirstApproval(id)).toBe(true);
        expect(await subscriptionCount(id)).toBe(0); // no plan, no row
      },
    );
  });

  // ═══════ 1b. PAID mode: free access with no plan and no button click ═════ //

  describe('a clinic that registers while the platform is PAID', () => {
    let reg: { tenantId: string; token: string };
    let planId: string;

    const eligibility = () =>
      request(e2e.app.getHttpServer())
        .get(`${API}/subscriptions/trial-eligibility`)
        .set(...authHeader(reg.token))
        .expect(200)
        .then((res) => res.body.data ?? res.body);

    const startTrial = () =>
      request(e2e.app.getHttpServer())
        .post(`${API}/subscriptions`)
        .set(...authHeader(reg.token))
        .send({ planId, startTrial: true });

    beforeAll(async () => {
      await setMode(true);
      reg = await register('paid-signup');
      [{ id: planId }] = await sql<{ id: string }>(
        `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
         VALUES ($1, 99, 'MONTHLY', true, false) RETURNING id`,
        [`trial-plan-${randomUUID().slice(0, 8)}`],
      );
    });
    afterAll(async () => {
      await sql(`DELETE FROM subscriptions WHERE "planId" = $1`, [planId]);
      await sql(`DELETE FROM subscription_plans WHERE id = $1`, [planId]);
    });

    it('while pending: no trial running, and "Start free trial" is refused (AWAITING_APPROVAL)', async () => {
      // A separate, non-billing gate keeps it out of the product meanwhile.
      await crm(reg.token).expect(403);
      const [{ approval_status }] = await sql<{ approval_status: string }>(
        `SELECT approval_status FROM tenants WHERE id = $1`,
        [reg.tenantId],
      );
      expect(approval_status).toBe('PENDING_VERIFICATION');
      expect(await eligibility()).toMatchObject({
        eligible: false,
        reason: 'AWAITING_APPROVAL',
      });
      const res = await startTrial().expect(409);
      expect(JSON.stringify(res.body)).toMatch(
        /starts automatically when the platform approves/i,
      );
      expect(await subscriptionCount(reg.tenantId)).toBe(0);
      expect((await windowOf(reg.tenantId)).trial_started_at).toBeNull();
    });

    it('once approved: free access at once — no plan selected, no "Start free trial" clicked', async () => {
      await approve(reg.tenantId);
      const w = await windowOf(reg.tenantId);
      expect(Number(w.span_s)).toBe(14 * DAY_S);
      const d = await decide(reg.tenantId);
      expect(d).toMatchObject({
        allowed: true,
        source: AccessSource.TENANT_TRIAL,
        quotaPolicy: QuotaPolicy.UNMETERED_TRIAL,
      });
      expect(new Date(d.expiresAt!).getTime()).toBe(
        new Date(w.trial_ends_at!).getTime(),
      );
      // Full trial entitlements: a capability that is off by default for plans.
      expect((await decide(reg.tenantId, FeatureKey.CAMPAIGNS)).allowed).toBe(
        true,
      );
      expect(await access.isEnforced(reg.tenantId)).toBe(false);
      expect(await access.isBillableAllowed(reg.tenantId)).toBe(true);
      expect(await subscriptionCount(reg.tenantId)).toBe(0);
      // …through the real HTTP guards too.
      await crm(reg.token).expect(200);
    });

    it('eligibility says TRIAL_ACTIVE, with the end of the running trial', async () => {
      const w = await windowOf(reg.tenantId);
      const body = await eligibility();
      expect(body).toMatchObject({ eligible: false, reason: 'TRIAL_ACTIVE' });
      expect(new Date(body.trialEndsAt).getTime()).toBe(
        new Date(w.trial_ends_at!).getTime(),
      );
    });

    it('"Start free trial" during the automatic trial → 409, nothing written, window unchanged', async () => {
      const before = await windowOf(reg.tenantId);
      const res = await startTrial().expect(409);
      expect(JSON.stringify(res.body)).toMatch(/already on its free trial/i);
      expect(await subscriptionCount(reg.tenantId)).toBe(0);
      const after = await windowOf(reg.tenantId);
      expect(new Date(after.trial_started_at!).getTime()).toBe(
        new Date(before.trial_started_at!).getTime(),
      );
      expect(new Date(after.trial_ends_at!).getTime()).toBe(
        new Date(before.trial_ends_at!).getTime(),
      );
    });

    it('suspend → re-approve never restarts or moves the trial', async () => {
      const before = await windowOf(reg.tenantId);
      const tenants = e2e.moduleRef.get(TenantService, { strict: false });
      await tenants.suspend(reg.tenantId, randomUUID());
      await approve(reg.tenantId);
      const after = await windowOf(reg.tenantId);
      expect(new Date(after.trial_started_at!).getTime()).toBe(
        new Date(before.trial_started_at!).getTime(),
      );
      expect(new Date(after.trial_ends_at!).getTime()).toBe(
        new Date(before.trial_ends_at!).getTime(),
      );
    });

    it('once the trial has ended: existing paid restrictions, and still no second trial', async () => {
      await sql(
        `UPDATE tenants SET trial_started_at = clock_timestamp() - interval '15 days',
                            trial_ends_at = clock_timestamp() - interval '1 day' WHERE id = $1`,
        [reg.tenantId],
      );
      expect((await decide(reg.tenantId)).allowed).toBe(false);
      await crm(reg.token).expect(403);
      expect(await subs.trialBlockReason(reg.tenantId)).toBe('TRIAL_USED');
      await startTrial().expect(409);
      expect(await subscriptionCount(reg.tenantId)).toBe(0);
    });
  });

  // ═════ 1c. Written once: concurrent stamps, re-approvals, legacy clinics ═════ //

  describe('initialisation is idempotent', () => {
    it('concurrent stamps of one clinic write ONE window; later stamps in either mode never move it', async () => {
      await setMode(true);
      const o = await createOwnerFixture(e2e, 'trial-race');
      cleanup.push(o.tenantId);
      const wrote = await Promise.all(
        Array.from({ length: 6 }, () => stamp(o.tenantId)),
      );
      expect(wrote.filter(Boolean)).toHaveLength(1);
      const first = await windowOf(o.tenantId);
      expect(Number(first.span_s)).toBe(14 * DAY_S);

      await settings.upsertByKey(SettingKey.TRIAL_DURATION_DAYS, 30);
      try {
        for (const paid of [true, false, true]) {
          await setMode(paid);
          await stamp(o.tenantId);
        }
      } finally {
        await settings.upsertByKey(SettingKey.TRIAL_DURATION_DAYS, 14);
      }
      const after = await windowOf(o.tenantId);
      expect(new Date(after.trial_started_at!).getTime()).toBe(
        new Date(first.trial_started_at!).getTime(),
      );
      expect(new Date(after.trial_ends_at!).getTime()).toBe(
        new Date(first.trial_ends_at!).getTime(),
      );
      expect(await subscriptionCount(o.tenantId)).toBe(0);
    });

    it('a legacy clinic (approved before this existed) gets NO fresh trial on suspend → re-approve', async () => {
      await setMode(true);
      const legacy = await createOwnerFixture(e2e, 'trial-legacy');
      cleanup.push(legacy.tenantId);
      const tenants = e2e.moduleRef.get(TenantService, { strict: false });
      await tenants.suspend(legacy.tenantId, randomUUID());
      await approve(legacy.tenantId);
      expect((await windowOf(legacy.tenantId)).trial_started_at).toBeNull();
      expect(await subs.trialBlockReason(legacy.tenantId)).toBeNull(); // legacy flow intact
    });

    it('rejected, then approved: that IS the first approval → the trial starts', async () => {
      const id = await platformCreate();
      const tenants = e2e.moduleRef.get(TenantService, { strict: false });
      await tenants.reject(id, randomUUID());
      expect((await windowOf(id)).trial_started_at).toBeNull();
      await approve(id);
      expect(Number((await windowOf(id)).span_s)).toBe(14 * DAY_S);
    });

    it('a clinic with subscription history by its first approval gets no automatic trial', async () => {
      await setMode(true);
      const id = await platformCreate();
      const [plan] = await sql<{ id: string }>(
        `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
         VALUES ($1, 99, 'MONTHLY', false, false) RETURNING id`,
        [`pre-plan-${randomUUID().slice(0, 8)}`],
      );
      try {
        await sql(
          `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at)
           VALUES ($1, $2, 'ACTIVE', now(), now() + interval '30 days')`,
          [id, plan.id],
        );
        await approve(id);
        expect((await windowOf(id)).trial_started_at).toBeNull();
      } finally {
        await sql(`DELETE FROM subscriptions WHERE "tenantId" = $1`, [id]);
        await sql(`DELETE FROM subscription_plans WHERE id = $1`, [plan.id]);
      }
    });

    it('the stamped length is exact across a DST change in the session TimeZone', async () => {
      const tz = dstZoneStartingIn(3);
      const o = await createOwnerFixture(e2e, 'trial-dst');
      cleanup.push(o.tenantId);
      await e2e.dataSource.transaction(async (m) => {
        await m.query(`SELECT set_config('TimeZone', $1, true)`, [tz]);
        await trial.startOnFirstApproval(
          m,
          o.tenantId,
          TenantApprovalStatus.PENDING_VERIFICATION,
        );
      });
      const [r] = await sql<{ abs_s: string; wall_s: string }>(
        `SELECT EXTRACT(EPOCH FROM (trial_ends_at - trial_started_at))::text AS abs_s,
                EXTRACT(EPOCH FROM ((trial_ends_at AT TIME ZONE $2) - (trial_started_at AT TIME ZONE $2)))::text AS wall_s
           FROM tenants WHERE id = $1`,
        [o.tenantId, tz],
      );
      expect(Number(r.abs_s)).toBe(14 * DAY_S); // exactly 336 hours…
      expect(Number(r.wall_s)).toBe(14 * DAY_S + 3600); // …across a real DST jump
    });
  });

  // ═════════════ 2. The acceptance criterion: switch FREE → PAID ═══════════ //

  describe('a clinic mid-trial when the platform switches to PAID', () => {
    let a: OwnerFixture;
    let b: OwnerFixture; // control: a legacy clinic with NO trial window
    let original: WindowRow;

    beforeAll(async () => {
      await setMode(false);
      a = await createOwnerFixture(e2e, 'trial-a');
      b = await createOwnerFixture(e2e, 'trial-b');
      cleanup.push(a.tenantId, b.tenantId);
      await stamp(a.tenantId);
      // Day 4 of 14 — the "approved Nov 1, switched Nov 5" example.
      await sql(
        `UPDATE tenants
            SET trial_started_at = clock_timestamp() - interval '4 days',
                trial_ends_at    = clock_timestamp() - interval '4 days' + interval '336 hours'
          WHERE id = $1`,
        [a.tenantId],
      );
      original = await windowOf(a.tenantId);
    });

    it('before the switch (FREE): both clinics have access', async () => {
      expect((await decide(a.tenantId)).source).toBe(
        AccessSource.PLATFORM_FREE_MODE,
      );
      await crm(a.token).expect(200);
      await crm(b.token).expect(200);
    });

    it('after the switch (PAID): the trial clinic KEEPS access until its original end', async () => {
      await setMode(true);
      const d = await decide(a.tenantId);
      expect(d).toMatchObject({
        allowed: true,
        source: AccessSource.TENANT_TRIAL,
        quotaPolicy: QuotaPolicy.UNMETERED_TRIAL,
      });
      expect(new Date(d.expiresAt!).getTime()).toBe(
        new Date(original.trial_ends_at!).getTime(),
      );
      await crm(a.token).expect(200);
    });

    it('…and a capability that is off by default for paid plans is open too (free access retained)', async () => {
      expect((await decide(a.tenantId, FeatureKey.CAMPAIGNS)).allowed).toBe(
        true,
      );
    });

    it('usage is recorded unmetered — never "No active subscription"', async () => {
      expect(await access.isEnforced(a.tenantId)).toBe(false);
      expect(await access.isBillableAllowed(a.tenantId)).toBe(true);
    });

    it('Clinic isolation: the clinic WITHOUT a trial is denied on the same platform', async () => {
      const d = await decide(b.tenantId);
      expect(d.allowed).toBe(false);
      expect(d.source).toBe(AccessSource.DENIED);
      await crm(b.token).expect(403);
      // …and A is still in, so the two decisions really are per clinic.
      await crm(a.token).expect(200);
    });

    it('repeated switches never move the window and never create a subscription', async () => {
      for (const paid of [false, true, false, true, true, false, true]) {
        await setMode(paid);
      }
      const after = await windowOf(a.tenantId);
      expect(new Date(after.trial_started_at!).getTime()).toBe(
        new Date(original.trial_started_at!).getTime(),
      );
      expect(new Date(after.trial_ends_at!).getTime()).toBe(
        new Date(original.trial_ends_at!).getTime(),
      );
      const [{ n }] = await sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM subscriptions WHERE "tenantId" IN ($1, $2)`,
        [a.tenantId, b.tenantId],
      );
      expect(n).toBe('0');
      expect((await decide(a.tenantId)).source).toBe(AccessSource.TENANT_TRIAL);
    });

    it('a re-stamp (a later approval) never moves an existing window', async () => {
      await setMode(false);
      await stamp(a.tenantId);
      await setMode(true);
      expect(
        new Date((await windowOf(a.tenantId)).trial_ends_at!).getTime(),
      ).toBe(new Date(original.trial_ends_at!).getTime());
    });

    it('changing billing.trial_duration_days later does not move a running window', async () => {
      await settings.upsertByKey(SettingKey.TRIAL_DURATION_DAYS, 30);
      try {
        expect(
          new Date((await windowOf(a.tenantId)).trial_ends_at!).getTime(),
        ).toBe(new Date(original.trial_ends_at!).getTime());
        // …but a clinic approved from now on gets the new length.
        await setMode(false);
        const c = await createOwnerFixture(e2e, 'trial-c');
        cleanup.push(c.tenantId);
        await stamp(c.tenantId);
        expect(Number((await windowOf(c.tenantId)).span_s)).toBe(30 * DAY_S);
      } finally {
        await settings.upsertByKey(SettingKey.TRIAL_DURATION_DAYS, 14);
        await setMode(true);
      }
    });
  });

  // ═════════════════ 3. Expiry boundary and after the trial ════════════════ //

  describe('the trial expiry boundary (PAID mode)', () => {
    let o: OwnerFixture;

    beforeAll(async () => {
      await setMode(true);
      o = await createOwnerFixture(e2e, 'trial-edge');
      cleanup.push(o.tenantId);
    });

    const setEnds = (expr: string) =>
      sql(
        `UPDATE tenants SET trial_started_at = clock_timestamp() - interval '14 days',
                            trial_ends_at = ${expr} WHERE id = $1`,
        [o.tenantId],
      );

    it('one second before the end → granted', async () => {
      await setEnds(`clock_timestamp() + interval '60 seconds'`);
      expect((await decide(o.tenantId)).allowed).toBe(true);
    });

    it('at/after the end → denied (exclusive boundary)', async () => {
      await setEnds(`clock_timestamp()`);
      expect((await decide(o.tenantId)).allowed).toBe(false);
      await setEnds(`clock_timestamp() - interval '1 millisecond'`);
      expect((await decide(o.tenantId)).allowed).toBe(false);
      await crm(o.token).expect(403);
    });

    it('a genuine wall-clock expiry with the row untouched: granted, then denied', async () => {
      await setEnds(`clock_timestamp() + interval '1500 milliseconds'`);
      expect((await decide(o.tenantId)).allowed).toBe(true);
      await crm(o.token).expect(200);
      await new Promise((r) => setTimeout(r, 2_000));
      expect((await decide(o.tenantId)).allowed).toBe(false);
      await crm(o.token).expect(403);
      expect(await access.isEnforced(o.tenantId)).toBe(true); // fails closed again
    });

    it('a spent trial is never reactivated by switching modes', async () => {
      await setMode(false);
      await setMode(true);
      expect((await decide(o.tenantId)).allowed).toBe(false);
    });

    it('a spent clinic trial blocks a second trial of a plan — TRIAL_USED', async () => {
      await request(e2e.app.getHttpServer())
        .get(`${API}/subscriptions/trial-eligibility`)
        .set(...authHeader(o.token))
        .expect(200)
        .expect((res) => {
          const body = res.body.data ?? res.body;
          expect(body).toMatchObject({ eligible: false, reason: 'TRIAL_USED' });
        });
      expect(await subs.trialBlockReason(o.tenantId)).toBe('TRIAL_USED');
    });
  });

  // ═══════════════ 4. Paid subscription after / during the trial ══════════ //

  describe('with a paid subscription', () => {
    let p: SubscribedOwnerFixture;

    beforeAll(async () => {
      await setMode(true);
      p = await createSubscribedOwnerFixture(e2e, 'trial-paid');
    });
    afterAll(async () => {
      await cleanupSubscriptionFixture(e2e, p.tenantId, p.planId);
    });

    it('Expired trial + ACTIVE subscription → the purchased plan, plan-enforced', async () => {
      await sql(
        `UPDATE tenants SET trial_started_at = clock_timestamp() - interval '20 days',
                            trial_ends_at = clock_timestamp() - interval '6 days' WHERE id = $1`,
        [p.tenantId],
      );
      const d = await decide(p.tenantId);
      expect(d).toMatchObject({
        allowed: true,
        source: AccessSource.ACTIVE_SUBSCRIPTION,
        quotaPolicy: QuotaPolicy.PLAN_ENFORCED,
        subscriptionId: p.subscriptionId,
      });
    });

    it('Running trial + ACTIVE subscription → the trial ranks first until it ends', async () => {
      await sql(
        `UPDATE tenants SET trial_ends_at = clock_timestamp() + interval '2 days' WHERE id = $1`,
        [p.tenantId],
      );
      expect((await decide(p.tenantId)).source).toBe(AccessSource.TENANT_TRIAL);
    });

    it('Running trial + subscription stuck in PENDING_PAYMENT (payment pending/failed) → still granted', async () => {
      await sql(
        `UPDATE subscriptions SET status = 'PENDING_PAYMENT' WHERE id = $1`,
        [p.subscriptionId],
      );
      expect((await decide(p.tenantId)).allowed).toBe(true);
      // …and once the trial ends, the unpaid subscription grants nothing.
      await sql(
        `UPDATE tenants SET trial_ends_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
        [p.tenantId],
      );
      expect((await decide(p.tenantId)).allowed).toBe(false);
      await sql(`UPDATE subscriptions SET status = 'ACTIVE' WHERE id = $1`, [
        p.subscriptionId,
      ]);
    });
  });

  // ═══ 4b. BAO-04 / D-3 / D-4: an abandoned pre-approval checkout ═══ //

  describe('an abandoned pre-approval checkout (BAO-04)', () => {
    let planId: string;

    beforeAll(async () => {
      await setMode(true);
      [{ id: planId }] = await sql<{ id: string }>(
        `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
         VALUES ($1, 99, 'MONTHLY', true, false) RETURNING id`,
        [`bao04-plan-${randomUUID().slice(0, 8)}`],
      );
    });
    afterAll(async () => {
      await sql(
        `DELETE FROM subscription_invoices WHERE subscription_id IN
           (SELECT id::text FROM subscriptions WHERE "planId" = $1)`,
        [planId],
      );
      await sql(`DELETE FROM subscriptions WHERE "planId" = $1`, [planId]);
      await sql(`DELETE FROM subscription_plans WHERE id = $1`, [planId]);
    });

    const pay = (token: string, body: Record<string, unknown>) =>
      request(e2e.app.getHttpServer())
        .post(`${API}/subscriptions`)
        .set(...authHeader(token))
        .send(body);

    /** A subscription row as a clinic's abandoned checkout leaves it. */
    const seedRow = async (
      tenantId: string,
      status: string,
      invoiceStatus?: string,
    ) => {
      const [row] = await sql<{ id: string }>(
        `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at, auto_renew)
         VALUES ($1, $2, $3, now(), now() + interval '30 days', true) RETURNING id`,
        [tenantId, planId, status],
      );
      if (invoiceStatus) {
        await sql(
          `INSERT INTO subscription_invoices
             (subscription_id, tenant_id, amount, currency, status, period_start, period_end)
           VALUES ($1, $2, 99, 'SAR', $3, now(), now() + interval '30 days')`,
          [row.id, tenantId, invoiceStatus],
        );
      }
      return row.id;
    };

    it('D-3: a clinic awaiting approval cannot buy a plan — 409, no row, no invoice', async () => {
      const reg = await register('bao04-block');
      const res = await pay(reg.token, { planId }).expect(409);
      expect(JSON.stringify(res.body)).toMatch(/has to be approved/i);
      expect(await subscriptionCount(reg.tenantId)).toBe(0);
      const invoices = await sql(
        `SELECT 1 FROM subscription_invoices WHERE tenant_id = $1`,
        [reg.tenantId],
      );
      expect(invoices).toHaveLength(0);
      expect((await windowOf(reg.tenantId)).trial_started_at).toBeNull();
    });

    it('after approval the same clinic gets its trial AND can buy a plan', async () => {
      const reg = await register('bao04-after');
      await pay(reg.token, { planId }).expect(409);
      await approve(reg.tenantId);
      expect(Number((await windowOf(reg.tenantId)).span_s)).toBe(14 * DAY_S);
      const res = await pay(reg.token, { planId });
      expect([200, 201]).toContain(res.status);
      expect(await subscriptionCount(reg.tenantId)).toBe(1);
      // The trial it was given is untouched by the purchase.
      expect(Number((await windowOf(reg.tenantId)).span_s)).toBe(14 * DAY_S);
    });

    it('an unpaid CANCELLED checkout left from before the fix no longer forfeits the trial', async () => {
      const id = await platformCreate();
      await seedRow(id, 'CANCELLED');
      await approve(id);
      expect(Number((await windowOf(id)).span_s)).toBe(14 * DAY_S);
      expect((await decide(id)).source).toBe(AccessSource.TENANT_TRIAL);
    });

    it('…and so does a checkout still waiting for payment (PENDING_PAYMENT)', async () => {
      const id = await platformCreate();
      await seedRow(id, 'PENDING_PAYMENT', 'OPEN');
      await approve(id);
      expect(Number((await windowOf(id)).span_s)).toBe(14 * DAY_S);
    });

    it('a CANCELLED subscription that captured money (PAID / REFUNDED invoice) still counts: no trial', async () => {
      for (const invoiceStatus of ['PAID', 'REFUNDED']) {
        const id = await platformCreate();
        await seedRow(id, 'CANCELLED', invoiceStatus);
        await approve(id);
        expect((await windowOf(id)).trial_started_at).toBeNull();
      }
    });

    it('an ACTIVE / TRIAL row still counts, as before: no trial', async () => {
      for (const status of ['ACTIVE', 'TRIAL', 'PAST_DUE']) {
        const id = await platformCreate();
        await seedRow(id, status);
        await approve(id);
        expect((await windowOf(id)).trial_started_at).toBeNull();
      }
    });

    it('an abandoned row beside a paid one: the paid one wins, no trial', async () => {
      const id = await platformCreate();
      await seedRow(id, 'CANCELLED');
      await seedRow(id, 'ACTIVE');
      await approve(id);
      expect((await windowOf(id)).trial_started_at).toBeNull();
    });
  });

  // ═══ 4c. D-4: restoring the trials already lost ═══ //

  describe('backfill of lost trials (BackfillLostClinicTrials, D-4)', () => {
    it('restores only the still-running remainder, only for abandoned pre-approval checkouts, never duplicating or extending a window; idempotent', async () => {
      await setMode(true);
      const mk = (label: string) => createOwnerFixture(e2e, label);
      const lost = await mk('lt-lost');
      const lostPending = await mk('lt-lostpending');
      const paid = await mk('lt-paid');
      const after = await mk('lt-after');
      const old = await mk('lt-old');
      const kept = await mk('lt-kept');
      const none = await mk('lt-none');
      const all = [lost, lostPending, paid, after, old, kept, none];
      cleanup.push(...all.map((f) => f.tenantId));
      await sql(
        `UPDATE tenants SET trial_started_at = NULL, trial_ends_at = NULL WHERE id = ANY($1)`,
        [all.map((f) => f.tenantId)],
      );
      const approvedAgo = (tenantId: string, ago: string) =>
        sql(
          `INSERT INTO tenant_approval_events ("tenantId", action, acted_by, created_at)
           VALUES ($1, 'APPROVED', 'e2e', clock_timestamp() - $2::interval)`,
          [tenantId, ago],
        );
      for (const f of [lost, lostPending, paid, after, kept, none]) {
        await approvedAgo(f.tenantId, '3 days');
      }
      await approvedAgo(old.tenantId, '40 days');

      const [plan] = await sql<{ id: string }>(
        `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
         VALUES ($1, 99, 'MONTHLY', false, false) RETURNING id`,
        [`lt-plan-${randomUUID().slice(0, 8)}`],
      );
      // created_at is when the row was written: BEFORE approval for the
      // abandoned checkouts, AFTER it for a clinic that cancelled once in use.
      const row = async (
        tenantId: string,
        status: string,
        createdAgo: string,
        invoiceStatus?: string,
      ) => {
        const [r] = await sql<{ id: string }>(
          `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at, created_at)
           VALUES ($1, $2, $3, now() - interval '5 days', now() + interval '25 days',
                   clock_timestamp() - $4::interval) RETURNING id`,
          [tenantId, plan.id, status, createdAgo],
        );
        if (invoiceStatus) {
          await sql(
            `INSERT INTO subscription_invoices
               (subscription_id, tenant_id, amount, currency, status, period_start, period_end)
             VALUES ($1, $2, 99, 'SAR', $3, now() - interval '5 days', now() + interval '25 days')`,
            [r.id, tenantId, invoiceStatus],
          );
        }
      };
      await row(lost.tenantId, 'CANCELLED', '5 days');
      await row(lostPending.tenantId, 'PENDING_PAYMENT', '5 days', 'OPEN');
      await row(paid.tenantId, 'CANCELLED', '5 days', 'PAID');
      await row(after.tenantId, 'CANCELLED', '1 day'); // cancelled AFTER approval
      await row(old.tenantId, 'CANCELLED', '45 days');
      await row(kept.tenantId, 'CANCELLED', '5 days');
      await sql(
        `UPDATE tenants SET trial_started_at = '2026-01-01T00:00:00Z',
                            trial_ends_at = '2026-01-15T00:00:00Z' WHERE id = $1`,
        [kept.tenantId],
      );
      // none: no subscription at all — the earlier backfill's case, not this one.

      const run = async () => {
        const qr = e2e.dataSource.createQueryRunner();
        await qr.connect();
        try {
          await new BackfillLostClinicTrials1730149000000().up(qr);
        } finally {
          await qr.release();
        }
      };
      await run();

      for (const f of [lost, lostPending]) {
        const w = await windowOf(f.tenantId);
        expect(w.trial_started_at).not.toBeNull();
        expect(Number(w.span_s)).toBe(14 * DAY_S); // exactly N x 24h
        const [{ days_ago }] = await sql<{ days_ago: string }>(
          `SELECT round(EXTRACT(EPOCH FROM (clock_timestamp() - trial_started_at)) / 86400)::text AS days_ago
             FROM tenants WHERE id = $1`,
          [f.tenantId],
        );
        expect(days_ago).toBe('3'); // its FIRST approval — the remainder, not a fresh window
        expect((await decide(f.tenantId)).source).toBe(AccessSource.TENANT_TRIAL);
      }
      expect((await windowOf(paid.tenantId)).trial_started_at).toBeNull();
      expect((await windowOf(after.tenantId)).trial_started_at).toBeNull();
      expect((await windowOf(old.tenantId)).trial_started_at).toBeNull(); // window long over
      expect((await windowOf(none.tenantId)).trial_started_at).toBeNull();
      expect(
        new Date((await windowOf(kept.tenantId)).trial_ends_at!).toISOString(),
      ).toBe('2026-01-15T00:00:00.000Z'); // never moved or extended

      const before = await windowOf(lost.tenantId);
      await run(); // idempotent
      const again = await windowOf(lost.tenantId);
      expect(new Date(again.trial_started_at!).getTime()).toBe(
        new Date(before.trial_started_at!).getTime(),
      );

      await sql(
        `DELETE FROM subscription_invoices WHERE subscription_id IN
           (SELECT id::text FROM subscriptions WHERE "planId" = $1)`,
        [plan.id],
      );
      await sql(`DELETE FROM subscriptions WHERE "planId" = $1`, [plan.id]);
      await sql(`DELETE FROM subscription_plans WHERE id = $1`, [plan.id]);
    });
  });

  // ═══════════════════════ 5. The migration backfill ══════════════════════ //

  describe('migration backfill (TenantTrialWindow)', () => {
    it('fills only the still-running first-approval window of subscription-less clinics, DST-exact, idempotently', async () => {
      await setMode(true);
      const tz = dstZoneStartingIn(3);
      const mk = (label: string) => createOwnerFixture(e2e, label);
      const recent = await mk('bf-recent');
      const old = await mk('bf-old');
      const noEvent = await mk('bf-noevent');
      const pending = await mk('bf-pending');
      const hadSub = await mk('bf-hadsub');
      const paidNow = await mk('bf-paid');
      const kept = await mk('bf-kept');
      const all = [recent, old, noEvent, pending, hadSub, paidNow, kept];
      cleanup.push(...all.map((f) => f.tenantId));
      await sql(
        `UPDATE tenants SET trial_started_at = NULL, trial_ends_at = NULL,
                            created_at = (clock_timestamp() - interval '60 days') AT TIME ZONE $2
          WHERE id = ANY($1)`,
        [all.map((f) => f.tenantId), tz],
      );
      await sql(
        `UPDATE tenants SET approval_status = 'PENDING_VERIFICATION', is_active = false WHERE id = $1`,
        [pending.tenantId],
      );

      // Approval events are `timestamp WITHOUT time zone`, written in the
      // session TimeZone — so they are set as wall-clock time in the zone the
      // migration will run in. 3 days ago: inside its 14-day window, which
      // crosses that zone's DST start. 40 days ago: long over.
      const approvedAt = (tenantId: string, ago: string) =>
        sql(
          `INSERT INTO tenant_approval_events ("tenantId", action, acted_by, created_at)
           VALUES ($1, 'APPROVED', 'e2e', (clock_timestamp() - $2::interval) AT TIME ZONE $3)`,
          [tenantId, ago, tz],
        );
      await approvedAt(recent.tenantId, '3 days');
      await approvedAt(recent.tenantId, '1 day'); // a later RE-approval: ignored
      await approvedAt(old.tenantId, '40 days');
      await approvedAt(hadSub.tenantId, '3 days');
      await approvedAt(paidNow.tenantId, '3 days');
      // noEvent: APPROVED with no recorded approval → no reliable start.
      await sql(
        `UPDATE tenants SET trial_started_at = '2026-01-01T00:00:00Z',
                            trial_ends_at = '2026-01-15T00:00:00Z' WHERE id = $1`,
        [kept.tenantId],
      );
      const [plan] = await sql<{ id: string }>(
        `INSERT INTO subscription_plans (name, price, billing_cycle, is_active, is_custom)
         VALUES ($1, 99, 'MONTHLY', false, false) RETURNING id`,
        [`bf-plan-${randomUUID().slice(0, 8)}`],
      );
      // A soft-deleted, cancelled subscription is still history: no window.
      await sql(
        `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at, deleted_at)
         VALUES ($1, $2, 'CANCELLED', now() - interval '3 days', now() - interval '1 day', now())`,
        [hadSub.tenantId, plan.id],
      );
      // A clinic already paying keeps exactly its paid access.
      const [paidSub] = await sql<{ id: string }>(
        `INSERT INTO subscriptions ("tenantId", "planId", status, starts_at, ends_at)
         VALUES ($1, $2, 'ACTIVE', now() - interval '2 days', now() + interval '28 days') RETURNING id`,
        [paidNow.tenantId, plan.id],
      );

      const qr = e2e.dataSource.createQueryRunner();
      await qr.connect();
      try {
        await qr.query(`SELECT set_config('TimeZone', $1, false)`, [tz]);
        const m = new TenantTrialWindow1730146000000();
        await m.up(qr);
        await m.up(qr); // re-run is a no-op
      } finally {
        await qr.query(`RESET TIME ZONE`);
        await qr.release();
      }

      // Recent, no history → the remainder of its FIRST-approval window, nothing fresh.
      const [r] = await sql<{
        abs_s: string;
        wall_s: string;
        days_ago: string;
      }>(
        `SELECT EXTRACT(EPOCH FROM (trial_ends_at - trial_started_at))::text AS abs_s,
                EXTRACT(EPOCH FROM ((trial_ends_at AT TIME ZONE $2) - (trial_started_at AT TIME ZONE $2)))::text AS wall_s,
                round(EXTRACT(EPOCH FROM (clock_timestamp() - trial_started_at)) / 86400)::text AS days_ago
           FROM tenants WHERE id = $1`,
        [recent.tenantId, tz],
      );
      expect(await startsAtFirstApproval(recent.tenantId, tz)).toBe(true);
      expect(r.days_ago).toBe('3'); // the FIRST approval, not the re-approval or registration
      expect(Number(r.abs_s)).toBe(14 * DAY_S); // exact…
      expect(Number(r.wall_s)).toBe(14 * DAY_S + 3600); // …across the DST change
      expect((await decide(recent.tenantId)).source).toBe(
        AccessSource.TENANT_TRIAL,
      );

      // Approved longer ago than its window → left a legacy clinic: no
      // invented window, and its existing "Start free trial" rules untouched.
      expect((await windowOf(old.tenantId)).trial_started_at).toBeNull();
      expect(await subs.trialBlockReason(old.tenantId)).toBeNull();
      // No recorded approval → no reliable start → nothing invented.
      expect((await windowOf(noEvent.tenantId)).trial_started_at).toBeNull();
      // Still pending → nothing now; the application stamps it at approval.
      expect((await windowOf(pending.tenantId)).trial_started_at).toBeNull();
      expect(await subs.trialBlockReason(pending.tenantId)).toBe(
        'AWAITING_APPROVAL',
      );

      // Any subscription history (even soft-deleted / cancelled) → no window,
      // and a paying clinic's subscription is untouched.
      expect((await windowOf(hadSub.tenantId)).trial_started_at).toBeNull();
      expect((await windowOf(paidNow.tenantId)).trial_started_at).toBeNull();
      const [{ status }] = await sql<{ status: string }>(
        `SELECT status FROM subscriptions WHERE id = $1`,
        [paidSub.id],
      );
      expect(status).toBe('ACTIVE');

      // An existing window is never moved.
      const k = await windowOf(kept.tenantId);
      expect(new Date(k.trial_ends_at!).toISOString()).toBe(
        '2026-01-15T00:00:00.000Z',
      );

      await sql(`DELETE FROM subscriptions WHERE "tenantId" = ANY($1)`, [
        [hadSub.tenantId, paidNow.tenantId],
      ]);
      await sql(`DELETE FROM subscription_plans WHERE id = $1`, [plan.id]);
    });
  });
});
