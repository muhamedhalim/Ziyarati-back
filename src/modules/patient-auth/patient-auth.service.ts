import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { Patient } from '../../entities/Patients/Patient';
import type { SmsLocale } from '../sms/sms-templates';
import { clientDigest, maskE164 } from './otp/otp.crypto';
import {
  PatientOtpService,
  type OtpChallengeIssued,
} from './otp/patient-otp.service';
import { PatientLinkingService } from './patient-linking.service';
import {
  PatientTokenService,
  type IssuedPatientSession,
} from './patient-token.service';

/** Who is calling, as far as the session record needs to know (never stored raw). */
export interface PatientClientContext {
  /** Resolved client address; only a keyed digest of it is used. */
  client: string;
  userAgent?: string | null;
}

export interface PatientSignInResult {
  session: IssuedPatientSession;
  body: {
    patient: {
      id: string;
      fullName: string | null;
      isNew: boolean;
      phoneMasked: string;
    };
    linkedBookings: number;
  };
}

export interface PatientProfile {
  id: string;
  fullName: string | null;
  email: string | null;
  phoneMasked: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  nationalityCode: string | null;
  preferredLocale: string | null;
  hasNationalId: boolean;
  /** Spec 022 (T056): the identity document's type, and `******` + its last four — never the number. */
  documentType: string | null;
  documentMasked: string | null;
  createdAt: Date;
}

export const PATIENT_ACCOUNT_EVENT = {
  CREATED: 'patient.account.created',
  SIGNED_IN: 'patient.account.signed_in',
  LINKING_FAILED: 'patient.linking.failed',
} as const;

/**
 * Spec 022, task T024 — patient sign-in by phone + OTP (contracts/patient-auth.md).
 *
 * Sign-in and sign-up are one flow: a verified number either finds its live account or creates
 * one (race-safe: `INSERT … ON CONFLICT DO NOTHING` on `UQ_patients_phone_e164_live`, then
 * re-select). The OTP request answer never depends on whether an account exists.
 *
 * Everything here is unreachable while PATIENT_OTP_ENABLED is off (404).
 */
@Injectable()
export class PatientAuthService {
  private readonly logger = new Logger(PatientAuthService.name);

  constructor(
    private readonly otp: PatientOtpService,
    private readonly tokens: PatientTokenService,
    private readonly linking: PatientLinkingService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    @InjectRepository(Patient)
    private readonly patients: Repository<Patient>,
  ) {}

  /** Patient routes do not exist while OTP is off. */
  assertEnabled(): void {
    if (this.config.get<string>('PATIENT_OTP_ENABLED') !== 'true') {
      throw new AppError(ErrorCode.NOT_FOUND);
    }
  }

  async requestLoginCode(
    phone: string,
    locale: SmsLocale | undefined,
    ctx: PatientClientContext,
  ): Promise<OtpChallengeIssued> {
    this.assertEnabled();
    return this.otp.request({
      phone,
      purpose: 'LOGIN',
      locale: locale ?? 'ar',
      client: ctx.client,
    });
  }

  async verifyLoginCode(
    challengeId: string,
    code: string,
    ctx: PatientClientContext,
  ): Promise<PatientSignInResult> {
    this.assertEnabled();
    const { e164 } = await this.otp.verify({
      challengeId,
      code,
      purpose: 'LOGIN',
      client: ctx.client,
    });

    const { patient, isNew } = await this.findOrCreate(e164);
    if (patient.status !== 'ACTIVE' || !patient.is_active) {
      throw new AppError(ErrorCode.USER_INACTIVE);
    }

    const linkedBookings = await this.linkQuietly(patient);
    const session = await this.tokens.createSession(
      patient.id,
      this.sessionMeta(ctx),
    );
    this.logger.log({
      event: PATIENT_ACCOUNT_EVENT.SIGNED_IN,
      isNew,
      message: 'Patient signed in',
    });
    return {
      session,
      body: {
        patient: {
          id: patient.id,
          fullName: patient.full_name ?? null,
          isNew,
          phoneMasked: maskE164(e164),
        },
        linkedBookings,
      },
    };
  }

  async refresh(
    refreshToken: string | undefined,
    ctx: PatientClientContext,
  ): Promise<IssuedPatientSession> {
    this.assertEnabled();
    if (!refreshToken) throw new AppError(ErrorCode.SESSION_REVOKED);
    return this.tokens.rotate(refreshToken, this.sessionMeta(ctx));
  }

