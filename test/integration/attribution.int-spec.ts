/**
 * Spec 022 Phase 12 (US11, T075) against real PostgreSQL — campaign attribution, scenario 16:
 *   a tracking link → a visit → a confirmed booking → the appointment completed → the report.
 *
 * Also: a clinic only links its own doctors and services, a link resolves to the right page, an
 * inactive link counts nothing, a visit for one clinic never credits a booking at another, a
 * re-confirm cannot double count, every report is scoped to its clinic, and the migration's
 * target rule holds.
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { AttributionReportService } from '../../src/modules/attribution/attribution-report.service';
import { AttributionService } from '../../src/modules/attribution/attribution.service';
import { TrackingLinksService } from '../../src/modules/attribution/tracking-links.service';
import { PgFactory, type World } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_ATTRIBUTION ?? 'ziyarati_inttest_attribution';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);
const H = 3_600_000;

let ds: DataSource | null = null;
let factory: PgFactory;
let available = false;

const config = {
  get: (k: string) =>
    ({ ATTRIBUTION_ENABLED: 'true', JWT_ACCESS_SECRET: 'int-secret' })[k],
};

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
      'Attribution integration test skipped (no DB):',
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
const attribution = () => new AttributionService(ds as never, config as never);
const links = () => new TrackingLinksService(ds as never, config as never);
const reports = () => new AttributionReportService(ds as never);

let slugN = 0;
async function clinic(w: World) {
  const tenantId = await w.make('tenants');
  const slug = `attr-${Date.now()}-${slugN++}`;
  await q(
    `UPDATE tenants SET slug = $2, is_active = true, deleted_at = NULL WHERE id = $1`,
    [tenantId, slug],
  );
  const branchId = await w.make('branches', {
    tenantId,
    timezone: 'Asia/Riyadh',
  });
  const staffId = await w.make('staff_profiles', { tenantId });
  await q(`UPDATE staff_profiles SET public_slug = $2 WHERE id = $1`, [
    staffId,
    `${slug}-dr`,
  ]);
  const serviceId = await w.make('services', { tenantId });
  await q(`UPDATE services SET public_slug = $2 WHERE id = $1`, [
    serviceId,
    `${slug}-svc`,
  ]);
  const customerId = await w.make('customers', { tenantId });
  const booking = async (status = 'CONFIRMED', hoursAhead = 24) => {
    const start = new Date(Date.now() + hoursAhead * H);
    return w.make('appointments', {
      tenantId,
      branchId,
      customerId,
      staffId,
      status,
      start_at: start,
      end_at: new Date(start.getTime() + 0.5 * H),
    });
  };
  return { tenantId, slug, staffId, serviceId, booking };
}

type Clinic = Awaited<ReturnType<typeof clinic>>;

async function newLink(c: Clinic, over: Record<string, unknown> = {}) {
  return links().create(c.tenantId, null, {
    targetType: 'CLINIC',
    utmSource: 'instagram',
    utmMedium: 'social',
    utmCampaign: 'ramadan',
    ...over,
  } as never);
}

describe('tracking links (T075)', () => {
  it_(
    'a link is a random 10-character code on the clinic’s own target; foreign ids are 404',
    async () => {
      const a = await clinic(factory.world());
      const b = await clinic(factory.world());
      const doctor = await newLink(a, {
        targetType: 'DOCTOR',
        doctorId: a.staffId,
      });
      expect(doctor.code).toMatch(/^[A-Za-z0-9]{10}$/);
      expect(doctor.url).toBe(`https://book.ziyaratech.com/r/${doctor.code}`);
      expect(doctor.doctor?.id).toBe(a.staffId);
      await expect(
        newLink(a, { targetType: 'DOCTOR', doctorId: b.staffId }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        newLink(a, { targetType: 'SERVICE', serviceId: b.serviceId }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      // The target must match the type.
      await expect(newLink(a, { targetType: 'DOCTOR' })).rejects.toMatchObject({
        code: 'UNPROCESSABLE_ENTITY',
      });
      await expect(
        newLink(a, { targetType: 'CLINIC', serviceId: a.serviceId }),
      ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    },
  );

  it_(
    'only the campaign, content and active flag change; another clinic cannot touch a link',
    async () => {
      const a = await clinic(factory.world());
      const b = await clinic(factory.world());
      const link = await newLink(a);
      const updated = await links().update(a.tenantId, link.id, {
        utmCampaign: 'eid',
        isActive: false,
      });
      expect(updated).toMatchObject({
        utmCampaign: 'eid',
        isActive: false,
        utmSource: 'instagram',
      });
      await expect(
        links().update(b.tenantId, link.id, { isActive: true }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const listed = await links().list(b.tenantId, {});
      expect(listed.total).toBe(0);
    },
  );

  it_(
    'the database refuses a link whose target does not fit its type',
    async () => {
      const a = await clinic(factory.world());
      await expect(
        q(
          `INSERT INTO tracking_links (tenant_id, code, target_type, utm_source, utm_medium, utm_campaign)
         VALUES ($1, 'ZZZZZZZZZZ', 'DOCTOR', 's', 'm', 'c')`,
          [a.tenantId],
        ),
      ).rejects.toThrow(/CHK_tracking_links_target/);
    },
  );
});

describe('a visit and a booking (scenario 16)', () => {
  it_('link → visit → booking → completed → report', async () => {
    const a = await clinic(factory.world());
    const link = await newLink(a, {
      targetType: 'SERVICE',
      serviceId: a.serviceId,
      utmCampaign: 'summer',
    });
    const visit = await attribution().captureVisit(
      { code: link.code },
      'guest-1',
    );
    expect(visit.redirectPath).toBe(
      `/clinics/${a.slug}/services/${a.slug}-svc`,
    );
    expect(visit.cookie).toBeTruthy();

    const appointmentId = await a.booking();
    await attribution().recordBooking(visit.cookie, appointmentId, 'PATIENT');
    await attribution().recordBooking(visit.cookie, appointmentId, 'PATIENT'); // a re-confirm

    const [attr] = await q(
      `SELECT link_id, utm_campaign, booking_surface FROM booking_attributions WHERE appointment_id = $1`,
      [appointmentId],
    );
    expect(attr).toEqual({
      link_id: link.id,
      utm_campaign: 'summer',
      booking_surface: 'PATIENT',
    });
    expect(
      (
        await q(
          `SELECT count(*)::int AS n FROM booking_attributions WHERE appointment_id = $1`,
          [appointmentId],
        )
      )[0].n,
    ).toBe(1);

    let report = await reports().clinicReport(a.tenantId, {
      groupBy: 'campaign',
    });
    expect(report.rows).toEqual([
      expect.objectContaining({
        key: 'summer',
        visits: 1,
        bookings: 1,
        completed: 0,
        conversionRate: 1,
      }),
    ]);

    await q(
      `UPDATE appointments SET status = 'COMPLETED', completed_at = now() WHERE id = $1`,
      [appointmentId],
    );
    report = await reports().clinicReport(a.tenantId, { groupBy: 'campaign' });
    expect(report.rows[0]).toMatchObject({ bookings: 1, completed: 1 });
    expect(report.totals).toMatchObject({
      visits: 1,
      bookings: 1,
      completed: 1,
      conversionRate: 1,
    });

    const byLink = await reports().clinicReport(a.tenantId, {
      groupBy: 'link',
    });
    expect(byLink.rows[0]).toMatchObject({
      key: link.id,
      label: `${link.code} · summer`,
    });
    const byService = await reports().clinicReport(a.tenantId, {
      groupBy: 'service',
    });
    expect(byService.rows[0]).toMatchObject({ key: a.serviceId });
    const counters = (await links().list(a.tenantId, {})).data[0];
    expect(counters).toMatchObject({ visits30: 1, bookings30: 1 });
  });

  it_(
    'an inactive or unknown link counts nothing; a utm visit finds its clinic from the path',
    async () => {
      const a = await clinic(factory.world());
      const link = await newLink(a);
      await links().update(a.tenantId, link.id, { isActive: false });
      const off = await attribution().captureVisit(
        { code: link.code },
        undefined,
      );
      expect(off.cookie).toBeUndefined();
      const unknown = await attribution().captureVisit(
        { code: 'Zz9Zz9Zz9Z' },
        undefined,
      );
      expect(unknown.cookie).toBeUndefined();

      const utm = await attribution().captureVisit(
        {
          utm: { source: 'tiktok', campaign: 'launch' },
          landingPath: `/ar/clinics/${a.slug}`,
        },
        undefined,
      );
      expect(utm.redirectPath).toBe(`/ar/clinics/${a.slug}`);
      const [row] = await q(
        `SELECT tenant_id, link_id FROM attribution_visits WHERE utm_source = 'tiktok' AND landing_path = $1`,
        [`/ar/clinics/${a.slug}`],
      );
      expect(row).toEqual({ tenant_id: a.tenantId, link_id: null });
      const report = await reports().clinicReport(a.tenantId, {
        groupBy: 'source',
      });
      expect(report.rows).toEqual([
        expect.objectContaining({ key: 'tiktok', visits: 1, bookings: 0 }),
      ]);
    },
  );

  it_(
    'a visit for one clinic never credits a booking at another, and a stale cookie counts nothing',
    async () => {
      const a = await clinic(factory.world());
      const b = await clinic(factory.world());
      const link = await newLink(a);
      const visit = await attribution().captureVisit(
        { code: link.code },
        undefined,
      );
      const elsewhere = await b.booking();
      await attribution().recordBooking(visit.cookie, elsewhere, 'PUBLIC');
      expect(
        (
          await q(
            `SELECT 1 FROM booking_attributions WHERE appointment_id = $1`,
            [elsewhere],
          )
        ).length,
      ).toBe(0);

      // 31 days later.
      const old = await attribution().captureVisit(
        { code: link.code },
        undefined,
        new Date(Date.now() - 31 * 86_400_000),
      );
      const mine = await a.booking();
      await attribution().recordBooking(old.cookie, mine, 'PUBLIC');
      expect(
        (
          await q(
            `SELECT 1 FROM booking_attributions WHERE appointment_id = $1`,
            [mine],
          )
        ).length,
      ).toBe(0);
    },
  );

  it_(
    'the clinic report and the platform report never mix clinics or reach a patient',
    async () => {
      const a = await clinic(factory.world());
      const b = await clinic(factory.world());
      for (const c of [a, b]) {
        const link = await newLink(c, { utmCampaign: `camp-${c.slug}` });
        const v = await attribution().captureVisit(
          { code: link.code },
          undefined,
        );
        await attribution().recordBooking(
          v.cookie,
          await c.booking(),
          'PUBLIC',
        );
      }
      const ra = await reports().clinicReport(a.tenantId, {});
      expect(ra.rows.map((r) => r.key)).toEqual([`camp-${a.slug}`]);
      const rb = await reports().clinicReport(b.tenantId, {});
      expect(rb.rows.map((r) => r.key)).toEqual([`camp-${b.slug}`]);

      const platform = await reports().platformReport({});
      const clinics = platform.clinics as Array<{
        tenantId: string;
        bookings: number;
      }>;
      expect(clinics.map((c) => c.tenantId)).toEqual(
        expect.arrayContaining([a.tenantId, b.tenantId]),
      );
      expect(JSON.stringify(platform)).not.toMatch(/customer|phone|patient/i);

      await expect(
        reports().clinicReport(a.tenantId, {
          from: '2026-01-01',
          to: '2027-06-01',
        }),
      ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY' });
    },
  );
});
