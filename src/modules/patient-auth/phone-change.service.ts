import { createHash, randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { IsNull, Not, QueryFailedError, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { Patient } from '../../entities/Patients/Patient';
import { AppRedisService } from '../../queue/app-redis.service';
import { cacheKeyPrefix } from '../../queue/queue.constants';
import type { SmsLocale } from '../sms/sms-templates';
import { OTP_KEY, PHONE_CHANGE_TTL_SECONDS } from './otp/otp.constants';
import { maskE164 } from './otp/otp.crypto';
import { PatientOtpService } from './otp/patient-otp.service';
import type { PatientPrincipal } from './patient-auth.constants';
import { PatientLinkingService } from './patient-linking.service';
import { PatientTokenService } from './patient-token.service';

/** Valkey record of one phone change in progress. Holds no number and no code. */
interface PhoneChangeState {
  /** patient id */
  p: string;
  /** session that started the change */
  s: string;
  /** OLD = old number verified; NEW = code sent to the new number */
  st: 'OLD' | 'NEW';
  /** challenge id of the new-number code (st = NEW) */
  c?: string;
}

export const PHONE_CHANGE_EVENT = {
  STARTED: 'patient.phone_change.started',
  OLD_VERIFIED: 'patient.phone_change.old_verified',
  COMPLETED: 'patient.phone_change.completed',
  REFUSED: 'patient.phone_change.refused',
} as const;

/**
 * Spec 022, task T026 — change the sign-in number (contracts/patient-auth.md §Phone change,
 * FR-A011). Four steps; both numbers must be proven by OTP:
 *
 *   1. start       → code to the CURRENT number (purpose PHONE_CHANGE_OLD)
 *   2. verify-old  → a one-time `changeToken` (Valkey, 10 min, bound to patient + session)
 *   3. request-new → code to the NEW number (purpose PHONE_CHANGE_NEW), bound to the token
 *   4. verify-new  → the number changes; every other session is revoked
 *
 * A skipped or reordered step is refused. Whether the new number belongs to another account is
 * only checked AFTER its owner proved it (step 4) and answered with one generic 409, so the flow
 * cannot be used to probe which numbers have accounts. Clinic `customers.phone` values are never
 * modified (clinic-owned); new matches are linked, existing links are kept.
 */
@Injectable()
export class PhoneChangeService {
  private readonly logger = new Logger(PhoneChangeService.name);
  private readonly redis: Redis;

  constructor(
    appRedis: AppRedisService,
    private readonly otp: PatientOtpService,
    private readonly tokens: PatientTokenService,
    private readonly linking: PatientLinkingService,
    @InjectRepository(Patient)
    private readonly patients: Repository<Patient>,
  ) {
    this.redis = appRedis.application;
  }

  async start(me: PatientPrincipal, client: string) {
    const patient = await this.load(me.id);
    const issued = await this.otp.request({
      phone: patient.phone_e164!,
      purpose: 'PHONE_CHANGE_OLD',
      locale: this.locale(patient),
      client,
    });
    this.logger.log({
      event: PHONE_CHANGE_EVENT.STARTED,
      message: 'Phone change started',
    });
    return issued;
  }

  async verifyOld(
    me: PatientPrincipal,
    challengeId: string,
    code: string,
    client: string,
  ): Promise<{ changeToken: string; expiresInSeconds: number }> {
    const patient = await this.load(me.id);
    const { e164 } = await this.otp.verify({
      challengeId,
      code,
      purpose: 'PHONE_CHANGE_OLD',
      client,
    });
    // A code proven for any number other than the account's current one proves nothing here.
    if (e164 !== patient.phone_e164) throw new AppError(ErrorCode.OTP_INVALID);

    const changeToken = randomBytes(32).toString('base64url');
    const state: PhoneChangeState = { p: me.id, s: me.sid, st: 'OLD' };
    await this.store(() =>
      this.redis.set(
        this.key(changeToken),
        JSON.stringify(state),
        'EX',
        PHONE_CHANGE_TTL_SECONDS,
      ),
    );
    this.logger.log({
      event: PHONE_CHANGE_EVENT.OLD_VERIFIED,
      message: 'Phone change: current number verified',
    });
    return { changeToken, expiresInSeconds: PHONE_CHANGE_TTL_SECONDS };
  }

  async requestNew(
    me: PatientPrincipal,
    changeToken: string,
    newPhone: string,
    client: string,
  ) {
    const state = await this.readState(me, changeToken);
    const patient = await this.load(me.id);
    const issued = await this.otp.request({
      phone: newPhone,
      purpose: 'PHONE_CHANGE_NEW',
      locale: this.locale(patient),
      client,
    });
    const next: PhoneChangeState = {
      ...state,
      st: 'NEW',
      c: issued.challengeId,
    };
    await this.store(() =>
      this.redis.set(this.key(changeToken), JSON.stringify(next), 'KEEPTTL'),
    );
    return issued;
  }

  async verifyNew(
    me: PatientPrincipal,
    changeToken: string,
    challengeId: string,
    code: string,
    client: string,
  ): Promise<{ phoneMasked: string }> {
    const state = await this.readState(me, changeToken);
    if (state.st !== 'NEW' || state.c !== challengeId) {
      throw new AppError(ErrorCode.OTP_INVALID);
    }
    const { e164 } = await this.otp.verify({
      challengeId,
      code,
      purpose: 'PHONE_CHANGE_NEW',
      client,
    });
    // The code is single use, so this point is reached at most once per token.
    await this.store(() => this.redis.del(this.key(changeToken)));

    const patient = await this.load(me.id);
    if (e164 === patient.phone_e164) this.refuse();
    const taken = await this.patients.exists({
      where: { phone_e164: e164, deleted_at: IsNull(), id: Not(me.id) },
    });
    if (taken) this.refuse();
    try {
      await this.patients.update(
        { id: me.id },
        { phone_e164: e164, phone_verified_at: new Date() },
      );
    } catch (err) {
      if (
        err instanceof QueryFailedError &&
        (err as QueryFailedError & { code?: string }).code === '23505'
      ) {
        this.refuse();
      }
      throw err;
    }

    await this.tokens.revokeAll(me.id, 'phone_change', me.sid);
    await this.linking
      .linkByPhone({
        id: me.id,
        phone_e164: e164,
        full_name: patient.full_name,
      })
      .catch(() => undefined);
    this.logger.log({
      event: PHONE_CHANGE_EVENT.COMPLETED,
      message: 'Phone number changed; other sessions revoked',
    });
    return { phoneMasked: maskE164(e164) };
  }

  private refuse(): never {
    this.logger.warn({
      event: PHONE_CHANGE_EVENT.REFUSED,
      message: 'Phone change refused',
    });
    throw new AppError(ErrorCode.PHONE_CHANGE_UNAVAILABLE);
  }

  private key(changeToken: string): string {
    const digest = createHash('sha256').update(changeToken).digest('hex');
    return `${cacheKeyPrefix()}${OTP_KEY.phoneChange(digest)}`;
  }

  /** Unknown, expired, foreign or other-session token → the uniform OTP_INVALID. */
  private async readState(
    me: PatientPrincipal,
    changeToken: string,
  ): Promise<PhoneChangeState> {
    const raw = await this.store(() => this.redis.get(this.key(changeToken)));
    let state: PhoneChangeState | null = null;
    try {
      state = raw ? (JSON.parse(raw) as PhoneChangeState) : null;
    } catch {
      state = null;
    }
    if (!state || state.p !== me.id || state.s !== me.sid) {
      throw new AppError(ErrorCode.OTP_INVALID);
    }
    return state;
  }

  private async load(patientId: string): Promise<Patient> {
    const p = await this.patients.findOne({
      where: { id: patientId, deleted_at: IsNull() },
    });
    if (!p?.phone_e164) throw new AppError(ErrorCode.SESSION_REVOKED);
    return p;
  }

  private locale(p: Patient): SmsLocale {
    return p.preferred_locale === 'en' ? 'en' : 'ar';
  }

  /** Valkey failure → fail closed (503), like the OTP store. */
  private async store<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      throw new AppError(ErrorCode.OTP_DELIVERY_UNAVAILABLE, { cause: err });
    }
  }
}
