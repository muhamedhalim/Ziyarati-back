/**
 * Spec 022 Phase 6 (US2) against real PostgreSQL — the two pieces of new SQL:
 *   - T040 `AvailabilityService.pickStaffForWindow`: the per-doctor load count on the branch-local
 *     day (occupying statuses only, deleted rows ignored, the enum compared as text);
 *   - T041 `PatientLinkingService.linkSelfBooking`: the account link written after a verified
 *     booking (idempotent, upgrades SAME_PHONE_UNCLAIMED, never touches DEPENDENT).
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../src/common/errors';
import { AvailabilityService } from '../../src/modules/scheduling/availability.service';
import { PatientLinkingService } from '../../src/modules/patient-auth/patient-linking.service';
import { PgFactory, type World } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_BOOKING_V2 ?? 'ziyarati_inttest_booking_v2';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource | null = null;
let factory: PgFactory;
let available = false;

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
      'Booking v2 integration test skipped (no DB):',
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

describe('any available doctor — doctor load on the branch-local day (T040)', () => {
  it_(
    'orders doctors by occupying appointments that local day, then id',
    async () => {
      const w: World = factory.world();
      const tenantId = await w.make('tenants');
      const branchId = await w.make('branches', { timezone: 'Asia/Riyadh' });
      const customerId = await w.make('customers');
      const [a, b, c] = (
        await Promise.all([
          w.make('staff_profiles'),
          w.make('staff_profiles'),
          w.make('staff_profiles'),
        ])
      ).sort();

      const appt = (
        staffId: string,
        startIso: string,
        status: string,
        deleted = false,
      ) =>
        w.make('appointments', {
          tenantId,
          branchId,
          customerId,
          staffId,
          start_at: new Date(startIso),
          end_at: new Date(new Date(startIso).getTime() + 30 * 60_000),
          status,
          deleted_at: deleted ? new Date() : null,
        });

      // The local day is 1 Sept in Riyadh: 2026-08-31T21:00Z … 2026-09-01T21:00Z.
      await appt(a, '2026-09-01T06:00:00.000Z', 'CONFIRMED');
      await appt(a, '2026-09-01T08:00:00.000Z', 'PENDING_PAYMENT');
      await appt(b, '2026-09-01T06:00:00.000Z', 'CONFIRMED');
      // None of these count for 1 Sept local:
      await appt(c, '2026-09-01T09:00:00.000Z', 'CANCELLED');
      await appt(c, '2026-09-01T10:00:00.000Z', 'NO_SHOW');
      await appt(c, '2026-09-01T11:00:00.000Z', 'CONFIRMED', true);
      await appt(c, '2026-09-01T21:30:00.000Z', 'CONFIRMED'); // 2 Sept 00:30 local
      await appt(c, '2026-08-31T20:30:00.000Z', 'CONFIRMED'); // 31 Aug 23:30 local

      const service = new AvailabilityService(
        ds!.getRepository('Appointment') as never,
        {} as never,
        { getBranch: async () => ({ timezone: 'Asia/Riyadh' }) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      // assertBookable refuses everyone, so every candidate is tried, in load order.
      const tried: string[] = [];
      jest
        .spyOn(service, 'assertBookable')
        .mockImplementation(async (_t, _b, staffId) => {
          tried.push(staffId);
          throw new AppError(ErrorCode.STAFF_NOT_AVAILABLE);
        });

      const picked = await service.pickStaffForWindow(
        tenantId,
        branchId,
        [a, b, c],
        new Date('2026-09-01T12:00:00.000Z'),
        new Date('2026-09-01T12:30:00.000Z'),
      );
      expect(picked).toBeNull();
      // c: 0 counted, b: 1, a: 2.
      expect(tried).toEqual([c, b, a]);
    },
  );
});

describe('verified booking — account link (T041)', () => {
  async function patient(): Promise<string> {
    const [row] = await q(
      `INSERT INTO patients (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id`,
      [`+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`],
    );
    return row.id as string;
  }
  const links = (patientId: string) =>
    q(
      `SELECT "customerId", relationship, link_source FROM patient_customer_links
        WHERE patient_id = $1 AND revoked_at IS NULL ORDER BY "customerId"`,
      [patientId],
    );

  it_('writes one SELF/PORTAL_BOOKING link, idempotently', async () => {
    const w = factory.world();
    const tenantId = await w.make('tenants');
    const customerId = await w.make('customers');
    const patientId = await patient();
    const linking = new PatientLinkingService(ds!);

    await linking.linkSelfBooking({ patientId, tenantId, customerId });
    await linking.linkSelfBooking({ patientId, tenantId, customerId });

    expect(await links(patientId)).toEqual([
      { customerId, relationship: 'SELF', link_source: 'PORTAL_BOOKING' },
    ]);
  });

  it_(
    'upgrades a household SAME_PHONE_UNCLAIMED link and never touches a DEPENDENT one',
    async () => {
      const w = factory.world();
      const tenantId = await w.make('tenants');
      const own = await w.make('customers');
      const child = await w.make('customers');
      const patientId = await patient();
      const dependentId = await w.make('patient_dependents', {
        patient_id: patientId,
        relationship: 'SON',
        nationality_code: null,
        national_id_type: null,
      });
      await q(
        `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source, dependent_id)
       VALUES ($1, $2, $3, 'SAME_PHONE_UNCLAIMED', 'OTP_PHONE_MATCH', NULL),
              ($1, $2, $4, 'DEPENDENT', 'PORTAL_BOOKING', $5)`,
        [patientId, tenantId, own, child, dependentId],
      );
      const linking = new PatientLinkingService(ds!);

      await linking.linkSelfBooking({ patientId, tenantId, customerId: own });
      await linking.linkSelfBooking({ patientId, tenantId, customerId: child });

      const byCustomer = Object.fromEntries(
        (await links(patientId)).map(
          (l: { customerId: string; relationship: string }) => [
            l.customerId,
            l.relationship,
          ],
        ),
      );
      expect(byCustomer).toEqual({ [own]: 'SELF', [child]: 'DEPENDENT' });
    },
  );
});
