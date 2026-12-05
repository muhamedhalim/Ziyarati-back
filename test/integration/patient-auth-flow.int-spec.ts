/**
 * Spec 022, tasks T024–T026 — patient sign-in, linking and phone change against REAL PostgreSQL
 * (migrated from empty) and REAL Redis/Valkey (the OTP Lua script, the phone-change state).
 * Only the SMS edge is faked: it captures the code a real provider would deliver.
 *
 * Skips cleanly when the DB or Redis is unreachable locally; FAILS under CI (CR-13).
 *
 * Run: npx jest --config test/jest-integration.json test/integration/patient-auth-flow.int-spec.ts
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Redis } from 'ioredis';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { ErrorCode } from '../../src/common/errors';
import { Patient } from '../../src/entities/Patients/Patient';
import { PatientSession } from '../../src/entities/Patients/PatientSession';
import { PatientOtpService } from '../../src/modules/patient-auth/otp/patient-otp.service';
import { PatientAuthService } from '../../src/modules/patient-auth/patient-auth.service';
import { PatientLinkingService } from '../../src/modules/patient-auth/patient-linking.service';
import { PatientTokenService } from '../../src/modules/patient-auth/patient-token.service';
import { PhoneChangeService } from '../../src/modules/patient-auth/phone-change.service';
import { checkSmsRecipient } from '../../src/modules/sms/sms-recipient';
import type { SmsService } from '../../src/modules/sms/sms.service';
import type { AppRedisService } from '../../src/queue/app-redis.service';
import type { FixedWindowLimiterService } from '../../src/queue/fixed-window-limiter.service';
import { insertFilled } from './support/row-fixtures';

const TEST_DB =
  process.env.INTEGRATION_TEST_DB_PATIENT_AUTH ??
  'ziyarati_inttest_patient_auth';
const BASE = process.env.DATABASE_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? '';
const adminUrl = BASE.replace(/\/[^/?]+(\?|$)/, '/postgres$1');
const testUrl = BASE.replace(/\/[^/?]+(\?|$)/, `/${TEST_DB}$1`);

let ds: DataSource | null = null;
let redis: Redis | null = null;
let available = false;

beforeAll(async () => {
  if (!BASE || !REDIS_URL) {
    if (process.env.CI)
      throw new Error('DATABASE_URL and REDIS_URL are required in CI');
    return;
  }
  try {
    redis = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
    });
    redis.on('error', () => undefined);
    await redis.connect();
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
      'Patient auth flow integration test skipped:',
      (e as Error).message,
    );
  }
}, 600_000);

afterAll(async () => {
  if (redis) {
    const keys = await redis.keys('*patient:*').catch(() => []);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  }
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

const config = new ConfigService({
  NODE_ENV: 'test',
  PATIENT_OTP_ENABLED: 'true',
  PATIENT_OTP_PEPPER: 'patient-otp-pepper-flow-0123456789abcdef0123',
  PATIENT_JWT_ACCESS_SECRET: 'patient-access-flow-0123456789abcdef0123456',
  PATIENT_JWT_REFRESH_SECRET: 'patient-refresh-flow-0123456789abcdef012345',
});

/** The last code "delivered" to each E.164 number. */
const inbox = new Map<string, string>();

function services() {
  const sms = {
    providerName: 'int',
    checkRecipient: (raw: unknown) => checkSmsRecipient(raw, ['SA']),
    sendTemplate: async (input: {
      to: string;
      variables: { code: string };
    }) => {
      inbox.set(input.to, input.variables.code);
      return { status: 'ACCEPTED' };
    },
  } as unknown as SmsService;
  const limiter = {
    consume: async () => ({ allowed: true, degraded: false, count: 1 }),
  } as unknown as FixedWindowLimiterService;
  const appRedis = { application: redis } as unknown as AppRedisService;
  const otp = new PatientOtpService(appRedis, limiter, sms, config);
  const tokens = new PatientTokenService(
    new JwtService({}),
    config,
    ds!,
    ds!.getRepository(PatientSession),
  );
  const linking = new PatientLinkingService(ds!);
  const auth = new PatientAuthService(
    otp,
    tokens,
    linking,
    config,
    ds!,
    ds!.getRepository(Patient),
  );
  const phoneChange = new PhoneChangeService(
    appRedis,
    otp,
    tokens,
    linking,
    ds!.getRepository(Patient),
  );
  return { auth, tokens, phoneChange, linking };
}

