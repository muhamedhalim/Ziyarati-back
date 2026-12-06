/**
 * Spec 022 Phase 8 (US4, T052) against real PostgreSQL:
 *   - a family member's document number is ciphertext in the table (FR-F002) and the cap of ten
 *     holds under parallel adds (FR-F006);
 *   - booking a family member links their clinic record as a DEPENDENT of the account, and the
 *     portal shows only appointments made since that link (FR-F005) — never the record's history;
 *   - a clinic record that is already the patient's own cannot also become a dependant's.
 *
 * Runs only when DATABASE_URL points at a disposable server (it creates and drops its own
 * database); skipped otherwise, required in CI.
 */
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import type { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { FieldCipherRegistry } from '../../src/common/crypto/field-cipher.registry';
import { FieldEncryptionService } from '../../src/common/crypto/field-encryption.service';
import { ErrorCode } from '../../src/common/errors';
import { Appointment } from '../../src/entities/Calendar&Appointments/Appointment';
import { PatientDependent } from '../../src/entities/Patients/PatientDependent';
import { PatientLinkingService } from '../../src/modules/patient-auth/patient-linking.service';
import { DependentsService } from '../../src/modules/patient-portal/dependents.service';
import { PatientAppointmentsService } from '../../src/modules/patient-portal/patient-appointments.service';
import { PgFactory } from './support/pg-factory';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PATIENT_DEPENDENTS ??
  'ziyarati_inttest_patient_dependents';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource | null = null;
let factory: PgFactory;
let available = false;
let fieldCrypto: FieldEncryptionService;

const portalOn = {
  get: (k: string) => (k === 'PATIENT_PORTAL_ENABLED' ? 'true' : undefined),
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

    const cfg: Record<string, string> = {
      FIELD_ENCRYPTION_MODE: 'on',
      FIELD_ENCRYPTION_LOCAL_KEK: randomBytes(32).toString('base64'),
      FIELD_BLIND_INDEX_KEY: randomBytes(32).toString('base64'),
    };
    fieldCrypto = new FieldEncryptionService(
      { get: (k: string) => cfg[k] } as unknown as ConfigService,
      ds,
    );
    await fieldCrypto.onModuleInit(); // the column transformer now encrypts
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'Patient dependents integration test skipped (no DB):',
      (e as Error).message,
    );
  }
}, 600_000);

