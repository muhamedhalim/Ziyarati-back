import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, MoreThan, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { PatientSession } from '../../entities/Patients/PatientSession';
import { secretWindow, verifyWithWindow } from '../auth/jwt-secret-window';
import {
  PATIENT_ACCESS_TTL_SECONDS,
  PATIENT_REFRESH_TTL_SECONDS,
  PATIENT_SESSION_EVENT,
  PATIENT_TOKEN_AUDIENCE,
  PATIENT_TOKEN_TYPE,
  type PatientPrincipal,
} from './patient-auth.constants';

export interface PatientAccessClaims {
  sub: string;
  sid: string;
  type: typeof PATIENT_TOKEN_TYPE;
  aud: typeof PATIENT_TOKEN_AUDIENCE;
}

export interface IssuedPatientSession {
  accessToken: string;
  refreshToken: string;
  sid: string;
  patientId: string;
}

export interface SessionMeta {
  deviceInfo?: string | null;
  /** Keyed hash of the client address (never the address). */
  ipHash?: string | null;
}

/** `<familyId>.<43 base64url chars>` — the family id is not secret (it is the JWT `sid`). */
const REFRESH_SHAPE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;

/**
 * Spec 022, task T022 — patient access tokens and refresh sessions (contracts/patient-auth.md).
 *
 * - Access: HS256 JWT `{ sub, sid, type: 'patient_access', aud: 'ziyarabooking' }`, 15 minutes,
 *   signed with PATIENT_JWT_ACCESS_SECRET (never a staff secret); verified across the rotation
 *   window (`<NAME>_PREVIOUS`), exactly like the staff tokens (jwt-secret-window.ts).
 * - Refresh: opaque `<sid>.<random>`, 30 days, stored only as an HMAC under
 *   PATIENT_JWT_REFRESH_SECRET. Every use rotates it; replaying a rotated token revokes the whole
 *   session family (theft signal). Mirrors the staff `refresh_tokens` model in its own table.
 * - The staff `JwtStrategy` refuses these tokens (type), and the patient guard refuses staff
 *   tokens (type + audience + secret).
 */
@Injectable()
export class PatientTokenService {
  private readonly logger = new Logger(PatientTokenService.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    @InjectRepository(PatientSession)
    private readonly sessions: Repository<PatientSession>,
  ) {}

  // ── access tokens ────────────────────────────────────────────────────

  signAccess(patientId: string, sid: string): Promise<string> {
    const claims: PatientAccessClaims = {
      sub: patientId,
      sid,
      type: PATIENT_TOKEN_TYPE,
      aud: PATIENT_TOKEN_AUDIENCE,
    };
    return this.jwt.signAsync(claims, {
      secret: secretWindow(this.config, 'PATIENT_JWT_ACCESS_SECRET')[0],
      algorithm: 'HS256',
      expiresIn: PATIENT_ACCESS_TTL_SECONDS,
    });
  }

  /** Verifies signature, expiry, type and audience. Any failure is UNAUTHORIZED. */
  async verifyAccess(token: string): Promise<PatientPrincipal> {
    let claims: Partial<PatientAccessClaims>;
    try {
      claims = await verifyWithWindow(
        secretWindow(this.config, 'PATIENT_JWT_ACCESS_SECRET'),
        (secret) =>
          this.jwt.verifyAsync<PatientAccessClaims>(token, {
            secret,
            algorithms: ['HS256'],
            audience: PATIENT_TOKEN_AUDIENCE,
          }),
      );
    } catch {
      throw new AppError(ErrorCode.UNAUTHORIZED);
    }
    if (
      claims.type !== PATIENT_TOKEN_TYPE ||
      claims.aud !== PATIENT_TOKEN_AUDIENCE ||
      typeof claims.sub !== 'string' ||
      typeof claims.sid !== 'string'
    ) {
      throw new AppError(ErrorCode.UNAUTHORIZED);
    }
    return { id: claims.sub, sid: claims.sid };
  }

  // ── refresh sessions ─────────────────────────────────────────────────

  private hashRefresh(token: string, secret: string): string {
    return createHmac('sha256', secret).update(token).digest('hex');
  }

  private refreshSecrets(): string[] {
    return secretWindow(this.config, 'PATIENT_JWT_REFRESH_SECRET');
  }

  private newRefreshToken(familyId: string): string {
    return `${familyId}.${randomBytes(32).toString('base64url')}`;
  }

  /** The session id named by a refresh token, unverified (used only to bind the CSRF check). */
  static sidOfRefreshToken(token: string | undefined): string | undefined {
    if (!token) return undefined;
    return REFRESH_SHAPE.exec(token)?.[1];
  }

  /** Starts a new session family for a freshly verified patient. */
  async createSession(
    patientId: string,
    meta: SessionMeta = {},
  ): Promise<IssuedPatientSession> {
    const sid = randomUUID();
    const refreshToken = this.newRefreshToken(sid);
    await this.sessions.insert({
      patient_id: patientId,
      family_id: sid,
      token_hash: this.hashRefresh(refreshToken, this.refreshSecrets()[0]),
      expires_at: new Date(Date.now() + PATIENT_REFRESH_TTL_SECONDS * 1000),
      device_info: meta.deviceInfo?.slice(0, 256) ?? null,
      ip_hash: meta.ipHash ?? null,
    });
    this.logger.log({
      event: PATIENT_SESSION_EVENT.CREATED,
      message: 'Patient session created',
    });
    return {
      accessToken: await this.signAccess(patientId, sid),
      refreshToken,
      sid,
      patientId,
    };
  }