let seq = 0;
/** A fresh valid Saudi mobile number in E.164. */
function newPhone(): string {
  seq += 1;
  const tail = String((Date.now() + seq * 7919) % 10_000_000).padStart(7, '0');
  return `+96650${tail}`;
}

async function clearCooldowns() {
  const keys = await redis!.keys('*patient:otp:cool:*');
  if (keys.length) await redis!.del(...keys);
}

const ctx = { client: '203.0.113.7', userAgent: 'jest' };

async function signIn(
  auth: PatientAuthService,
  spelling: string,
  e164: string,
) {
  await clearCooldowns();
  const issued = await auth.requestLoginCode(spelling, 'en', ctx);
  return auth.verifyLoginCode(issued.challengeId, inbox.get(e164)!, ctx);
}

async function clinicWithCustomers(
  customers: Array<{ phone: string; name: string }>,
): Promise<{ tenantId: string; ids: string[] }> {
  const tenantId = await insertFilled(q, 'tenants', {});
  const ids: string[] = [];
  for (const c of customers) {
    ids.push(
      await insertFilled(q, 'customers', {
        tenantId,
        phone: c.phone,
        full_name: c.name,
      }),
    );
  }
  return { tenantId, ids };
}

const links = (patientId: string) =>
  q(
    `SELECT "customerId", relationship, link_source, revoked_at FROM patient_customer_links WHERE patient_id = $1`,
    [patientId],
  ) as Promise<
    Array<{
      customerId: string;
      relationship: string;
      link_source: string;
      revoked_at: Date | null;
    }>
  >;

