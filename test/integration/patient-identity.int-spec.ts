/**
 * Spec 022, tasks T020–T022 — patient identity schema and sessions against REAL PostgreSQL:
 * the migration chain from empty, constraints, the cross-clinic phone-digits index, down/up of the
 * five new migrations, and refresh-token rotation / reuse detection in `patient_sessions`.
 *
 * Runs against a throwaway DB created from DATABASE_URL. Skips cleanly if the DB is unreachable
 * locally, but FAILS under CI so a missing database can never read as a pass (CR-13).
 *
 * Run: npx jest --config test/jest-integration.json test/integration/patient-identity.int-spec.ts
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../src/common/errors';
import { PatientSession } from '../../src/entities/Patients/PatientSession';
import { PatientTokenService } from '../../src/modules/patient-auth/patient-token.service';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PATIENT ?? 'ziyarati_inttest_patient';
const BASE = process.env.DATABASE_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

const NEW_MIGRATIONS = [
  'CustomersPhoneDigitsIndex1730190600000',
  'PatientCustomerLinks1730190500000',
  'PatientDependents1730190400000',
  'PatientSessions1730190300000',
  'PatientAccountPhoneIdentity1730190200000',
  'PatientPortalPermissions1730190100000',
];

let ds: DataSource | null = null;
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
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'Patient identity integration test skipped (no DB):',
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

const it_ = (name: string, fn: () => Promise<void>, timeout?: number) =>
  it(
    name,
    async () => {
      if (!available) return;
      await fn();
    },
    timeout,
  );

const q = (sql: string, params: unknown[] = []) => ds!.query(sql, params);

async function expectViolation(sql: string, params: unknown[], code: string) {
  await expect(q(sql, params)).rejects.toMatchObject({
    driverError: expect.objectContaining({ code }),
  });
}

async function insertPatient(phone: string | null): Promise<string> {
  const [row] = await q(
    `INSERT INTO patients (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id`,
    [phone],
  );
  return row.id as string;
}

/** A tenant and a customer, filling whatever NOT NULL columns have no default. */
async function insertTenantAndCustomer(
  phone: string,
): Promise<{ tenantId: string; customerId: string }> {
  const required = async (table: string) =>
    (await q(
      `SELECT column_name, data_type, udt_name FROM information_schema.columns
        WHERE table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`,
      [table],
    )) as Array<{ column_name: string; data_type: string; udt_name: string }>;
  const valueFor = async (c: {
    column_name: string;
    data_type: string;
    udt_name: string;
  }) => {
    if (c.data_type === 'uuid') return randomUUID();
    if (c.data_type === 'boolean') return false;
    if (/int|numeric/.test(c.data_type)) return 0;
    if (/timestamp|date/.test(c.data_type)) return new Date();
    if (c.data_type === 'USER-DEFINED') {
      const [e] = await q(
        `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 LIMIT 1`,
        [c.udt_name],
      );
      return e.enumlabel;
    }
    if (c.data_type === 'jsonb' || c.data_type === 'json') return '{}';
    return `x-${randomUUID().slice(0, 8)}`;
  };
  const insert = async (table: string, fixed: Record<string, unknown>) => {
    const cols = (await required(table)).filter(
      (c) => !(c.column_name in fixed),
    );
    const values: Record<string, unknown> = { ...fixed };
    for (const c of cols) values[c.column_name] = await valueFor(c);
    const names = Object.keys(values);
    const [row] = await q(
      `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')})
       VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(values),
    );
    return row.id as string;
  };
  const tenantId = await insert('tenants', {});
  const customerId = await insert('customers', {
    tenantId,
    phone,
    full_name: 'Sara Test',
  });
  return { tenantId, customerId };
}

describe('patient identity schema (T020, T021)', () => {
  it_(
    'the account columns, constraints and partial unique indexes exist',
    async () => {
      const cols = (await q(
        `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'patients'`,
      )) as Array<{ column_name: string; is_nullable: string }>;
      const by = Object.fromEntries(
        cols.map((c) => [c.column_name, c.is_nullable]),
      );
      for (const c of [
        'phone_e164',
        'phone_verified_at',
        'date_of_birth',
        'gender',
        'nationality_code',
        'national_id',
        'national_id_type',
        'national_id_bidx',
        'preferred_locale',
        'status',
      ]) {
        expect(by[c]).toBeDefined();
      }
      expect(by.email).toBe('YES');
      expect(by.password_hash).toBe('YES');
      const idx = (
        await q(`SELECT indexname FROM pg_indexes WHERE tablename = 'patients'`)
      ).map((r: { indexname: string }) => r.indexname);
      expect(idx).toEqual(
        expect.arrayContaining([
          'UQ_patients_phone_e164_live',
          'UQ_patients_email_live',
        ]),
      );
      expect(idx).not.toContain('IDX_64e2031265399f5690b0beba6a');
    },
  );

  it_(
    'one live account per number; a soft-deleted account frees the number',
    async () => {
      const id = await insertPatient('+966501110001');
      await expectViolation(
        `INSERT INTO patients (phone_e164) VALUES ($1)`,
        ['+966501110001'],
        '23505',
      );
      await q(`UPDATE patients SET deleted_at = now() WHERE id = $1`, [id]);
      await expect(insertPatient('+966501110001')).resolves.toBeDefined();
    },
  );

  it_(
    'refuses a non-E.164 number, an unknown status and a lowercase nationality',
    async () => {
      await expectViolation(
        `INSERT INTO patients (phone_e164) VALUES ('0501234567')`,
        [],
        '23514',
      );
      await expectViolation(
        `INSERT INTO patients (phone_e164, status) VALUES ('+966501110002', 'BANNED')`,
        [],
        '23514',
      );
      await expectViolation(
        `INSERT INTO patients (phone_e164, nationality_code) VALUES ('+966501110003', 'sa')`,
        [],
        '23514',
      );
    },
  );

  it_(
    'email is optional and unique case-insensitively among live accounts',
    async () => {
      await q(
        `INSERT INTO patients (phone_e164, email) VALUES ('+966501110004', 'A@example.com')`,
      );
      await expectViolation(
        `INSERT INTO patients (phone_e164, email) VALUES ('+966501110005', 'a@EXAMPLE.com')`,
        [],
        '23505',
      );
      await q(`INSERT INTO patients (phone_e164) VALUES ('+966501110006')`);
      await q(`INSERT INTO patients (phone_e164) VALUES ('+966501110007')`);
    },
  );

  it_('a Saudi dependent must use a National ID', async () => {
    const pid = await insertPatient('+966501110008');
    await expectViolation(
      `INSERT INTO patient_dependents (patient_id, full_name, relationship, nationality_code, national_id_type)
       VALUES ($1, 'Ali', 'SON', 'SA', 'IQAMA')`,
      [pid],
      '23514',
    );
    await q(
      `INSERT INTO patient_dependents (patient_id, full_name, relationship, nationality_code, national_id_type)
       VALUES ($1, 'Ali', 'SON', 'SA', 'NATIONAL_ID'), ($1, 'Omar', 'SON', 'EG', 'IQAMA')`,
      [pid],
    );
    await expectViolation(
      `INSERT INTO patient_dependents (patient_id, full_name, relationship) VALUES ($1, 'X', 'COUSIN')`,
      [pid],
      '23514',
    );
  });

  it_(
    'links: DEPENDENT needs a dependent, one live link per (patient, customer)',
    async () => {
      const pid = await insertPatient('+966501110009');
      const { tenantId, customerId } =
        await insertTenantAndCustomer('+966501110009');
      await expectViolation(
        `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
       VALUES ($1, $2, $3, 'DEPENDENT', 'PORTAL_BOOKING')`,
        [pid, tenantId, customerId],
        '23514',
      );
      await q(
        `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
       VALUES ($1, $2, $3, 'SELF', 'OTP_PHONE_MATCH')`,
        [pid, tenantId, customerId],
      );
      await expectViolation(
        `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
       VALUES ($1, $2, $3, 'SELF', 'OTP_PHONE_MATCH')`,
        [pid, tenantId, customerId],
        '23505',
      );
      await q(
        `UPDATE patient_customer_links SET revoked_at = now() WHERE patient_id = $1`,
        [pid],
      );
      await q(
        `INSERT INTO patient_customer_links (patient_id, "tenantId", "customerId", relationship, link_source)
       VALUES ($1, $2, $3, 'SELF', 'OTP_PHONE_MATCH')`,
        [pid, tenantId, customerId],
      );
    },
  );

  it_(
    'the cross-clinic digit lookup can use IDX_customers_phone_digits',
    async () => {
      const [idx] = await q(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public."IDX_customers_phone_digits"')`,
      );
      expect(idx?.indisvalid).toBe(true);
      const plan = await ds!.transaction(async (em) => {
        await em.query(`SET LOCAL enable_seqscan = off`);
        return em.query(
          `EXPLAIN SELECT id FROM customers
          WHERE regexp_replace(phone, '\\D', '', 'g') = ANY($1::text[]) AND deleted_at IS NULL`,
          [['966501110009', '0501110009']],
        );
      });
      expect(JSON.stringify(plan)).toContain('IDX_customers_phone_digits');
    },
  );

  it_(
    'the new migrations go down and back up cleanly (by name, newest first)',
    async () => {
      const runner = ds!.createQueryRunner();
      await runner.connect();
      try {
        for (const name of NEW_MIGRATIONS) {
          const m = ds!.migrations.find(
            (x) => (x.name ?? x.constructor.name) === name,
          )!;
          expect(m).toBeDefined();
          const tx = (m as { transaction?: boolean }).transaction !== false;
          if (tx) await runner.startTransaction();
          await m.down(runner);
          await runner.query(`DELETE FROM migrations WHERE name = $1`, [name]);
          if (tx) await runner.commitTransaction();
        }
        expect(
          (await q(`SELECT to_regclass('public.patient_sessions') AS t`))[0].t,
        ).toBeNull();
        // Accounts created above have NULL email: email stays nullable rather than failing.
        const ran = await ds!.runMigrations();
        expect(ran.map((m) => m.name)).toEqual([...NEW_MIGRATIONS].reverse());
        expect(
          (await q(`SELECT to_regclass('public.patient_sessions') AS t`))[0].t,
        ).not.toBeNull();
      } finally {
        await runner.release();
      }
    },
    120_000,
  );
});

