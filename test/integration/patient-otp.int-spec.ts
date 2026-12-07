/**
 * Spec 022, task T014 — the OTP challenge store against a REAL Redis/Valkey: the actual Lua
 * verification script, TTLs, single use, the attempt lock, and concurrent verifications of one
 * challenge (exactly one may succeed).
 *
 * Uses REDIS_URL. Skips cleanly when Redis is unreachable locally, but FAILS under CI so a missing
 * store can never read as a pass (CR-13).
 *
 * Run: npx jest --config test/jest-integration.json test/integration/patient-otp.int-spec.ts
 */
import 'dotenv/config';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';

import { AppError, ErrorCode } from '../../src/common/errors';
import type { AppRedisService } from '../../src/queue/app-redis.service';
import type { FixedWindowLimiterService } from '../../src/queue/fixed-window-limiter.service';
import { checkSmsRecipient } from '../../src/modules/sms/sms-recipient';
import type { SmsService } from '../../src/modules/sms/sms.service';
import { PatientOtpService } from '../../src/modules/patient-auth/otp/patient-otp.service';

const URL = process.env.REDIS_URL ?? '';
const PEPPER = 'patient-otp-pepper-int-0123456789abcdef01234';

let redis: Redis | null = null;
let available = false;

beforeAll(async () => {
  if (!URL) {
    if (process.env.CI)
      throw new Error(
        'REDIS_URL is required for the OTP integration test in CI',
      );
    return;
  }
  try {
    redis = new Redis(URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
    });
    redis.on('error', () => undefined);
    await redis.connect();
    await redis.ping();
    available = true;
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn(
      'OTP integration test skipped (no Redis):',
      (e as Error).message,
    );
    redis?.disconnect();
    redis = null;
  }
});

afterAll(async () => {
  if (redis) {
    const keys = await redis.keys('*patient:otp:*');
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  }
});

function service() {
  const sent: string[] = [];
  const sms = {
    providerName: 'int',
    checkRecipient: (raw: unknown) => checkSmsRecipient(raw, ['SA']),
    sendTemplate: async (input: { variables: { code: string } }) => {
      sent.push(input.variables.code);
      return { status: 'ACCEPTED' };
    },
  } as unknown as SmsService;
  const limiter = {
    consume: async () => ({ allowed: true, degraded: false, count: 1 }),
  } as unknown as FixedWindowLimiterService;
  const config = {
    get: (k: string) => ({ PATIENT_OTP_PEPPER: PEPPER })[k],
  } as unknown as ConfigService;
  const svc = new PatientOtpService(
    { application: redis } as unknown as AppRedisService,
    limiter,
    sms,
    config,
  );
  return { svc, sent };
}

let seq = 0;
/**
 * The operator prefix is fixed at 50: the digits taken from the clock must never choose it, because
 * 52 is unallocated and the service rightly refuses it as invalid.
 */
function uniquePhone(now = Date.now()): string {
  seq += 1;
  return `+96650${String(now % 1e5).padStart(5, '0')}${String(seq % 100).padStart(2, '0')}`;
}

const it_ = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!available) return;
    await fn();
  });

describe('PatientOtpService against real Redis (T014)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('uses test numbers the service accepts at any time of day', () => {
    for (let now = 0; now < 1_000_000; now += 997) {
      const phone = uniquePhone(now);
      expect(checkSmsRecipient(phone, ['SA'])).toMatchObject({
        ok: true,
        e164: phone,
      });
    }
  });

  it_(
    'stores no plaintext code or number and sets a 300-second TTL',
    async () => {
      const { svc, sent } = service();
      const phone = uniquePhone();
      const r = await svc.request({
        phone,
        purpose: 'LOGIN',
        locale: 'en',
        client: 'c1',
      });
      const [key] = await redis!.keys(`*patient:otp:c:${r.challengeId}`);
      const stored = await redis!.hgetall(key);
      expect(Object.keys(stored).sort()).toEqual(['a', 'h', 'p', 'pe', 'ph']);
      const dump = JSON.stringify(stored);
      expect(dump).not.toContain(sent[0]);
      expect(dump).not.toContain(phone.slice(4));
      const ttl = await redis!.ttl(key);
      expect(ttl).toBeGreaterThan(290);
      expect(ttl).toBeLessThanOrEqual(300);
    },
  );

  it_(
    'the real Lua script verifies once and deletes the challenge',
    async () => {
      const { svc, sent } = service();
      const phone = uniquePhone();
      const r = await svc.request({
        phone,
        purpose: 'LOGIN',
        locale: 'en',
        client: 'c2',
      });
      await expect(
        svc.verify({
          challengeId: r.challengeId,
          code: sent[0],
          purpose: 'LOGIN',
          client: 'c2',
        }),
      ).resolves.toEqual({ e164: phone });
      expect(await redis!.keys(`*patient:otp:c:${r.challengeId}`)).toEqual([]);
      await expect(
        svc.verify({
          challengeId: r.challengeId,
          code: sent[0],
          purpose: 'LOGIN',
          client: 'c2',
        }),
      ).rejects.toMatchObject({ code: ErrorCode.OTP_INVALID });
    },
  );

  it_('locks after 5 wrong codes', async () => {
    const { svc, sent } = service();
    const r = await svc.request({
      phone: uniquePhone(),
      purpose: 'LOGIN',
      locale: 'en',
      client: 'c3',
    });
    const wrong = sent[0] === '999999' ? '000000' : '999999';
    const codes: ErrorCode[] = [];
    for (let i = 0; i < 6; i++) {
      await svc
        .verify({
          challengeId: r.challengeId,
          code: i < 5 ? wrong : sent[0],
          purpose: 'LOGIN',
          client: 'c3',
        })
        .catch((e: AppError) => codes.push(e.code));
    }
    expect(codes).toEqual([
      ErrorCode.OTP_INVALID,
      ErrorCode.OTP_INVALID,
      ErrorCode.OTP_INVALID,
      ErrorCode.OTP_INVALID,
      ErrorCode.OTP_LOCKED,
      ErrorCode.OTP_LOCKED,
    ]);
  });

  it_(
    '25 concurrent verifications of one challenge: exactly one succeeds',
    async () => {
      const { svc, sent } = service();
      const r = await svc.request({
        phone: uniquePhone(),
        purpose: 'LOGIN',
        locale: 'en',
        client: 'c4',
      });
      const results = await Promise.allSettled(
        Array.from({ length: 25 }, () =>
          svc.verify({
            challengeId: r.challengeId,
            code: sent[0],
            purpose: 'LOGIN',
            client: 'c4',
          }),
        ),
      );
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      for (const x of results) {
        if (x.status === 'rejected')
          expect((x.reason as AppError).code).toBe(ErrorCode.OTP_INVALID);
      }
    },
  );

  it_('the resend cooldown is enforced by Redis (SET NX EX 60)', async () => {
    const { svc } = service();
    const phone = uniquePhone();
    await svc.request({ phone, purpose: 'LOGIN', locale: 'en', client: 'c5' });
    await expect(
      svc.request({ phone, purpose: 'LOGIN', locale: 'en', client: 'c5' }),
    ).rejects.toMatchObject({ code: ErrorCode.OTP_RATE_LIMITED });
    // A different purpose has its own cooldown.
    await expect(
      svc.request({
        phone,
        purpose: 'PHONE_CHANGE_OLD',
        locale: 'en',
        client: 'c5',
      }),
    ).resolves.toBeDefined();
  });
});