describe('patient sign-in (T024)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it_(
    'creates the account on first verification and reuses it for every spelling',
    async () => {
      const { auth, tokens } = services();
      const e164 = newPhone();
      const national = `0${e164.slice(4)}`;
      const first = await signIn(auth, national, e164);
      expect(first.body.patient.isNew).toBe(true);
      expect(first.body.patient.phoneMasked).toMatch(/^\+9665\*+\d{2}$/);
      expect(await tokens.verifyAccess(first.session.accessToken)).toEqual({
        id: first.body.patient.id,
        sid: first.session.sid,
      });

      for (const spelling of [
        e164,
        `00${e164.slice(1)}`,
        `${e164.slice(0, 4)} ${e164.slice(4, 6)} ${e164.slice(6)}`,
      ]) {
        const again = await signIn(auth, spelling, e164);
        expect(again.body.patient).toMatchObject({
          id: first.body.patient.id,
          isNew: false,
        });
      }
      const [{ n }] = await q(
        `SELECT count(*)::int AS n FROM patients WHERE phone_e164 = $1`,
        [e164],
      );
      expect(n).toBe(1);
      const [row] = await q(
        `SELECT phone_verified_at, last_login_at, status FROM patients WHERE phone_e164 = $1`,
        [e164],
      );
      expect(row.phone_verified_at).toBeInstanceOf(Date);
      expect(row.status).toBe('ACTIVE');
    },
  );

  it_(
    'two simultaneous first sign-ins of one number create exactly one account',
    async () => {
      const { auth } = services();
      const e164 = newPhone();
      // Two challenges for the same number (different purposes cannot be used; clear the
      // cooldown between the two requests instead).
      const a = await auth.requestLoginCode(e164, 'en', ctx);
      const codeA = inbox.get(e164)!;
      await clearCooldowns();
      const b = await auth.requestLoginCode(e164, 'en', ctx);
      const codeB = inbox.get(e164)!;
      const [ra, rb] = await Promise.all([
        auth.verifyLoginCode(a.challengeId, codeA, ctx),
        auth.verifyLoginCode(b.challengeId, codeB, ctx),
      ]);
      expect(ra.body.patient.id).toBe(rb.body.patient.id);
      expect(
        [ra.body.patient.isNew, rb.body.patient.isNew].filter(Boolean),
      ).toHaveLength(1);
    },
  );

  it_('a wrong code never signs in and never creates an account', async () => {
    const { auth } = services();
    const e164 = newPhone();
    await clearCooldowns();
    const issued = await auth.requestLoginCode(e164, 'en', ctx);
    const wrong = inbox.get(e164) === '000000' ? '111111' : '000000';
    await expect(
      auth.verifyLoginCode(issued.challengeId, wrong, ctx),
    ).rejects.toMatchObject({ code: ErrorCode.OTP_INVALID });
    const [{ n }] = await q(
      `SELECT count(*)::int AS n FROM patients WHERE phone_e164 = $1`,
      [e164],
    );
    expect(n).toBe(0);
  });

  it_(
    'refresh rotates; logout by refresh cookie ends the session',
    async () => {
      const { auth, tokens } = services();
      const e164 = newPhone();
      const { session, body } = await signIn(auth, e164, e164);
      const rotated = await auth.refresh(session.refreshToken, ctx);
      expect(rotated.sid).toBe(session.sid);
      await auth.logout(rotated.refreshToken, undefined);
      expect(await tokens.isSessionLive(body.patient.id, session.sid)).toBe(
        false,
      );
      await expect(
        auth.refresh(rotated.refreshToken, ctx),
      ).rejects.toMatchObject({ code: ErrorCode.SESSION_REVOKED });
    },
  );

  it_('logout-all ends every session of the patient only', async () => {
    const { auth, tokens } = services();
    const e164 = newPhone();
    const s1 = await signIn(auth, e164, e164);
    const s2 = await signIn(auth, e164, e164);
    const other = newPhone();
    const s3 = await signIn(auth, other, other);
    await auth.logoutAll(s1.body.patient.id);
    expect(await tokens.isSessionLive(s1.body.patient.id, s1.session.sid)).toBe(
      false,
    );
    expect(await tokens.isSessionLive(s2.body.patient.id, s2.session.sid)).toBe(
      false,
    );
    expect(await tokens.isSessionLive(s3.body.patient.id, s3.session.sid)).toBe(
      true,
    );
  });

  it_('GET /patient/me shape never exposes the full number', async () => {
    const { auth } = services();
    const e164 = newPhone();
    const { body } = await signIn(auth, e164, e164);
    const me = await auth.me(body.patient.id);
    expect(me).toMatchObject({
      id: body.patient.id,
      fullName: null,
      email: null,
      hasNationalId: false,
    });
    expect(JSON.stringify(me)).not.toContain(e164.slice(4));
  });

  it_('flag off: every entry point is a 404', async () => {
    const off = new ConfigService({ PATIENT_OTP_ENABLED: 'false' });
    const auth = new PatientAuthService(
      {} as never,
      {} as never,
      {} as never,
      off,
      ds!,
      ds!.getRepository(Patient),
    );
    await expect(
      auth.requestLoginCode('0501234567', 'ar', ctx),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await expect(
      auth.verifyLoginCode(randomUUID(), '123456', ctx),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await expect(auth.refresh('x', ctx)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });
});

describe('linking by phone (T025, FR-A012)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it_(
    'links every clinic record of the number in any stored spelling, SELF vs household',
    async () => {
      const { auth } = services();
      const e164 = newPhone();
      const national = `0${e164.slice(4)}`;
      const single = await clinicWithCustomers([
        { phone: national, name: 'Sara Ali' },
      ]);
      const household = await clinicWithCustomers([
        { phone: e164.slice(1), name: 'Sara Ali' },
        { phone: `${e164.slice(0, 4)} ${e164.slice(4)}`, name: 'Omar Ali' },
      ]);
      // Same clinic as `single`, a different number that shares the trailing digits.
      const other = await insertFilled(q, 'customers', {
        tenantId: single.tenantId,
        phone: `0${e164.slice(5)}9`,
        full_name: 'Not Me',
      });

      const first = await signIn(auth, e164, e164);
      const rows = await links(first.body.patient.id);
      const rel = Object.fromEntries(
        rows.map((r) => [r.customerId, r.relationship]),
      );
      expect(rel[single.ids[0]]).toBe('SELF');
      // No name on a brand-new account → the household rows stay unclaimed.
      expect(rel[household.ids[0]]).toBe('SAME_PHONE_UNCLAIMED');
      expect(rel[household.ids[1]]).toBe('SAME_PHONE_UNCLAIMED');
      expect(rel[other]).toBeUndefined();
      expect(rows.every((r) => r.link_source === 'OTP_PHONE_MATCH')).toBe(true);
      const tenants = await q(
        `SELECT DISTINCT "tenantId" FROM patient_customer_links WHERE patient_id = $1`,
        [first.body.patient.id],
      );
      expect(
        tenants.map((t: { tenantId: string }) => t.tenantId).sort(),
      ).toEqual([single.tenantId, household.tenantId].sort());

      // Re-run is a no-op …
      const again = await signIn(auth, e164, e164);
      expect(await links(again.body.patient.id)).toHaveLength(3);

      // … except that a matching name upgrades the household row (never the other one).
      await q(`UPDATE patients SET full_name = 'Sara  Ali' WHERE id = $1`, [
        first.body.patient.id,
      ]);
      await signIn(auth, e164, e164);
      const after = Object.fromEntries(
        (await links(first.body.patient.id)).map((r) => [
          r.customerId,
          r.relationship,
        ]),
      );
      expect(after[household.ids[0]]).toBe('SELF');
      expect(after[household.ids[1]]).toBe('SAME_PHONE_UNCLAIMED');
    },
  );

  it_('a revoked link is never re-created automatically', async () => {
    const { auth } = services();
    const e164 = newPhone();
    const clinic = await clinicWithCustomers([{ phone: e164, name: 'Huda' }]);
    const { body } = await signIn(auth, e164, e164);
    await q(
      `UPDATE patient_customer_links SET revoked_at = now() WHERE patient_id = $1`,
      [body.patient.id],
    );
    await signIn(auth, e164, e164);
    const rows = await links(body.patient.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].customerId).toBe(clinic.ids[0]);
    expect(rows[0].revoked_at).not.toBeNull();
  });

  it_('the lookup uses the phone-digits index', async () => {
    await q(`SET enable_seqscan = off`);
    const plan = (await q(
      `EXPLAIN SELECT c."id" FROM "customers" c
        WHERE regexp_replace(c."phone", '\\D', '', 'g') = ANY($1::text[]) AND c."deleted_at" IS NULL`,
      [['966501234567', '0501234567']],
    )) as Array<{ 'QUERY PLAN': string }>;
    await q(`SET enable_seqscan = on`);
    expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain(
      'IDX_customers_phone_digits',
    );
  });
});

