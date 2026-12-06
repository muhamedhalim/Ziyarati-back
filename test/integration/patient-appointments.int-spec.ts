/**
 * Spec 022 Phase 7 (US3, T050/T051) against real PostgreSQL — the portal's own SQL:
 *   - the link-scoped appointment list (upcoming / past split, order, keyset paging, services,
 *     dependant name, revoked links and other patients excluded — scenarios 6 and 17);
 *   - claiming a household-number appointment (serialised: one SELF record per clinic).
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../src/common/errors';
import { Appointment } from '../../src/entities/Calendar&Appointments/Appointment';
import { PatientAppointmentsService } from '../../src/modules/patient-portal/patient-appointments.service';
import { PgFactory, type World } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PATIENT_APPTS ??
  'ziyarati_inttest_patient_appts';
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
      'Patient appointments integration test skipped (no DB):',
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

function service(): PatientAppointmentsService {
  const allow = { describeCancelEligibility: async () => ({ allowed: true }) };
  const allowR = {
    describeRescheduleEligibility: async () => ({ allowed: true }),
  };
  return new PatientAppointmentsService(
    ds!,
    ds!.getRepository(Appointment),
    allow as never,
    allowR as never,
    {
      findActiveForAppointment: async () => [],
      payUrlFor: () => undefined,
    } as never,
    {
      get: (k: string) => (k === 'PATIENT_PORTAL_ENABLED' ? 'true' : undefined),
    } as never,
    { resolve: async () => ({ allowed: true }) } as never,
  );
}

async function patient(): Promise<string> {
  const [row] = await q(
    `INSERT INTO patients (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id`,
    [`+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`],
  );
  return row.id as string;
}

async function link(
  patientId: string,
  tenantId: string,
  customerId: string,
  relationship: string,
  extra: { dependentId?: string; revoked?: boolean } = {},
): Promise<string> {
  const [row] = await q(
    `INSERT INTO patient_customer_links
       (patient_id, "tenantId", "customerId", relationship, link_source, dependent_id, revoked_at)
     VALUES ($1, $2, $3, $4, 'OTP_PHONE_MATCH', $5, $6) RETURNING id`,
    [
      patientId,
      tenantId,
      customerId,
      relationship,
      extra.dependentId ?? null,
      extra.revoked ? new Date() : null,
    ],
  );
  return row.id as string;
}

const H = 3600_000;

describe('my appointments — link-scoped reads (T050)', () => {
  it_(
    "splits upcoming and past, orders, pages, and shows only this patient's live links",
    async () => {
      const w: World = factory.world();
      const tenantId = await w.make('tenants');
      const branchId = await w.make('branches', { timezone: 'Asia/Riyadh' });
      const staffId = await w.make('staff_profiles');
      const serviceId = await w.make('services', { name: 'Cleaning' });
      const mine = await w.make('customers');
      const revoked = await w.make('customers');
      const someoneElse = await w.make('customers');
      const me = await patient();
      const other = await patient();
      await link(me, tenantId, mine, 'SELF');
      await link(me, tenantId, revoked, 'SELF', { revoked: true });
      await link(other, tenantId, someoneElse, 'SELF');

      const appt = async (
        customerId: string,
        startOffsetH: number,
        status = 'CONFIRMED',
      ) => {
        const start = new Date(Date.now() + startOffsetH * H);
        const id = await w.make('appointments', {
          tenantId,
          branchId,
          customerId,
          staffId,
          status,
          start_at: start,
          end_at: new Date(start.getTime() + 0.5 * H),
        });
        await w.make('appointment_services', {
          appointmentId: id,
          serviceId,
          tenantId,
        });
        return id;
      };
      const soon = await appt(mine, 24);
      const later = await appt(mine, 48);
      const cancelledFuture = await appt(mine, 72, 'CANCELLED');
      const lastWeek = await appt(mine, -24 * 7, 'COMPLETED');
      const hiddenRevoked = await appt(revoked, 30);
      const hiddenOther = await appt(someoneElse, 31);

      const svc = service();
      const ME = { id: me, sid: 's' };
      const page1 = await svc.list(ME, { scope: 'upcoming', limit: 1 });
      expect(page1.items.map((i) => i.id)).toEqual([soon]);
      expect(page1.items[0].services).toEqual([{ name: 'Cleaning' }]);
      expect(page1.items[0].timezone).toBe('Asia/Riyadh');
      const page2 = await svc.list(ME, {
        scope: 'upcoming',
        limit: 1,
        cursor: page1.nextCursor!,
      });
      expect(page2.items.map((i) => i.id)).toEqual([later]);
      expect(page2.nextCursor).toBeNull();

      const past = await svc.list(ME, { scope: 'past' });
      // Newest first; a cancelled future appointment counts as past.
      expect(past.items.map((i) => i.id)).toEqual([cancelledFuture, lastWeek]);
      expect(past.items.map((i) => i.blockedReason)).toEqual([
        'TERMINAL_STATE',
        'TERMINAL_STATE',
      ]);

      for (const id of [hiddenRevoked, hiddenOther]) {
        await expect(svc.get(ME, id)).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
        });
      }
      // The other patient cannot read mine either.
      await expect(
        svc.get({ id: other, sid: 's' }, soon),
      ).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND,
      });
    },
  );

  it_("names the family member for a dependant's appointment", async () => {
    const w = factory.world();
    const tenantId = await w.make('tenants');
    const customerId = await w.make('customers');
    const me = await patient();
    const dependentId = await w.make('patient_dependents', {
      patient_id: me,
      full_name: 'Omar',
      relationship: 'SON',
      nationality_code: null,
      national_id_type: null,
    });
    await link(me, tenantId, customerId, 'DEPENDENT', { dependentId });
    const start = new Date(Date.now() + 24 * H);
    await w.make('appointments', {
      tenantId,
      customerId,
      status: 'CONFIRMED',
      start_at: start,
      end_at: new Date(start.getTime() + H / 2),
    });

    const out = await service().list({ id: me, sid: 's' }, {});
    expect(out.items[0].subject).toEqual({
      type: 'DEPENDENT',
      dependentId,
      name: 'Omar',
    });
  });
});

describe('claiming a household-number appointment (T051)', () => {
  it_(
    'two concurrent SELF claims at one clinic: exactly one wins',
    async () => {
      const w = factory.world();
      const tenantId = await w.make('tenants');
      const c1 = await w.make('customers');
      const c2 = await w.make('customers');
      const me = await patient();
      await link(me, tenantId, c1, 'SAME_PHONE_UNCLAIMED');
      await link(me, tenantId, c2, 'SAME_PHONE_UNCLAIMED');
      const mk = async (customerId: string) => {
        const start = new Date(Date.now() + 24 * H);
        return w.make('appointments', {
          tenantId,
          customerId,
          status: 'CONFIRMED',
          start_at: start,
          end_at: new Date(start.getTime() + H / 2),
        });
      };
      const [a1, a2] = [await mk(c1), await mk(c2)];

      const svc = service();
      const ME = { id: me, sid: 's' };
      const results = await Promise.allSettled([
        svc.claim(ME, a1),
        svc.claim(ME, a2),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find(
        (r) => r.status === 'rejected',
      ) as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'SELF_ALREADY_LINKED' },
      });

      const rows = await q(
        `SELECT relationship, link_source FROM patient_customer_links
        WHERE patient_id = $1 AND revoked_at IS NULL ORDER BY relationship`,
        [me],
      );
      expect(rows).toEqual([
        {
          relationship: 'SAME_PHONE_UNCLAIMED',
          link_source: 'OTP_PHONE_MATCH',
        },
        { relationship: 'SELF', link_source: 'PATIENT_CLAIM' },
      ]);
    },
  );
});