  /** Ends the session named by the refresh cookie, else by a still-valid access cookie. */
  async logout(
    refreshToken: string | undefined,
    accessToken: string | undefined,
  ): Promise<void> {
    this.assertEnabled();
    if (refreshToken) {
      await this.tokens.revokeByRefreshToken(refreshToken);
      return;
    }
    if (accessToken) {
      const principal = await this.tokens
        .verifyAccess(accessToken)
        .catch(() => null);
      if (principal)
        await this.tokens.revokeSession(principal.id, principal.sid);
    }
  }

  async logoutAll(patientId: string): Promise<void> {
    await this.tokens.revokeAll(patientId, 'logout_all');
  }

  /** The live account and its verified number, for server-side use only (never returned to a client). */
  async verifiedAccount(patientId: string): Promise<{
    id: string;
    phone: string;
    fullName: string | null;
    email: string | null;
  } | null> {
    const p = await this.patients.findOne({
      where: { id: patientId, deleted_at: IsNull() },
    });
    if (!p?.phone_e164 || p.status !== 'ACTIVE' || !p.is_active) return null;
    return {
      id: p.id,
      phone: p.phone_e164,
      fullName: p.full_name?.trim() || null,
      email: p.email?.trim() || null,
    };
  }

  async me(patientId: string): Promise<PatientProfile> {
    const p = await this.patients.findOne({
      where: { id: patientId, deleted_at: IsNull() },
    });
    if (!p) throw new AppError(ErrorCode.SESSION_REVOKED);
    return {
      id: p.id,
      fullName: p.full_name ?? null,
      email: p.email ?? null,
      phoneMasked: p.phone_e164 ? maskE164(p.phone_e164) : null,
      dateOfBirth: p.date_of_birth ?? null,
      gender: p.gender ?? null,
      nationalityCode: p.nationality_code ?? null,
      preferredLocale: p.preferred_locale ?? null,
      hasNationalId: !!p.national_id,
      documentType: p.national_id ? (p.national_id_type ?? null) : null,
      documentMasked: p.national_id ? `******${p.national_id.slice(-4)}` : null,
      createdAt: p.created_at,
    };
  }

  /** Session meta: a keyed digest of the client address (never the address) and the UA. */
  sessionMeta(ctx: PatientClientContext): {
    deviceInfo: string | null;
    ipHash: string | null;
  } {
    const pepper = this.config.get<string>('PATIENT_OTP_PEPPER') ?? '';
    return {
      deviceInfo: ctx.userAgent?.slice(0, 256) ?? null,
      ipHash:
        pepper.length >= 32 && ctx.client
          ? clientDigest(pepper, ctx.client)
          : null,
    };
  }

  /**
   * Linking is idempotent and re-runs on every sign-in, so a transient failure must not block the
   * sign-in itself: it is logged (no identifiers) and heals on the next verification.
   */
  async linkQuietly(patient: Patient): Promise<number> {
    try {
      const result = await this.linking.linkByPhone({
        id: patient.id,
        phone_e164: patient.phone_e164!,
        full_name: patient.full_name ?? null,
      });
      return result.linkedBookings;
    } catch (err) {
      this.logger.warn({
        event: PATIENT_ACCOUNT_EVENT.LINKING_FAILED,
        errorName: (err as Error)?.name,
        message: 'Patient linking failed; it will be retried at next sign-in',
      });
      return 0;
    }
  }

  private async findOrCreate(
    e164: string,
  ): Promise<{ patient: Patient; isNew: boolean }> {
    return this.dataSource.transaction(async (em) => {
      const inserted: Array<{ id: string }> = await em.query(
        `INSERT INTO "patients" ("phone_e164", "phone_verified_at", "last_login_at", "status", "is_active")
         VALUES ($1, now(), now(), 'ACTIVE', true)
         ON CONFLICT ("phone_e164") WHERE "phone_e164" IS NOT NULL AND "deleted_at" IS NULL
         DO NOTHING
         RETURNING "id"`,
        [e164],
      );
      const isNew = inserted.length > 0;
      if (!isNew) {
        await em.query(
          `UPDATE "patients" SET "phone_verified_at" = now(), "last_login_at" = now()
            WHERE "phone_e164" = $1 AND "deleted_at" IS NULL`,
          [e164],
        );
      }
      const patient = await em.getRepository(Patient).findOne({
        where: { phone_e164: e164, deleted_at: IsNull() },
      });
      if (!patient) throw new AppError(ErrorCode.INTERNAL_ERROR);
      if (isNew) {
        this.logger.log({
          event: PATIENT_ACCOUNT_EVENT.CREATED,
          message: 'Patient account created',
        });
      }
      return { patient, isNew };
    });
  }
}
