import { randomInt, randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';

import { AppError, ErrorCode } from '../../../common/errors';
import { AppRedisService } from '../../../queue/app-redis.service';
import { FixedWindowLimiterService } from '../../../queue/fixed-window-limiter.service';
import { cacheKeyPrefix } from '../../../queue/queue.constants';
import {
  AUTH_ABUSE_ENDPOINT_WIDE_SUBJECT,
  AUTH_ABUSE_LIMITER_SCOPE,
  type AuthAbuseLimiterScope,
  relaxedLimit,
} from '../../auth/auth-abuse.constants';
import { SmsRecipientError, SmsService } from '../../sms/sms.service';
import type { SmsLocale } from '../../sms/sms-templates';
import {
  clientDigest,
  codeHmac,
  maskE164,
  openPhone,
  phoneDigest,
  sealPhone,
} from './otp.crypto';
import {
  OTP_CODE_LENGTH,
  OTP_EVENT,
  OTP_GLOBAL_WARN_RATIO,
  OTP_GLOBAL_WINDOW_SECONDS,
  OTP_KEY,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_SEND_CLIENT_LIMIT,
  OTP_SEND_PHONE_DAILY_LIMIT,
  OTP_SEND_PHONE_LIMIT,
  OTP_TTL_SECONDS,
  OTP_VERIFY_CLIENT_LIMIT,
  type OtpPurpose,
} from './otp.constants';
import { OTP_VERIFY_LUA } from './otp.lua';

declare module 'ioredis' {
  interface Redis {
    patientOtpVerify(
      key: string,
      candidate: string,
      maxAttempts: string,
      purpose: string,
    ): Promise<[number, string | null, (string | null)?]>;
  }
}

export interface OtpRequestInput {
  /** Any accepted spelling; normalized to E.164 (default country SA). */
  phone: string;
  purpose: OtpPurpose;
  locale: SmsLocale;
  /** Resolved client address (never stored: only its keyed digest is used). */
  client: string;
}

export interface OtpChallengeIssued {
  challengeId: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
  maskedPhone: string;
}

export interface OtpVerifyInput {
  challengeId: string;
  code: string;
  purpose: OtpPurpose;
  client: string;
}

export interface OtpVerified {
  /** The verified number, E.164. */
  e164: string;
}

const CHALLENGE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CODE = new RegExp(`^\\d{${OTP_CODE_LENGTH}}$`);

/**
 * Spec 022, task T014 — phone OTP challenges (contracts/patient-auth.md).
 *
 * - 6-digit code from `crypto.randomInt`; Valkey stores only an HMAC of it (PATIENT_OTP_PEPPER),
 *   for 5 minutes, next to the phone sealed with AES-GCM. No code or number is ever logged,
 *   returned or queued.
 * - Verification is one atomic Lua call: single use, 5 wrong attempts lock the challenge, two
 *   concurrent verifications of one challenge cannot both succeed.
 * - Layered limits: per client address, per number (10 min and 24 h), a platform-wide hourly
 *   budget, and a 60-second resend cooldown per number and purpose.
 * - Fail closed: if Valkey cannot store or check a challenge, the request is refused (503),
 *   never admitted unchecked.
 * - The response never depends on whether the number has an account (no enumeration): this
 *   service knows nothing about accounts.
 */
@Injectable()
export class PatientOtpService {
  private readonly logger = new Logger(PatientOtpService.name);
  private readonly redis: Redis;

  constructor(
    appRedis: AppRedisService,
    private readonly limiter: FixedWindowLimiterService,
    private readonly sms: SmsService,
    private readonly config: ConfigService,
  ) {
    this.redis = appRedis.application;
    this.redis.defineCommand('patientOtpVerify', {
      numberOfKeys: 1,
      lua: OTP_VERIFY_LUA,
    });
  }

  private pepper(): string {
    const pepper = this.config.get<string>('PATIENT_OTP_PEPPER') ?? '';
    if (pepper.length < 32) {
      // env.validation refuses this whenever OTP is on; reaching here means OTP is off.
      throw new AppError(ErrorCode.OTP_DELIVERY_UNAVAILABLE, {
        internalContext: { reason: 'PATIENT_OTP_PEPPER not configured' },
      });
    }
    return pepper;
  }

  async request(input: OtpRequestInput): Promise<OtpChallengeIssued> {
    const recipient = this.sms.checkRecipient(input.phone);
    if (!recipient.ok) {
      throw new AppError(
        recipient.reason === 'INVALID'
          ? ErrorCode.PHONE_INVALID
          : ErrorCode.PHONE_NOT_SUPPORTED,
      );
    }
    const pepper = this.pepper();
    const e164 = recipient.e164;
    const ph = phoneDigest(pepper, e164);
    const cd = clientDigest(pepper, input.client);
    this.logger.log({
      event: OTP_EVENT.REQUESTED,
      purpose: input.purpose,
      message: 'OTP requested',
    });

    await this.consumeOrRefuse(
      AUTH_ABUSE_LIMITER_SCOPE.OTP_SEND_CLIENT,
      cd,
      OTP_SEND_CLIENT_LIMIT,
    );
    await this.consumeOrRefuse(
      AUTH_ABUSE_LIMITER_SCOPE.OTP_SEND_PHONE,
      ph,
      OTP_SEND_PHONE_LIMIT,
    );
    await this.consumeOrRefuse(
      AUTH_ABUSE_LIMITER_SCOPE.OTP_SEND_PHONE_DAILY,
      ph,
      OTP_SEND_PHONE_DAILY_LIMIT,
    );
    await this.consumeGlobalBudget();

    const cooldownKey = `${cacheKeyPrefix()}${OTP_KEY.cooldown(input.purpose, ph)}`;
    const challengeId = randomUUID();
    const challengeKey = `${cacheKeyPrefix()}${OTP_KEY.challenge(challengeId)}`;
    const code = randomInt(0, 10 ** OTP_CODE_LENGTH)
      .toString()
      .padStart(OTP_CODE_LENGTH, '0');

    await this.store(async () => {
      const set = await this.redis.set(
        cooldownKey,
        '1',
        'EX',
        OTP_RESEND_COOLDOWN_SECONDS,
        'NX',
      );
      if (set !== 'OK') {
        const ttl = await this.redis.ttl(cooldownKey);
        this.refuse('cooldown', ttl > 0 ? ttl : OTP_RESEND_COOLDOWN_SECONDS);
      }
      const stored = await this.redis
        .multi()
        .hset(challengeKey, {
          ph,
          pe: sealPhone(pepper, challengeId, e164),
          p: input.purpose,
          h: codeHmac(pepper, challengeId, code),
          a: '0',
        })
        .expire(challengeKey, OTP_TTL_SECONDS)
        .exec();
      if (!stored || stored.some(([err]) => err)) {
        throw new Error('OTP challenge write failed');
      }
    });

    let status = 'FAILED_TRANSIENT';
    try {
      const result = await this.sms.sendTemplate({
        to: e164,
        template: 'PATIENT_OTP',
        locale: input.locale,
        variables: { code },
        correlationId: challengeId,
      });
      status = result.status;
    } catch (err) {
      status =
        err instanceof SmsRecipientError
          ? 'REJECTED_PERMANENT'
          : 'FAILED_TRANSIENT';
    }

    if (status !== 'ACCEPTED') {
      // Nothing was delivered: drop the challenge and the cooldown so the patient can retry
      // at once (the send limits above still count the attempt).
      await this.redis.del(challengeKey, cooldownKey).catch(() => undefined);
      this.logger.warn({
        event: OTP_EVENT.SEND_FAILED,
        purpose: input.purpose,
        status,
        provider: this.sms.providerName,
        message: 'OTP could not be sent',
      });
      throw new AppError(ErrorCode.OTP_DELIVERY_UNAVAILABLE);
    }

    this.logger.log({
      event: OTP_EVENT.SENT,
      purpose: input.purpose,
      provider: this.sms.providerName,
      message: 'OTP sent',
    });
    return {
      challengeId,
      expiresInSeconds: OTP_TTL_SECONDS,
      resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      maskedPhone: maskE164(e164),
    };
  }

  async verify(input: OtpVerifyInput): Promise<OtpVerified> {
    const pepper = this.pepper();
    await this.consumeOrRefuse(
      AUTH_ABUSE_LIMITER_SCOPE.OTP_VERIFY_CLIENT,
      clientDigest(pepper, input.client),
      OTP_VERIFY_CLIENT_LIMIT,
    );
    // Shape checks cost nothing and never touch Valkey; the answer is the uniform OTP_INVALID.
    if (!CHALLENGE_ID.test(input.challengeId) || !CODE.test(input.code)) {
      this.verifyFailed(input.purpose, 'INVALID');
    }
    const key = `${cacheKeyPrefix()}${OTP_KEY.challenge(input.challengeId)}`;
    const reply = await this.store(() =>
      this.redis.patientOtpVerify(
        key,
        codeHmac(pepper, input.challengeId, input.code),
        String(OTP_MAX_ATTEMPTS),
        input.purpose,
      ),
    );
    const [ok, sealedOrReason] = reply;
    if (Number(ok) !== 1) {
      this.verifyFailed(
        input.purpose,
        sealedOrReason === 'LOCKED' ? 'LOCKED' : 'INVALID',
      );
    }
    const e164 = openPhone(
      pepper,
      input.challengeId,
      String(sealedOrReason ?? ''),
    );
    if (!e164) {
      // The seal was made with another pepper (rotated mid-challenge): treat as expired.
      this.verifyFailed(input.purpose, 'INVALID');
    }
    this.logger.log({
      event: OTP_EVENT.VERIFIED,
      purpose: input.purpose,
      message: 'OTP verified',
    });
    return { e164 };
  }

  private verifyFailed(
    purpose: OtpPurpose,
    reason: 'INVALID' | 'LOCKED',
  ): never {
    this.logger.warn({
      event: reason === 'LOCKED' ? OTP_EVENT.LOCKED : OTP_EVENT.VERIFY_FAILED,
      purpose,
      message:
        reason === 'LOCKED'
          ? 'OTP challenge locked'
          : 'OTP verification failed',
    });
    throw new AppError(
      reason === 'LOCKED' ? ErrorCode.OTP_LOCKED : ErrorCode.OTP_INVALID,
    );
  }

  /** Runs a Valkey operation; any store failure becomes a fail-closed 503. */
  private async store<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.logger.warn({
        event: OTP_EVENT.SEND_FAILED,
        status: 'STORE_UNAVAILABLE',
        message: 'OTP store unavailable',
      });
      throw new AppError(ErrorCode.OTP_DELIVERY_UNAVAILABLE, { cause: err });
    }
  }

  private async consumeOrRefuse(
    scope: AuthAbuseLimiterScope,
    subject: string,
    rule: { limit: number; windowSeconds: number },
  ): Promise<void> {
    const decision = await this.limiter.consume(
      scope,
      subject,
      relaxedLimit(rule.limit),
      rule.windowSeconds,
    );
    if (!decision.allowed) {
      const windowMs = rule.windowSeconds * 1000;
      const retryAfter = Math.ceil((windowMs - (Date.now() % windowMs)) / 1000);
      this.refuse(scope, retryAfter);
    }
  }

  private async consumeGlobalBudget(): Promise<void> {
    const max = Number(
      this.config.get<number>('PATIENT_OTP_GLOBAL_HOURLY_MAX') ?? 2000,
    );
    const limit = relaxedLimit(max);
    const decision = await this.limiter.consume(
      AUTH_ABUSE_LIMITER_SCOPE.OTP_SEND_GLOBAL,
      AUTH_ABUSE_ENDPOINT_WIDE_SUBJECT,
      limit,
      OTP_GLOBAL_WINDOW_SECONDS,
    );
    if (
      !decision.degraded &&
      decision.count === Math.ceil(max * OTP_GLOBAL_WARN_RATIO)
    ) {
      this.logger.warn({
        event: OTP_EVENT.GLOBAL_BUDGET_WARNING,
        message: 'Platform-wide OTP hourly budget is 80% used',
      });
    }
    if (!decision.allowed) {
      const windowMs = OTP_GLOBAL_WINDOW_SECONDS * 1000;
      this.refuse(
        AUTH_ABUSE_LIMITER_SCOPE.OTP_SEND_GLOBAL,
        Math.ceil((windowMs - (Date.now() % windowMs)) / 1000),
      );
    }
  }

  private refuse(scope: string, retryAfterSeconds: number): never {
    this.logger.warn({
      event: OTP_EVENT.RATE_LIMITED,
      scope,
      message: 'OTP request rate limited',
    });
    throw new AppError(ErrorCode.OTP_RATE_LIMITED, {
      publicContext: { retryAfterSeconds },
    });
  }
}
