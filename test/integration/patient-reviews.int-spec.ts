/**
 * Spec 022 Phase 10 (US7, T060–T064) against real PostgreSQL:
 *   - the migration: reviews written before verified reviews existed become HIDDEN and get the
 *     visit's doctor and branch (down → legacy row → up);
 *   - a patient reviews their own completed visit once (scenario 10, 11: the database unique turns a
 *     second attempt into a 409), and only PUBLISHED reviews reach the public pages, with the
 *     author as a first name and an initial;
 *   - a flagged comment waits for a moderator; publish / hide / restore move it, each audited;
 *   - a clinic reports a review once per staff member; withdrawal and account deletion take a
 *     review off the public pages and keep the row.
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { ReviewsVerification1730190900000 } from '../../src/migrations/1730190900000-ReviewsVerification';
import { PATIENT_ACCOUNT_ERASURE_STEPS } from '../../src/modules/data-governance/patient-account-erasure.registry';
import { ReviewModerationService } from '../../src/modules/appointment/review-moderation.service';
import { PlatformAdminAuditService } from '../../src/modules/platform/platform-admin-audit.service';
import { AuditLog } from '../../src/entities/Auth&RBAC/AuditLog';
import { PatientReviewsService } from '../../src/modules/patient-portal/patient-reviews.service';
import { PublicReviewsService } from '../../src/modules/public-discovery/public-reviews.service';
import { PgFactory, type World } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PATIENT_REVIEWS ??
  'ziyarati_inttest_patient_reviews';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);
const H = 3_600_000;

let ds: DataSource | null = null;
let factory: PgFactory;
let available = false;

const flags = {
  get: (k: string) =>
    k === 'PATIENT_PORTAL_ENABLED' || k === 'PUBLIC_REVIEWS_ENABLED'
      ? 'true'
      : undefined,
};
const reviewsAllowed = { resolve: async () => ({ allowed: true }) };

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
    factory = new PgFactory(ds);
    await factory.load();
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'Patient reviews integration test skipped (no DB):',
      (e as Error).message,
    );
  }
}, 600_000);

afterAll(async () => {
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

const q = (sql: string, params: unknown[] = []) => ds!.query(sql, params);
const me = (id: string) => ({ id, sid: 's' });

async function patient(): Promise<string> {
  const phone = `+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const [row] = await q(
    `INSERT INTO patients (phone_e164, phone_verified_at, full_name) VALUES ($1, now(), 'Sara') RETURNING id`,
    [phone],
  );
  return row.id as string;
}

/** An offered clinic with a public doctor, a branch and a patient record of `patientId`. */
async function visit(w: World, patientId: string, slug: string) {
  const tenantId = await w.make('tenants');
  await q(
    `UPDATE tenants SET slug = $2, approval_status = 'APPROVED', is_active = true, deleted_at = NULL WHERE id = $1`,
    [tenantId, slug],
  );
  await q(
    `INSERT INTO tenant_settings (tenant_id, public_booking_enabled) VALUES ($1, true)
     ON CONFLICT (tenant_id) DO UPDATE SET public_booking_enabled = true`,
    [tenantId],
  );
  const branchId = await w.make('branches', {
    tenantId,
    timezone: 'Asia/Riyadh',
  });
  const staffId = await w.make('staff_profiles', { tenantId });
  await q(
    `UPDATE staff_profiles SET public_slug = $2, is_medical_provider = true, professional_title = 'PHYSICIAN', is_available_for_booking = true, deleted_at = NULL WHERE id = $1`,
    [staffId, `${slug}-dr`],
  );
  const customerId = await w.make('customers', {
    tenantId,
    full_name: 'Mohammed Ali Hassan',
  });
  await q(
    `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
     VALUES ($1, $2, $3, 'SELF', 'OTP_PHONE_MATCH')`,
    [patientId, tenantId, customerId],
  );
  const appointment = async (status = 'COMPLETED', hoursAgo = 30) => {
    const start = new Date(Date.now() - hoursAgo * H);
    const id = await w.make('appointments', {
      tenantId,
      branchId,
      customerId,
      staffId,
      status,
      start_at: start,
      end_at: new Date(start.getTime() + 0.5 * H),
    });
    if (status === 'COMPLETED')
      await q(`UPDATE appointments SET completed_at = end_at WHERE id = $1`, [
        id,
      ]);
    return id;
  };
  return { tenantId, branchId, staffId, customerId, appointment };
}

