import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { randomBytes, randomUUID } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';

import { AppError } from '../../../common/errors/app-error';
import { ErrorCode } from '../../../common/errors/error-code';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { User } from '../../../entities/Auth&RBAC/User';
import { MfaChallenge } from '../../../entities/Auth&RBAC/MfaChallenge';
import { UserMfa } from '../../../entities/Auth&RBAC/UserMfa';
import { UserMfaRecoveryCode } from '../../../entities/Auth&RBAC/UserMfaRecoveryCode';
import { RefreshToken } from '../../../entities/Auth&RBAC/RefreshToken';
import { enforcementKey, mfaTier, type MfaPrincipal } from './mfa-policy';
import { generateSecret, matchStep, otpauthUri } from './totp';

export type MfaChallengePurpose = 'mfa_verify' | 'mfa_enroll';

const CHALLENGE_TTL_SECONDS = 300;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const RECOVERY_CODE_COUNT = 10;
const ISSUER = 'ZiyaraTech';

/**
 * P0.5 / TSF-03 — TOTP second factor.
 *
 * Policy: users with an ENABLED factor must present a code at login. PLATFORM
 * users (tenantId null) become mandatory once `MFA_ENFORCE_FROM` (ISO date) has
 * passed; before that, enrolment is optional so the rollout cannot lock the
 * only platform admin out. Unset = never enforced.
 */