  /**
   * Rotates a refresh token. Unknown / expired / revoked → SESSION_REVOKED. A token that was
   * already rotated is a replay: the whole family is revoked and the call fails.
   */
  async rotate(
    refreshToken: string,
    meta: SessionMeta = {},
  ): Promise<IssuedPatientSession> {
    if (!REFRESH_SHAPE.test(refreshToken))
      throw new AppError(ErrorCode.SESSION_REVOKED);
    const hashes = this.refreshSecrets().map((s) =>
      this.hashRefresh(refreshToken, s),
    );

    const outcome = await this.dataSource.transaction(async (em) => {
      const repo = em.getRepository(PatientSession);
      const row = await repo
        .createQueryBuilder('s')
        .setLock('pessimistic_write')
        .where('s.token_hash IN (:...hashes)', { hashes })
        .getOne();
      if (!row || row.revoked_at || row.expires_at.getTime() <= Date.now()) {
        return { kind: 'revoked' as const };
      }
      if (row.rotated_at) {
        await repo.update(
          { family_id: row.family_id, revoked_at: IsNull() },
          { revoked_at: new Date(), revoke_reason: 'reuse_detected' },
        );
        return { kind: 'reuse' as const };
      }
      const next = this.newRefreshToken(row.family_id);
      const child = await repo.save(
        repo.create({
          patient_id: row.patient_id,
          family_id: row.family_id,
          parent_id: row.id,
          token_hash: this.hashRefresh(next, this.refreshSecrets()[0]),
          expires_at: new Date(Date.now() + PATIENT_REFRESH_TTL_SECONDS * 1000),
          device_info:
            meta.deviceInfo?.slice(0, 256) ?? row.device_info ?? null,
          ip_hash: meta.ipHash ?? row.ip_hash ?? null,
        }),
      );
      await repo.update(row.id, {
        rotated_at: new Date(),
        replaced_by_id: child.id,
      });
      return {
        kind: 'rotated' as const,
        patientId: row.patient_id,
        sid: row.family_id,
        next,
      };
    });

    if (outcome.kind === 'reuse') {
      this.logger.warn({
        event: PATIENT_SESSION_EVENT.REUSE_DETECTED,
        message:
          'Rotated patient refresh token replayed; session family revoked',
      });
      throw new AppError(ErrorCode.SESSION_REVOKED);
    }
    if (outcome.kind === 'revoked')
      throw new AppError(ErrorCode.SESSION_REVOKED);
    this.logger.log({
      event: PATIENT_SESSION_EVENT.ROTATED,
      message: 'Patient session rotated',
    });
    return {
      accessToken: await this.signAccess(outcome.patientId, outcome.sid),
      refreshToken: outcome.next,
      sid: outcome.sid,
      patientId: outcome.patientId,
    };
  }

  /** Whether the session family behind an access token is still live. */
  async isSessionLive(patientId: string, sid: string): Promise<boolean> {
    const n = await this.sessions.count({
      where: {
        patient_id: patientId,
        family_id: sid,
        revoked_at: IsNull(),
        expires_at: MoreThan(new Date()),
      },
    });
    return n > 0;
  }

  /** Logout: revokes one session family. Idempotent. */
  async revokeSession(
    patientId: string,
    sid: string,
    reason = 'logout',
  ): Promise<void> {
    await this.sessions.update(
      { patient_id: patientId, family_id: sid, revoked_at: IsNull() },
      { revoked_at: new Date(), revoke_reason: reason },
    );
    this.logger.log({
      event: PATIENT_SESSION_EVENT.REVOKED,
      reason,
      message: 'Patient session revoked',
    });
  }

  /**
   * Logout through the refresh cookie (the access token may already have expired). Revokes the
   * family of a token this server issued — current or rotated — and nothing for an unknown one.
   * Idempotent; never reveals whether the token was valid.
   */
  async revokeByRefreshToken(
    refreshToken: string,
    reason = 'logout',
  ): Promise<void> {
    if (!REFRESH_SHAPE.test(refreshToken)) return;
    const hashes = this.refreshSecrets().map((s) =>
      this.hashRefresh(refreshToken, s),
    );
    const row = await this.sessions
      .createQueryBuilder('s')
      .select(['s.patient_id', 's.family_id'])
      .where('s.token_hash IN (:...hashes)', { hashes })
      .getOne();
    if (!row) return;
    await this.revokeSession(row.patient_id, row.family_id, reason);
  }

  /** Logout-all / phone change: revokes every session of the patient, optionally but one. */
  async revokeAll(
    patientId: string,
    reason: string,
    exceptSid?: string,
  ): Promise<void> {
    const qb = this.sessions
      .createQueryBuilder()
      .update(PatientSession)
      .set({ revoked_at: () => 'now()', revoke_reason: reason })
      .where('patient_id = :patientId AND revoked_at IS NULL', { patientId });
    if (exceptSid) qb.andWhere('family_id <> :exceptSid', { exceptSid });
    await qb.execute();
    this.logger.log({
      event: PATIENT_SESSION_EVENT.REVOKED,
      reason,
      message: 'Patient sessions revoked',
    });
  }
}
