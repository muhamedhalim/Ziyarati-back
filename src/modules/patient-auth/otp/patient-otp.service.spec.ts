import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import { AppError, ErrorCode } from '../../../common/errors';
import type { AppRedisService } from '../../../queue/app-redis.service';
import type { FixedWindowLimiterService } from '../../../queue/fixed-window-limiter.service';
import { checkSmsRecipient } from '../../sms/sms-recipient';
import type { SmsService } from '../../sms/sms.service';
import { codeHmac, openPhone } from './otp.crypto';
import { PatientOtpService } from './patient-otp.service';

const PEPPER = 'patient-otp-pepper-0123456789abcdef0123456789';

/**
 * In-memory stand-in for the Valkey client: strings with TTL, hashes, MULTI, and a JavaScript
 * mirror of OTP_VERIFY_LUA (the real script is exercised against Redis in
 * test/integration/patient-otp.int-spec.ts).
 */
class FakeRedis {
  strings = new Map<string, { v: string; exp: number }>();
  hashes = new Map<string, { h: Record<string, string>; exp: number }>();
  failing = false;

  private live<T extends { exp: number }>(
    m: Map<string, T>,
    k: string,
  ): T | undefined {
    const e = m.get(k);
    if (e && e.exp <= Date.now()) {
      m.delete(k);
      return undefined;
    }
    return e;
  }
  private check() {
    if (this.failing) throw new Error('Connection is closed.');
  }
  defineCommand() {}
  async set(k: string, v: string, _ex: 'EX', ttl: number, nx?: 'NX') {
    this.check();
    if (nx && this.live(this.strings, k)) return null;
    this.strings.set(k, { v, exp: Date.now() + ttl * 1000 });
    return 'OK';
  }
  async ttl(k: string) {
    const e = this.live(this.strings, k);
    return e ? Math.ceil((e.exp - Date.now()) / 1000) : -2;
  }
  async del(...keys: string[]) {
    this.check();
    for (const k of keys) {
      this.strings.delete(k);
      this.hashes.delete(k);
    }
    return keys.length;
  }
  multi() {
    const ops: Array<() => void> = [];
    const chain = {
      hset: (k: string, h: Record<string, string>) => {
        ops.push(() =>
          this.hashes.set(k, { h: { ...h }, exp: Number.MAX_SAFE_INTEGER }),
        );
        return chain;
      },
      expire: (k: string, ttl: number) => {
        ops.push(() => {
          const e = this.hashes.get(k);
          if (e) e.exp = Date.now() + ttl * 1000;
        });
        return chain;
      },
      exec: async () => {
        this.check();
        ops.forEach((op) => op());
        return ops.map(() => [null, 'OK']);
      },
    };
    return chain;
  }
  async patientOtpVerify(
    key: string,
    cand: string,
    max: string,
    purpose: string,
  ) {
    this.check();
    const e = this.live(this.hashes, key);
    if (!e) return [0, 'INVALID'];
    const a = Number(e.h.a ?? '0');
    if (a >= Number(max)) return [0, 'LOCKED'];
    if (e.h.p !== purpose) return [0, 'INVALID'];
    if (cand === e.h.h) {
      this.hashes.delete(key);
      return [1, e.h.pe, e.h.ph];
    }
    e.h.a = String(a + 1);
    return a + 1 >= Number(max) ? [0, 'LOCKED'] : [0, 'INVALID'];
  }
}

function setup(
  opts: {
    smsStatus?: 'ACCEPTED' | 'FAILED_TRANSIENT' | 'REJECTED_PERMANENT';
    refuseScope?: string;
    globalMax?: number;
  } = {},
) {
  const redis = new FakeRedis();
  const sent: Array<{ to: string; code: string }> = [];
  const sms = {
    providerName: 'fake',
    checkRecipient: (raw: unknown) => checkSmsRecipient(raw, ['SA']),
    sendTemplate: jest.fn(
      async (input: { to: string; variables: { code: string } }) => {
        sent.push({ to: input.to, code: input.variables.code });
        return { status: opts.smsStatus ?? 'ACCEPTED' };
      },
    ),
  } as unknown as SmsService;
  const counts = new Map<string, number>();
  const limiter = {
    consume: jest.fn(async (scope: string, subject: string, limit: number) => {
      const k = `${scope}:${subject}`;
      const count = (counts.get(k) ?? 0) + 1;
      counts.set(k, count);
      return {
        allowed: scope !== opts.refuseScope && count <= limit,
        degraded: false,
        count,
      };
    }),
  } as unknown as FixedWindowLimiterService;
  const config = {
    get: (k: string) =>
      ({
        PATIENT_OTP_PEPPER: PEPPER,
        PATIENT_OTP_GLOBAL_HOURLY_MAX: opts.globalMax ?? 2000,
      })[k],
  } as unknown as ConfigService;
  const svc = new PatientOtpService(
    { application: redis } as unknown as AppRedisService,
    limiter,
    sms,
    config,
  );
  return { svc, redis, sent, sms, limiter };
}