afterAll(async () => {
  fieldCrypto?.onApplicationShutdown();
  FieldCipherRegistry.clear();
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
const H = 3600_000;

async function patient(): Promise<string> {
  const [row] = await q(
    `INSERT INTO patients (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id`,
    [`+9665${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`],
  );
  return row.id as string;
}

function dependents(): DependentsService {
  return new DependentsService(
    ds!.getRepository(PatientDependent),
    portalOn as never,
    fieldCrypto,
  );
}

function portal(): PatientAppointmentsService {
  return new PatientAppointmentsService(
    ds!,
    ds!.getRepository(Appointment),
    { describeCancelEligibility: async () => ({ allowed: true }) } as never,
    { describeRescheduleEligibility: async () => ({ allowed: true }) } as never,
    {
      findActiveForAppointment: async () => [],
      payUrlFor: () => undefined,
    } as never,
    portalOn as never,
    { resolve: async () => ({ allowed: true }) } as never,
  );
}

const CHILD = {
  fullName: 'Lina Ali',
  dateOfBirth: '2018-02-01',
  gender: 'female' as const,
  relationship: 'DAUGHTER' as const,
  nationalityCode: 'SA',
  documentType: 'NATIONAL_ID' as const,
  documentNumber: '1000000008',
};

describe('family members (T052)', () => {
  it_(
    'stores the document as ciphertext, returns it masked, and reads it back for booking',
    async () => {
      const me = await patient();
      const svc = dependents();
      const created = await svc.create({ id: me, sid: 's' }, CHILD);
      expect(created.documentMasked).toBe('******0008');

      const [raw] = await q(
        `SELECT national_id, national_id_bidx FROM patient_dependents WHERE id = $1`,
        [created.id],
      );
      expect(raw.national_id).toMatch(/^enc:v2:/);
      expect(raw.national_id).not.toContain('1000000008');
      expect(raw.national_id_bidx).toMatch(/^v1\./);

      await expect(svc.bookable(me, created.id)).resolves.toMatchObject({
        nationalId: '1000000008',
        nationalIdType: 'NATIONAL_ID',
      });
      // Another patient: the same 404 as an unknown id.
      const other = await patient();
      await expect(
        svc.get({ id: other, sid: 's' }, created.id),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    },
  );

  it_('the cap of ten holds under parallel adds', async () => {
    const me = await patient();
    const svc = dependents();
    for (let i = 0; i < 8; i += 1) {
      await svc.create(
        { id: me, sid: 's' },
        { ...CHILD, documentType: undefined, documentNumber: undefined },
      );
    }
    const results = await Promise.allSettled(
      [0, 1, 2].map(() =>
        svc.create(
          { id: me, sid: 's' },
          { ...CHILD, documentType: undefined, documentNumber: undefined },
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const [{ n }] = await q(
      `SELECT count(*)::int AS n FROM patient_dependents WHERE patient_id = $1 AND deleted_at IS NULL`,
      [me],
    );
    expect(n).toBe(10);
  });
});

describe('booking a family member — the account link (T052)', () => {
  it_(
    "shows the guardian only the dependant's appointments made since the link",
    async () => {
      const w = factory.world();
      const tenantId = await w.make('tenants');
      const customerId = await w.make('customers', { full_name: 'Lina Ali' });
      const me = await patient();
      const dep = await dependents().create({ id: me, sid: 's' }, CHILD);

      const appt = async (hoursAhead: number) => {
        const start = new Date(Date.now() + hoursAhead * H);
        return w.make('appointments', {
          tenantId,
          customerId,
          status: 'CONFIRMED',
          start_at: start,
          end_at: new Date(start.getTime() + H / 2),
        });
      };
      // Booked at this clinic before the guardian ever booked her (e.g. by the other parent).
      const before = await appt(24);
      await q(
        `UPDATE appointments SET created_at = now() - interval '1 day' WHERE id = $1`,
        [before],
      );

      const linking = new PatientLinkingService(ds!);
      const link = {
        patientId: me,
        tenantId,
        customerId,
        dependentId: dep.id,
      };
      await linking.linkDependentBooking(link);
      // Idempotent for the same dependant.
      await linking.linkDependentBooking(link);
      const ours = await appt(48);

      const out = await portal().list({ id: me, sid: 's' }, {});
      expect(out.items.map((i) => i.id)).toEqual([ours]);
      expect(out.items[0].subject).toEqual({
        type: 'DEPENDENT',
        dependentId: dep.id,
        name: 'Lina Ali',
      });
      await expect(
        portal().get({ id: me, sid: 's' }, before),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

      const rows = await q(
        `SELECT relationship, link_source, dependent_id FROM patient_customer_links
          WHERE patient_id = $1 AND revoked_at IS NULL`,
        [me],
      );
      expect(rows).toEqual([
        {
          relationship: 'DEPENDENT',
          link_source: 'PORTAL_BOOKING',
          dependent_id: dep.id,
        },
      ]);
    },
  );

  it_(
    "converts a household-number link, and refuses a record that is the patient's own",
    async () => {
      const w = factory.world();
      const tenantId = await w.make('tenants');
      const household = await w.make('customers');
      const own = await w.make('customers');
      const me = await patient();
      const dep = await dependents().create({ id: me, sid: 's' }, CHILD);
      await q(
        `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
         VALUES ($1, $2, $3, 'SAME_PHONE_UNCLAIMED', 'OTP_PHONE_MATCH'),
                ($1, $2, $4, 'SELF', 'OTP_PHONE_MATCH')`,
        [me, tenantId, household, own],
      );
      const linking = new PatientLinkingService(ds!);

      await linking.linkDependentBooking({
        patientId: me,
        tenantId,
        customerId: household,
        dependentId: dep.id,
      });
      const [converted] = await q(
        `SELECT relationship, link_source, dependent_id FROM patient_customer_links
          WHERE patient_id = $1 AND "customerId" = $2 AND revoked_at IS NULL`,
        [me, household],
      );
      // Its appointments were already visible on this account: the source (and history) stay.
      expect(converted).toEqual({
        relationship: 'DEPENDENT',
        link_source: 'OTP_PHONE_MATCH',
        dependent_id: dep.id,
      });

      await expect(
        linking.linkDependentBooking({
          patientId: me,
          tenantId,
          customerId: own,
          dependentId: dep.id,
        }),
      ).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        publicContext: { reason: 'DEPENDENT_RECORD_CONFLICT' },
      });
    },
  );
});