describe('the migration (T060)', () => {
  it_(
    'existing reviews become HIDDEN with the visit’s doctor and branch; new ones default to PUBLISHED',
    async () => {
      const w = factory.world();
      const p = await patient();
      const v = await visit(w, p, `mig-${Date.now()}`);
      const apptId = await v.appointment();
      const migration = new ReviewsVerification1730190900000();
      const runner = ds!.createQueryRunner();
      try {
        await migration.down(runner);
        await q(
          `INSERT INTO customer_reviews ("tenantId", "customerId", appointment_id, rating, comment)
           VALUES ($1, $2, $3, 4, 'legacy')`,
          [v.tenantId, v.customerId, apptId],
        );
        await migration.up(runner);
        await migration.up(runner); // idempotent
      } finally {
        await runner.release();
      }
      const [legacy] = await q(
        `SELECT status, "staffId", "branchId", published_at FROM customer_reviews WHERE appointment_id = $1`,
        [apptId],
      );
      expect(legacy).toEqual({
        status: 'HIDDEN',
        staffId: v.staffId,
        branchId: v.branchId,
        published_at: null,
      });
      const [{ column_default }] = await q(
        `SELECT column_default FROM information_schema.columns WHERE table_name = 'customer_reviews' AND column_name = 'status'`,
      );
      expect(column_default).toContain('PUBLISHED');
    },
  );
});