@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);

  constructor(
    @InjectRepository(UserMfa) private readonly mfa: Repository<UserMfa>,
    @InjectRepository(UserMfaRecoveryCode)
    private readonly recovery: Repository<UserMfaRecoveryCode>,
    @InjectRepository(AuditLog) private readonly audit: Repository<AuditLog>,
    @InjectRepository(RefreshToken)
    private readonly sessions: Repository<RefreshToken>,
    private readonly crypto: EncryptionService,
    private readonly jwt: JwtService,
    @Optional() private readonly config?: ConfigService,
    @Optional()
    @InjectRepository(MfaChallenge)
    private readonly challenges?: Repository<MfaChallenge>,
  ) {}

  async isEnabled(userId: string): Promise<boolean> {
    const row = await this.mfa.findOne({
      where: { user_id: userId },
      select: { id: true, enabled: true },
    });
    return !!row?.enabled;
  }

  /**
   * True when this principal's tier is under enforcement (its date has passed).
   * Unset or unparsable date = never enforced, so a typo cannot lock anyone out.
   */
  isMandatory(principal: MfaPrincipal): boolean {
    const key = enforcementKey(mfaTier(principal));
    if (!key) return false;
    const from = this.config?.get<string>(key);
    if (!from) return false;
    const at = Date.parse(from);
    return !Number.isNaN(at) && Date.now() >= at;
  }

  /** True when this principal must have a factor and has none. */
  async enrolmentRequired(
    userId: string,
    principal: MfaPrincipal,
  ): Promise<boolean> {
    if (!this.isMandatory(principal)) return false;
    return !(await this.isEnabled(userId));
  }

  /** Ends every session of the user. Called whenever the second-factor state changes. */
  async revokeSessions(userId: string): Promise<void> {
    await this.sessions.update(
      { user: { id: userId }, revoked_at: IsNull() },
      { revoked_at: new Date() },
    );
  }

  // ── challenge tokens (not sessions; rejected by the access-token strategy) ──

  private challengeSecret(): string {
    return `${this.config?.getOrThrow<string>('JWT_ACCESS_SECRET')}:mfa-challenge`;
  }

  /**
   * Issues a signed challenge token AND its server-side row (F-38). The row is what makes the
   * challenge single-use and attempt-limited; the JWT alone could be replayed until it expires.
   */
  async issueChallenge(
    userId: string,
    purpose: MfaChallengePurpose,
  ): Promise<string> {
    const jti = randomUUID();
    if (this.challenges) {
      await this.challenges.insert({
        jti,
        user_id: userId,
        purpose,
        expires_at: new Date(Date.now() + CHALLENGE_TTL_SECONDS * 1000),
      });
    }
    return this.jwt.signAsync(
      { sub: userId, type: purpose, jti },
      { secret: this.challengeSecret(), expiresIn: CHALLENGE_TTL_SECONDS },
    );
  }

  /** Verifies the token and the challenge row; returns the user and the challenge id. */
  async openChallenge(
    token: string,
    purpose: MfaChallengePurpose,
  ): Promise<{ userId: string; jti: string }> {
    const expired = () =>
      new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'The verification step expired. Please sign in again.',
      });
    let p: { sub: string; type: string; jti?: string };
    try {
      p = await this.jwt.verifyAsync<{
        sub: string;
        type: string;
        jti?: string;
      }>(token, { secret: this.challengeSecret() });
    } catch {
      throw expired();
    }
    if (p.type !== purpose || !p.sub || !p.jti) throw expired();
    if (this.challenges) {
      const row = await this.challenges.findOne({ where: { jti: p.jti } });
      if (
        !row ||
        row.user_id !== p.sub ||
        row.purpose !== purpose ||
        row.consumed_at ||
        row.expires_at.getTime() <= Date.now() ||
        row.failed_attempts >= MAX_FAILED_ATTEMPTS
      ) {
        throw expired();
      }
    }
    return { userId: p.sub, jti: p.jti };
  }

  async parseChallenge(
    token: string,
    purpose: MfaChallengePurpose,
  ): Promise<string> {
    return (await this.openChallenge(token, purpose)).userId;
  }

  /** Atomically spends a challenge. Exactly one caller can win; a replay gets 401. */
  async consumeChallenge(jti: string): Promise<void> {
    if (!this.challenges) return;
    const res = await this.challenges
      .createQueryBuilder()
      .update(MfaChallenge)
      .set({ consumed_at: () => 'now()' })
      .where(
        'jti = :jti AND consumed_at IS NULL AND expires_at > now() AND failed_attempts < :max',
        { jti, max: MAX_FAILED_ATTEMPTS },
      )
      .execute();
    if ((res.affected ?? 0) !== 1) {
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'The verification step expired. Please sign in again.',
      });
    }
  }

  /** Counts one failed attempt on the challenge (atomic); the fifth burns it. */
  private async failChallenge(jti: string): Promise<void> {
    if (!this.challenges) return;
    await this.challenges.query(
      `UPDATE "mfa_challenges"
          SET "failed_attempts" = "failed_attempts" + 1,
              "consumed_at" = CASE WHEN "failed_attempts" + 1 >= $2 THEN now() ELSE "consumed_at" END
        WHERE "jti" = $1`,
      [jti, MAX_FAILED_ATTEMPTS],
    );
  }

  // ── enrolment ────────────────────────────────────────────────────────────

  async startSetup(userId: string, account: string) {
    const existing = await this.mfa.findOne({ where: { user_id: userId } });
    if (existing?.enabled) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'Two-factor authentication is already enabled.',
      });
    }
    const secret = generateSecret();
    const secret_enc = this.crypto.encrypt(secret);
    if (existing) {
      await this.mfa.update(
        { id: existing.id },
        { secret_enc, last_used_step: null },
      );
    } else {
      await this.mfa.save(
        this.mfa.create({ user_id: userId, secret_enc, enabled: false }),
      );
    }
    return { secret, otpauthUri: otpauthUri(secret, account, ISSUER) };
  }

  /** Confirms the first code, enables the factor, returns the one-time recovery codes. */
  async confirmSetup(
    userId: string,
    code: string,
    challengeJti?: string,
  ): Promise<string[]> {
    const row = await this.mfa.findOne({ where: { user_id: userId } });
    if (!row || row.enabled) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, {
        message: 'No pending two-factor setup.',
      });
    }
    const step = matchStep(this.crypto.decrypt(row.secret_enc), code);
    if (step === null) {
      if (challengeJti) await this.failChallenge(challengeJti);
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, {
        message: 'Invalid verification code.',
      });
    }
    if (challengeJti) await this.consumeChallenge(challengeJti);
    await this.mfa.update(
      { id: row.id },
      {
        enabled: true,
        enrolled_at: new Date(),
        last_used_step: String(step),
        failed_attempts: 0,
      },
    );
    const codes = await this.regenerateRecoveryCodes(userId);
    // A session opened before the factor existed must not outlive enrolment.
    await this.revokeSessions(userId);
    this.logger.log({ event: 'auth.mfa.enrolled', user_id: userId });
    await this.record(userId, 'auth.mfa.enrolled');
    return codes;
  }

  private async regenerateRecoveryCodes(userId: string): Promise<string[]> {
    await this.recovery.delete({ user_id: userId });
    const plain: string[] = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
      const raw = randomBytes(5).toString('hex'); // 40 bits, shown as xxxxx-xxxxx
      plain.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
    }
    for (const c of plain) {
      await this.recovery.save(
        this.recovery.create({
          user_id: userId,
          code_hash: await bcrypt.hash(c, 10),
        }),
      );
    }
    return plain;
  }

  // ── verification ─────────────────────────────────────────────────────────

  /** Accepts a TOTP code or an unused recovery code. Throws on failure; counts and locks. */
  async verify(
    userId: string,
    input: { code?: string; recoveryCode?: string },
    challengeJti?: string,
  ): Promise<void> {
    const row = await this.mfa.findOne({ where: { user_id: userId } });
    if (!row?.enabled) {
      throw new AppError(ErrorCode.UNAUTHORIZED, {
        message: 'Verification failed.',
      });
    }
    if (row.locked_until && row.locked_until.getTime() > Date.now()) {
      throw new AppError(ErrorCode.RATE_LIMITED, {
        message: 'Too many failed attempts. Please try again later.',
      });
    }

    let ok = false;
    if (input.code) {
      const step = matchStep(this.crypto.decrypt(row.secret_enc), input.code);
      const last =
        row.last_used_step === null ? -1 : Number(row.last_used_step);
      if (step !== null && step > last) {
        // atomic claim of the step: a concurrent replay of the same code loses
        const res = await this.mfa
          .createQueryBuilder()
          .update(UserMfa)
          .set({ last_used_step: String(step) })
          .where(
            'id = :id AND (last_used_step IS NULL OR last_used_step < :step)',
            { id: row.id, step },
          )
          .execute();
        ok = (res.affected ?? 0) === 1;
      }
    } else if (input.recoveryCode) {
      ok = await this.consumeRecoveryCode(
        userId,
        input.recoveryCode.trim().toLowerCase(),
      );
    }

    if (!ok) {
      // Atomic increment (F-38): concurrent wrong codes can no longer both read the same count
      // and slip past the limit. The fifth failure locks the factor and resets the counter.
      const res: Array<{ locked: boolean }> = await this.mfa.query(
        `UPDATE "user_mfa"
            SET "failed_attempts" = CASE WHEN "failed_attempts" + 1 >= $2 THEN 0 ELSE "failed_attempts" + 1 END,
                "locked_until" = CASE WHEN "failed_attempts" + 1 >= $2
                                      THEN now() + ($3 * interval '1 minute') ELSE "locked_until" END
          WHERE "id" = $1
        RETURNING ("locked_until" IS NOT NULL AND "locked_until" > now()) AS "locked"`,
        [row.id, MAX_FAILED_ATTEMPTS, LOCK_MINUTES],
      );
      const lock = Array.isArray(res) && (res[0] as any)?.locked === true;
      if (challengeJti) await this.failChallenge(challengeJti);
      this.logger.warn({
        event: 'auth.mfa.failed',
        user_id: userId,
        locked: lock,
      });
      // Single failures stay in the app log; only the lock is a durable event.
      if (lock) await this.record(userId, 'auth.mfa.locked');
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, {
        message: 'Invalid verification code.',
      });
    }
    // Single use: a valid code spends its challenge; a replay of the same challenge loses here.
    if (challengeJti) await this.consumeChallenge(challengeJti);
    await this.mfa.update(
      { id: row.id },
      { failed_attempts: 0, locked_until: null },
    );
  }

  private async consumeRecoveryCode(
    userId: string,
    code: string,
  ): Promise<boolean> {
    const rows = await this.recovery.find({ where: { user_id: userId } });
    for (const r of rows) {
      if (r.used_at) continue;
      if (await bcrypt.compare(code, r.code_hash)) {
        const res = await this.recovery
          .createQueryBuilder()
          .update(UserMfaRecoveryCode)
          .set({ used_at: new Date() })
          .where('id = :id AND used_at IS NULL', { id: r.id })
          .execute();
        if ((res.affected ?? 0) === 1) {
          this.logger.warn({
            event: 'auth.mfa.recovery_code_used',
            user_id: userId,
          });
          await this.record(userId, 'auth.mfa.recovery_code_used');
          return true;
        }
      }
    }
    return false;
  }

  // ── removal ──────────────────────────────────────────────────────────────

  /** Self-service disable: requires a valid current code. */
  async disable(userId: string, code: string): Promise<void> {
    await this.verify(userId, { code });
    await this.clear(userId);
    await this.revokeSessions(userId);
    await this.record(userId, 'auth.mfa.disabled');
  }

  /**
   * Durable record in `audit_logs` (identifiers only, never a code or secret).
   * A write failure is logged and never blocks the security decision it records.
   */
  private async record(userId: string, action: string): Promise<void> {
    try {
      await this.audit.save(
        this.audit.create({
          user: { id: userId } as User,
          action,
          entity_type: 'UserMfa',
          entity_id: userId,
        }),
      );
    } catch (err) {
      this.logger.warn({
        event: 'auth.mfa.audit_write_failed',
        action,
        err: String(err),
      });
    }
  }

  /** Admin-initiated reset by ANOTHER super-admin; audited. No self-bypass path. */
  async adminReset(targetUserId: string, actorUserId: string): Promise<void> {
    if (targetUserId === actorUserId) {
      throw new AppError(ErrorCode.FORBIDDEN, {
        message: 'You cannot reset your own two-factor authentication.',
      });
    }
    await this.clear(targetUserId);
    await this.revokeSessions(targetUserId);
    await this.audit.save(
      this.audit.create({
        user: { id: actorUserId } as User,
        action: 'platform_admin.mfa.reset',
        entity_type: 'UserMfa',
        entity_id: targetUserId,
      }),
    );
  }

  private async clear(userId: string): Promise<void> {
    await this.recovery.delete({ user_id: userId });
    await this.mfa.delete({ user_id: userId });
    this.logger.log({ event: 'auth.mfa.removed', user_id: userId });
  }
}