describe('PatientTokenService against real PostgreSQL (T022)', () => {
  const cfg = new ConfigService({
    PATIENT_JWT_ACCESS_SECRET: 'patient-access-secret-int-0123456789abcdef0123',
    PATIENT_JWT_REFRESH_SECRET:
      'patient-refresh-secret-int-0123456789abcdef012',
  });
  const svc = () =>
    new PatientTokenService(
      new JwtService({}),
      cfg,
      ds!,
      ds!.getRepository(PatientSession),
    );

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it_(
    'creates a session whose access token verifies and whose refresh token is stored only as a hash',
    async () => {
      const pid = await insertPatient('+966501120001');
      const s = svc();
      const issued = await s.createSession(pid, { deviceInfo: 'jest' });
      await expect(s.verifyAccess(issued.accessToken)).resolves.toEqual({
        id: pid,
        sid: issued.sid,
      });
      const rows = await q(
        `SELECT token_hash FROM patient_sessions WHERE patient_id = $1`,
        [pid],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash).not.toContain(
        issued.refreshToken.split('.')[1],
      );
      expect(PatientTokenService.sidOfRefreshToken(issued.refreshToken)).toBe(
        issued.sid,
      );
      await expect(s.isSessionLive(pid, issued.sid)).resolves.toBe(true);
    },
  );

  it_(
    'rotation issues a new token in the same family; replaying the old one revokes the family',
    async () => {
      const pid = await insertPatient('+966501120002');
      const s = svc();
      const first = await s.createSession(pid);
      const second = await s.rotate(first.refreshToken);
      expect(second.sid).toBe(first.sid);
      expect(second.refreshToken).not.toBe(first.refreshToken);
      await expect(s.rotate(first.refreshToken)).rejects.toMatchObject({
        code: ErrorCode.SESSION_REVOKED,
      });
      // The family is gone: even the newest token no longer works.
      await expect(s.rotate(second.refreshToken)).rejects.toMatchObject({
        code: ErrorCode.SESSION_REVOKED,
      });
      await expect(s.isSessionLive(pid, first.sid)).resolves.toBe(false);
    },
  );

  it_(
    'two concurrent rotations of one token: at most one succeeds',
    async () => {
      const pid = await insertPatient('+966501120003');
      const s = svc();
      const first = await s.createSession(pid);
      const results = await Promise.allSettled([
        s.rotate(first.refreshToken),
        s.rotate(first.refreshToken),
      ]);
      expect(
        results.filter((r) => r.status === 'fulfilled').length,
      ).toBeLessThanOrEqual(1);
    },
  );

  it_(
    'logout revokes one session; logout-all revokes every other one',
    async () => {
      const pid = await insertPatient('+966501120004');
      const s = svc();
      const a = await s.createSession(pid);
      const b = await s.createSession(pid);
      const c = await s.createSession(pid);
      await s.revokeSession(pid, a.sid);
      await expect(s.isSessionLive(pid, a.sid)).resolves.toBe(false);
      await s.revokeAll(pid, 'logout_all', b.sid);
      await expect(s.isSessionLive(pid, b.sid)).resolves.toBe(true);
      await expect(s.isSessionLive(pid, c.sid)).resolves.toBe(false);
      await expect(s.rotate(c.refreshToken)).rejects.toMatchObject({
        code: ErrorCode.SESSION_REVOKED,
      });
    },
  );

  it_('an expired refresh token is refused', async () => {
    const pid = await insertPatient('+966501120005');
    const s = svc();
    const issued = await s.createSession(pid);
    await q(
      `UPDATE patient_sessions SET expires_at = now() - interval '1 second' WHERE family_id = $1`,
      [issued.sid],
    );
    await expect(s.rotate(issued.refreshToken)).rejects.toMatchObject({
      code: ErrorCode.SESSION_REVOKED,
    });
  });

  it_(
    'a refresh token minted under the previous refresh secret still rotates during the window',
    async () => {
      const pid = await insertPatient('+966501120006');
      const old = svc();
      const issued = await old.createSession(pid);
      const rotatedCfg = new ConfigService({
        PATIENT_JWT_ACCESS_SECRET:
          'patient-access-secret-int-0123456789abcdef0123',
        PATIENT_JWT_REFRESH_SECRET:
          'patient-refresh-secret-NEW-0123456789abcdef012',
        PATIENT_JWT_REFRESH_SECRET_PREVIOUS:
          'patient-refresh-secret-int-0123456789abcdef012',
      });
      const rotated = new PatientTokenService(
        new JwtService({}),
        rotatedCfg,
        ds!,
        ds!.getRepository(PatientSession),
      );
      await expect(rotated.rotate(issued.refreshToken)).resolves.toMatchObject({
        sid: issued.sid,
      });
    },
  );
});