describe('verified reviews (T061–T063)', () => {
  it_(
    'one review per visit, public only when PUBLISHED, moderated, reported, withdrawn',
    async () => {
      const w = factory.world();
      const slug = `rev-${Date.now()}`;
      const p = await patient();
      const v = await visit(w, p, slug);
      const first = await v.appointment();
      const second = await v.appointment('COMPLETED', 60);
      const booked = await v.appointment('CONFIRMED', -48);

      const reviews = new PatientReviewsService(
        ds!,
        reviewsAllowed as never,
        flags as never,
      );
      const publicReviews = new PublicReviewsService(ds!, flags as never);
      const moderation = new ReviewModerationService(
        ds!,
        new PlatformAdminAuditService(ds!.getRepository(AuditLog)),
      );

      // Scenario 10 — not before the visit is completed.
      await expect(
        reviews.submit(me(p), booked, { clinicRating: 5 }),
      ).rejects.toMatchObject({ statusCode: 422 });

      const clean = await reviews.submit(me(p), first, {
        clinicRating: 5,
        doctorRating: 4,
        comment: 'Very kind and on time.',
      });
      expect(clean.status).toBe('PUBLISHED');
      // Scenario 11 — a second review of the same visit.
      await expect(
        reviews.submit(me(p), first, { clinicRating: 1 }),
      ).rejects.toMatchObject({ statusCode: 409 });

      const held = await reviews.submit(me(p), second, {
        clinicRating: 3,
        comment: 'Book through www.other-clinic.com instead',
      });
      expect(held.status).toBe('PENDING_CHECK');

      const [stored] = await q(
        `SELECT "staffId", "branchId", patient_id, published_at IS NOT NULL AS published FROM customer_reviews WHERE id = $1`,
        [clean.id],
      );
      expect(stored).toEqual({
        staffId: v.staffId,
        branchId: v.branchId,
        patient_id: p,
        published: true,
      });

      let page = await publicReviews.clinicReviews(slug, {});
      expect(page.items).toEqual([
        expect.objectContaining({
          displayName: 'Mohammed H.',
          clinicRating: 5,
          doctorRating: 4,
          verified: true,
        }),
      ]);
      expect(page.summary).toEqual({ average: 5, count: 1 });
      const doctor = await publicReviews.doctorReviews(`${slug}-dr`, {});
      expect(doctor.summary).toEqual({ average: 4, count: 1 });

      // A moderator publishes the held review, then hides it again; both audited.
      const admin = await w.make('users');
      await moderation.decide(held.id, admin, 'publish');
      page = await publicReviews.clinicReviews(slug, {});
      expect(page.summary.count).toBe(2);
      await moderation.decide(
        held.id,
        admin,
        'hide',
        'Advertises another clinic',
      );
      await expect(
        moderation.decide(held.id, admin, 'publish'),
      ).rejects.toMatchObject({
        statusCode: 409,
      });
      const audits = await q(
        `SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at`,
        [held.id],
      );
      expect(audits.map((a: { action: string }) => a.action)).toEqual([
        'platform_admin.review.publish',
        'platform_admin.review.hide',
      ]);
      page = await publicReviews.clinicReviews(slug, {});
      expect(page.summary.count).toBe(1);

      // The clinic reports; the same staff member twice counts once. Another clinic cannot.
      const staffUser = await w.make('users');
      expect(
        await moderation.report(v.tenantId, clean.id, staffUser, 'FAKE'),
      ).toEqual({ reportCount: 1 });
      expect(
        await moderation.report(v.tenantId, clean.id, staffUser, 'OTHER'),
      ).toEqual({ reportCount: 1 });
      const otherClinic = await w.make('tenants');
      await expect(
        moderation.report(otherClinic, clean.id, staffUser, 'FAKE'),
      ).rejects.toMatchObject({ statusCode: 404 });
      const queue = await moderation.list({ tenantId: v.tenantId });
      expect(queue.data.find((r) => r.id === clean.id)).toMatchObject({
        reportCount: 1,
        reportReasons: ['FAKE'],
        verifiedPatient: true,
      });

      // "My reviews" shows both, newest first; withdrawing takes one off the public page.
      const mine = await reviews.listMine(me(p), {});
      expect(mine.items.map((r) => r.id)).toEqual([held.id, clean.id]);
      await reviews.withdraw(me(p), clean.id);
      await reviews.withdraw(me(p), clean.id); // idempotent
      page = await publicReviews.clinicReviews(slug, {});
      expect(page.items).toEqual([]);
      // Still the visit's one review.
      await expect(
        reviews.submit(me(p), first, { clinicRating: 5 }),
      ).rejects.toMatchObject({ statusCode: 409 });
      // Someone else cannot withdraw (or see) it.
      const stranger = await patient();
      await expect(
        reviews.withdraw(me(stranger), held.id),
      ).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(
        reviews.submit(me(stranger), second, { clinicRating: 1 }),
      ).rejects.toMatchObject({ statusCode: 404 });
    },
  );

  it_(
    'deleting the account withdraws its published reviews and unlinks them',
    async () => {
      const w = factory.world();
      const slug = `del-${Date.now()}`;
      const p = await patient();
      const v = await visit(w, p, slug);
      const reviews = new PatientReviewsService(
        ds!,
        reviewsAllowed as never,
        flags as never,
      );
      const { id } = await reviews.submit(me(p), await v.appointment(), {
        clinicRating: 4,
      });

      const step = PATIENT_ACCOUNT_ERASURE_STEPS.find(
        (s) => s.table === 'customer_reviews',
      )!;
      await q(step.sql!, [p]);
      const [row] = await q(
        `SELECT status, patient_id, rating, "customerId" FROM customer_reviews WHERE id = $1`,
        [id],
      );
      expect(row).toEqual({
        status: 'REMOVED_BY_PATIENT',
        patient_id: null,
        rating: 4,
        customerId: v.customerId,
      });
      expect(
        (
          await new PublicReviewsService(ds!, flags as never).clinicReviews(
            slug,
            {},
          )
        ).items,
      ).toEqual([]);
    },
  );
});