describe('phone change (T026, FR-A011)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  async function changeTo(
    s: ReturnType<typeof services>,
    me: { id: string; sid: string },
    oldE164: string,
    newE164: string,
  ) {
    await clearCooldowns();
    const c1 = await s.phoneChange.start(me, ctx.client);
    const { changeToken } = await s.phoneChange.verifyOld(
      me,
      c1.challengeId,
      inbox.get(oldE164)!,
      ctx.client,
    );
    const c2 = await s.phoneChange.requestNew(
      me,
      changeToken,
      newE164,
      ctx.client,
    );
    return { changeToken, challengeId: c2.challengeId };
  }

  it_(
    'needs both codes, moves the number, keeps this session and ends the others',
    async () => {
      const s = services();
      const oldE164 = newPhone();
      const newE164 = newPhone();
      const clinic = await clinicWithCustomers([
        { phone: newE164, name: 'Under New Number' },
      ]);
      const a = await signIn(s.auth, oldE164, oldE164);
      const b = await signIn(s.auth, oldE164, oldE164);
      const me = { id: a.body.patient.id, sid: a.session.sid };

      const { changeToken, challengeId } = await changeTo(
        s,
        me,
        oldE164,
        newE164,
      );
      const done = await s.phoneChange.verifyNew(
        me,
        changeToken,
        challengeId,
        inbox.get(newE164)!,
        ctx.client,
      );
      expect(done.phoneMasked).toMatch(/^\+9665\*+\d{2}$/);

      const [row] = await q(`SELECT phone_e164 FROM patients WHERE id = $1`, [
        me.id,
      ]);
      expect(row.phone_e164).toBe(newE164);
      expect(await s.tokens.isSessionLive(me.id, a.session.sid)).toBe(true);
      expect(await s.tokens.isSessionLive(me.id, b.session.sid)).toBe(false);
      // Clinic records under the new number are linked; clinic phones are untouched.
      expect((await links(me.id)).map((l) => l.customerId)).toContain(
        clinic.ids[0],
      );
      const [cust] = await q(`SELECT phone FROM customers WHERE id = $1`, [
        clinic.ids[0],
      ]);
      expect(cust.phone).toBe(newE164);
      // The token is single use.
      await expect(
        s.phoneChange.verifyNew(
          me,
          changeToken,
          challengeId,
          inbox.get(newE164)!,
          ctx.client,
        ),
      ).rejects.toMatchObject({ code: ErrorCode.OTP_INVALID });
    },
  );

  it_('skipping the old-number step is refused', async () => {
    const s = services();
    const e164 = newPhone();
    const a = await signIn(s.auth, e164, e164);
    const me = { id: a.body.patient.id, sid: a.session.sid };
    await expect(
      s.phoneChange.requestNew(me, 'A'.repeat(43), newPhone(), ctx.client),
    ).rejects.toMatchObject({ code: ErrorCode.OTP_INVALID });
  });

  it_(
    "a token is bound to its patient and session; the old code must be the account's",
    async () => {
      const s = services();
      const e164 = newPhone();
      const a = await signIn(s.auth, e164, e164);
      const me = { id: a.body.patient.id, sid: a.session.sid };
      await clearCooldowns();
      const c1 = await s.phoneChange.start(me, ctx.client);
      const { changeToken } = await s.phoneChange.verifyOld(
        me,
        c1.challengeId,
        inbox.get(e164)!,
        ctx.client,
      );
      const otherSession = { id: me.id, sid: randomUUID() };
      await expect(
        s.phoneChange.requestNew(
          otherSession,
          changeToken,
          newPhone(),
          ctx.client,
        ),
      ).rejects.toMatchObject({ code: ErrorCode.OTP_INVALID });
    },
  );

  it_(
    'a number held by another account → generic 409, number unchanged',
    async () => {
      const s = services();
      const mine = newPhone();
      const taken = newPhone();
      await signIn(s.auth, taken, taken);
      const a = await signIn(s.auth, mine, mine);
      const me = { id: a.body.patient.id, sid: a.session.sid };
      const { changeToken, challengeId } = await changeTo(s, me, mine, taken);
      await expect(
        s.phoneChange.verifyNew(
          me,
          changeToken,
          challengeId,
          inbox.get(taken)!,
          ctx.client,
        ),
      ).rejects.toMatchObject({ code: ErrorCode.PHONE_CHANGE_UNAVAILABLE });
      const [row] = await q(`SELECT phone_e164 FROM patients WHERE id = $1`, [
        me.id,
      ]);
      expect(row.phone_e164).toBe(mine);
    },
  );
});