const REQ = {
  phone: '0501234567',
  purpose: 'LOGIN' as const,
  locale: 'ar' as const,
  client: '203.0.113.9',
};

async function expectCode(p: Promise<unknown>, code: ErrorCode) {
  await expect(p).rejects.toBeInstanceOf(AppError);
  await p.catch((e: AppError) => expect(e.code).toBe(code));
}

describe('PatientOtpService', () => {
  let logs: jest.SpyInstance[];
  beforeEach(() => {
    logs = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
    ];
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('request', () => {
    it('sends a 6-digit code to the normalized number and returns a masked number', async () => {
      const { svc, sent } = setup();
      const r = await svc.request(REQ);
      expect(r.expiresInSeconds).toBe(300);
      expect(r.resendAfterSeconds).toBe(60);
      expect(r.maskedPhone).toBe('+9665******67');
      expect(r.challengeId).toMatch(/^[0-9a-f-]{36}$/);
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('+966501234567');
      expect(sent[0].code).toMatch(/^\d{6}$/);
    });

    it('stores only an HMAC of the code and a sealed phone, with a 5-minute TTL', async () => {
      const { svc, redis, sent } = setup();
      const r = await svc.request(REQ);
      const [[key, entry]] = [...redis.hashes.entries()];
      expect(key).toContain(`patient:otp:c:${r.challengeId}`);
      const dump = JSON.stringify(entry.h);
      expect(dump).not.toContain(sent[0].code);
      expect(dump).not.toContain('501234567');
      expect(entry.h.h).toBe(codeHmac(PEPPER, r.challengeId, sent[0].code));
      expect(openPhone(PEPPER, r.challengeId, entry.h.pe)).toBe(
        '+966501234567',
      );
      expect(entry.exp - Date.now()).toBeGreaterThan(295_000);
      expect(entry.exp - Date.now()).toBeLessThanOrEqual(300_000);
    });

    it('refuses an invalid number (422 PHONE_INVALID) and a landline / foreign number (422 PHONE_NOT_SUPPORTED)', async () => {
      const { svc, sms } = setup();
      await expectCode(
        svc.request({ ...REQ, phone: 'abc' }),
        ErrorCode.PHONE_INVALID,
      );
      await expectCode(
        svc.request({ ...REQ, phone: '+966112345678' }),
        ErrorCode.PHONE_NOT_SUPPORTED,
      );
      await expectCode(
        svc.request({ ...REQ, phone: '+971501234567' }),
        ErrorCode.PHONE_NOT_SUPPORTED,
      );
      expect(sms.sendTemplate).not.toHaveBeenCalled();
    });

    it('enforces the 60-second resend cooldown with retryAfterSeconds', async () => {
      const { svc } = setup();
      await svc.request(REQ);
      const second = svc.request(REQ);
      await expectCode(second, ErrorCode.OTP_RATE_LIMITED);
      await second.catch((e: AppError) =>
        expect(e.publicContext?.retryAfterSeconds).toBeGreaterThan(0),
      );
    });

    it('allows a new code after the cooldown', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-04T10:00:00Z') });
      const { svc, sent } = setup();
      await svc.request(REQ);
      jest.setSystemTime(new Date('2026-12-04T10:01:01Z'));
      await svc.request(REQ);
      expect(sent).toHaveLength(2);
    });

    it.each([
      'otp_send_client',
      'otp_send_phone',
      'otp_send_phone_daily',
      'otp_send_global',
    ])(
      'refuses with 429 when the %s limit is reached, before sending',
      async (scope) => {
        const { svc, sms } = setup({ refuseScope: scope });
        await expectCode(svc.request(REQ), ErrorCode.OTP_RATE_LIMITED);
        expect(sms.sendTemplate).not.toHaveBeenCalled();
        const lines = JSON.stringify(logs[1].mock.calls);
        expect(lines).toContain('patient.otp.rate_limited');
        expect(lines).toContain(scope);
      },
    );

    it('warns once when the platform-wide budget reaches 80%', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-04T10:00:00Z') });
      const { svc } = setup({ globalMax: 5 });
      for (let i = 0; i < 4; i++) {
        await svc.request({
          ...REQ,
          phone: `+96650123456${i}`,
          client: `c${i}`,
        });
      }
      const warnings = logs[1].mock.calls.filter(([l]) =>
        JSON.stringify(l).includes('patient.otp.global_budget_warning'),
      );
      expect(warnings).toHaveLength(1);
    });

    it.each(['FAILED_TRANSIENT', 'REJECTED_PERMANENT'] as const)(
      'an SMS %s is a 503 and leaves no challenge or cooldown behind',
      async (smsStatus) => {
        const { svc, redis } = setup({ smsStatus });
        await expectCode(svc.request(REQ), ErrorCode.OTP_DELIVERY_UNAVAILABLE);
        expect(redis.hashes.size).toBe(0);
        expect(redis.strings.size).toBe(0);
      },
    );

    it('fails closed (503) when Valkey is unavailable, and sends nothing', async () => {
      const { svc, redis, sms } = setup();
      redis.failing = true;
      await expectCode(svc.request(REQ), ErrorCode.OTP_DELIVERY_UNAVAILABLE);
      expect(sms.sendTemplate).not.toHaveBeenCalled();
    });
  });

  describe('verify', () => {
    async function issued() {
      const ctx = setup();
      const r = await ctx.svc.request(REQ);
      return { ...ctx, challengeId: r.challengeId, code: ctx.sent[0].code };
    }

    it('returns the verified E.164 number once; a replay is OTP_INVALID', async () => {
      const { svc, challengeId, code } = await issued();
      await expect(
        svc.verify({ challengeId, code, purpose: 'LOGIN', client: 'x' }),
      ).resolves.toEqual({ e164: '+966501234567' });
      await expectCode(
        svc.verify({ challengeId, code, purpose: 'LOGIN', client: 'x' }),
        ErrorCode.OTP_INVALID,
      );
    });

    it('locks the challenge after 5 wrong codes, even for the right code afterwards', async () => {
      const { svc, challengeId, code } = await issued();
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 0; i < 4; i++) {
        await expectCode(
          svc.verify({
            challengeId,
            code: wrong,
            purpose: 'LOGIN',
            client: 'x',
          }),
          ErrorCode.OTP_INVALID,
        );
      }
      await expectCode(
        svc.verify({ challengeId, code: wrong, purpose: 'LOGIN', client: 'x' }),
        ErrorCode.OTP_LOCKED,
      );
      await expectCode(
        svc.verify({ challengeId, code, purpose: 'LOGIN', client: 'x' }),
        ErrorCode.OTP_LOCKED,
      );
    });

    it('an expired challenge is OTP_INVALID', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-04T10:00:00Z') });
      const { svc, challengeId, code } = await issued();
      jest.setSystemTime(new Date('2026-12-04T10:05:01Z'));
      await expectCode(
        svc.verify({ challengeId, code, purpose: 'LOGIN', client: 'x' }),
        ErrorCode.OTP_INVALID,
      );
    });

    it('a code issued for another purpose is OTP_INVALID', async () => {
      const { svc, challengeId, code } = await issued();
      await expectCode(
        svc.verify({
          challengeId,
          code,
          purpose: 'PHONE_CHANGE_NEW',
          client: 'x',
        }),
        ErrorCode.OTP_INVALID,
      );
    });

    it('a malformed id or code is OTP_INVALID without touching Valkey', async () => {
      const { svc, redis } = setup();
      const spy = jest.spyOn(redis, 'patientOtpVerify');
      await expectCode(
        svc.verify({
          challengeId: 'nope',
          code: '123456',
          purpose: 'LOGIN',
          client: 'x',
        }),
        ErrorCode.OTP_INVALID,
      );
      await expectCode(
        svc.verify({
          challengeId: '9f0c1a2b-1234-4abc-8def-0123456789ab',
          code: '12a456',
          purpose: 'LOGIN',
          client: 'x',
        }),
        ErrorCode.OTP_INVALID,
      );
      expect(spy).not.toHaveBeenCalled();
    });

    it('fails closed (503) when Valkey is unavailable', async () => {
      const { svc, redis, challengeId, code } = await issued();
      redis.failing = true;
      await expectCode(
        svc.verify({ challengeId, code, purpose: 'LOGIN', client: 'x' }),
        ErrorCode.OTP_DELIVERY_UNAVAILABLE,
      );
    });

    it('is rate limited per client address', async () => {
      const ctx = setup({ refuseScope: 'otp_verify_client' });
      await expectCode(
        ctx.svc.verify({
          challengeId: '9f0c1a2b-1234-4abc-8def-0123456789ab',
          code: '123456',
          purpose: 'LOGIN',
          client: 'x',
        }),
        ErrorCode.OTP_RATE_LIMITED,
      );
    });
  });

  it('never logs a code, a number or a client address', async () => {
    const { svc, sent } = setup();
    const r = await svc.request(REQ);
    await svc.verify({
      challengeId: r.challengeId,
      code: sent[0].code,
      purpose: 'LOGIN',
      client: REQ.client,
    });
    await svc
      .verify({
        challengeId: r.challengeId,
        code: sent[0].code,
        purpose: 'LOGIN',
        client: REQ.client,
      })
      .catch(() => undefined);
    const lines = JSON.stringify(logs.flatMap((s) => s.mock.calls));
    expect(lines).toContain('patient.otp.sent');
    expect(lines).toContain('patient.otp.verified');
    expect(lines).toContain('patient.otp.verify_failed');
    expect(lines).not.toContain(sent[0].code);
    expect(lines).not.toContain('501234567');
    expect(lines).not.toContain('203.0.113.9');
  });
});
