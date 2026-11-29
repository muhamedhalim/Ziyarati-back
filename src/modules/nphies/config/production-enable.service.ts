import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { resolveLogVersion } from '../../../common/logging/log-config';
import { AuditLog } from '../../../entities/Auth&RBAC/AuditLog';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { NPHIES_REASON, isUuid, nphiesError } from '../nphies.errors';
import type { ProductionSwitchDto } from './dto/production-enable.dto';

/**
 * The request and the approvals are activity-log events (OD-08, RD-16: no new table). The two named in the decision keep
 * their upper-case names; the outcome events follow the dotted convention of `NPHIES_PROFILE_AUDIT`.
 */
export const NPHIES_PRODUCTION_AUDIT = {
  REQUESTED: 'NPHIES_PROD_ENABLE_REQUESTED',
  APPROVED: 'NPHIES_PROD_ENABLE_APPROVED',
  ENABLED: 'nphies.provider_profile.production_enabled',
  DISABLED: 'nphies.provider_profile.production_disabled',
} as const;

/** Two approvals from two different authorised users (D-PROD-01, OD-08). */
export const REQUIRED_PRODUCTION_APPROVALS = 2;

export interface ProductionEnableState {
  profileId: string;
  productionEnabled: boolean;
  /** `PENDING_APPROVAL` while a request is open and has fewer than the required distinct approvals. */
  state: 'ENABLED' | 'PENDING_APPROVAL' | 'DISABLED';
  approvals: number;
  approvalsRequired: number;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

const refuse = (detail: string) =>
  nphiesError(
    ErrorCode.CONFLICT,
    NPHIES_REASON.PRODUCTION_ENABLE_REFUSED,
    'Production cannot be enabled for this profile.',
    { detail },
  );

interface OpenRequest {
  requestedBy: string;
  approvers: string[];
}

/**
 * Platform: enable and disable `production_enabled` (spec 020, T170-T172; R-36; Principle C).
 *
 * ENABLE is a two-step, four-eyes act. `request` records who asks and why; `approve` records one approval per user; the
 * flag flips on the approval that makes the second DISTINCT approver. The initiator may approve too but can never be the
 * only approver, and the same user approving twice is refused. Every call re-checks the gates:
 *  - the profile is the PRODUCTION profile and is not already on,
 *  - the facility licence is verified and today is inside its recorded validity dates (T046, OD-07),
 *  - the running version equals the certified version recorded for the vendor, strictly (R-36; any exception waits on
 *    OQ-ID-03). With no certified version recorded, or an unresolved running version, it is ALWAYS refused.
 *
 * Events are written STRICTLY, in the same transaction, from the authenticated principal: unlike a best-effort audit
 * line, an enable that could not be recorded does not happen. The profile row is locked for the transaction, so two
 * concurrent approvals cannot both pass. Events carry ids, codes and evidence references only (no PHI, no secret). The
 * flag is never writable through the tenant API (T046) and nothing here contacts NPHIES.
 */
@Injectable()
export class NphiesProductionEnableService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  /** The configured certified version, or null when none is recorded. */
  private certifiedVersion(): string | null {
    const v = (
      this.config.get<string>('NPHIES_CERTIFIED_VERSION') ?? ''
    ).trim();
    return v === '' ? null : v;
  }

  private assertGates(profile: NphiesProviderProfile, now: Date): void {
    if (profile.environment !== 'production') {
      throw refuse('NOT_A_PRODUCTION_PROFILE');
    }
    if (profile.productionEnabled) throw refuse('ALREADY_ENABLED');
    if (!profile.licenceVerifiedAt) throw refuse('LICENCE_NOT_VERIFIED');
    const today = isoDay(now);
    if (
      !profile.licenceValidFrom ||
      !profile.licenceValidUntil ||
      today < profile.licenceValidFrom ||
      today > profile.licenceValidUntil
    ) {
      throw refuse('LICENCE_OUTSIDE_VALIDITY');
    }
    const certified = this.certifiedVersion();
    if (!certified) throw refuse('CERTIFIED_VERSION_NOT_RECORDED');
    const running = resolveLogVersion(process.env);
    if (running === 'unknown') throw refuse('RUNNING_VERSION_UNRESOLVED');
    if (running !== certified) throw refuse('VERSION_NOT_CERTIFIED');
  }

  private async lockProfile(
    m: EntityManager,
    profileId: string,
  ): Promise<NphiesProviderProfile> {
    const profile = isUuid(profileId)
      ? await m.findOne(NphiesProviderProfile, {
          where: { id: profileId },
          lock: { mode: 'pessimistic_write' },
        })
      : null;
    if (!profile) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PROFILE_NOT_FOUND,
        'NPHIES provider profile not found.',
      );
    }
    return profile;
  }

  private async record(
    m: EntityManager,
    profile: NphiesProviderProfile,
    action: string,
    actorUserId: string,
    values: Record<string, unknown>,
  ): Promise<void> {
    await m.save(
      AuditLog,
      m.create(AuditLog, {
        tenant: { id: profile.tenantId },
        user: { id: actorUserId },
        branch: profile.branchId ? { id: profile.branchId } : undefined,
        action,
        entity_type: 'NphiesProviderProfile',
        entity_id: profile.id,
        entity_label: profile.displayName?.slice(0, 160),
        new_values: values,
      } as Partial<AuditLog>),
    );
  }

  /** The open request (if any) and the approver ids after it. Read inside the caller's transaction. */
  private async openRequest(
    m: EntityManager,
    profile: NphiesProviderProfile,
  ): Promise<OpenRequest | null> {
    const rows: Array<{ action: string; user_id: string | null }> =
      await m.query(
        `SELECT action, "userId" AS user_id
           FROM audit_logs
          WHERE "tenantId" = $1 AND entity_type = 'NphiesProviderProfile' AND entity_id = $2
            AND action = ANY($3)
          ORDER BY created_at ASC, id ASC`,
        [profile.tenantId, profile.id, Object.values(NPHIES_PRODUCTION_AUDIT)],
      );
    let open: OpenRequest | null = null;
    for (const r of rows) {
      if (r.action === NPHIES_PRODUCTION_AUDIT.REQUESTED) {
        open = { requestedBy: r.user_id ?? '', approvers: [] };
      } else if (r.action === NPHIES_PRODUCTION_AUDIT.APPROVED) {
        if (open && r.user_id && !open.approvers.includes(r.user_id)) {
          open.approvers.push(r.user_id);
        }
      } else {
        open = null; // ENABLED or DISABLED closes the request
      }
    }
    return open;
  }

  private view(
    profile: NphiesProviderProfile,
    open: { approvers: string[] } | null,
  ): ProductionEnableState {
    return {
      profileId: profile.id,
      productionEnabled: profile.productionEnabled,
      state: profile.productionEnabled
        ? 'ENABLED'
        : open
          ? 'PENDING_APPROVAL'
          : 'DISABLED',
      approvals: open?.approvers.length ?? 0,
      approvalsRequired: REQUIRED_PRODUCTION_APPROVALS,
    };
  }

  /** Step 1: record the request. Never flips the flag. */
  async request(
    profileId: string,
    dto: ProductionSwitchDto,
    actorUserId: string,
    now: Date = new Date(),
  ): Promise<ProductionEnableState> {
    return this.dataSource.transaction(async (m) => {
      const profile = await this.lockProfile(m, profileId);
      this.assertGates(profile, now);
      if (await this.openRequest(m, profile)) {
        throw refuse('REQUEST_ALREADY_OPEN');
      }
      await this.record(
        m,
        profile,
        NPHIES_PRODUCTION_AUDIT.REQUESTED,
        actorUserId,
        {
          reasonCode: dto.reasonCode,
          evidenceRefs: dto.evidenceRefs,
          approvalsRequired: REQUIRED_PRODUCTION_APPROVALS,
        },
      );
      return this.view(profile, { approvers: [] });
    });
  }

  /** Step 2: one approval by one user. The call that records the second DISTINCT approver flips the flag. */
  async approve(
    profileId: string,
    actorUserId: string,
    now: Date = new Date(),
  ): Promise<ProductionEnableState> {
    return this.dataSource.transaction(async (m) => {
      const profile = await this.lockProfile(m, profileId);
      this.assertGates(profile, now);
      const open = await this.openRequest(m, profile);
      if (!open) throw refuse('NO_OPEN_REQUEST');
      if (open.approvers.includes(actorUserId)) {
        throw refuse('ALREADY_APPROVED_BY_THIS_USER');
      }
      await this.record(
        m,
        profile,
        NPHIES_PRODUCTION_AUDIT.APPROVED,
        actorUserId,
        { requestedBy: open.requestedBy },
      );
      const approvers = [...open.approvers, actorUserId];
      if (approvers.length < REQUIRED_PRODUCTION_APPROVALS) {
        return this.view(profile, { approvers });
      }
      profile.productionEnabled = true;
      await m.save(NphiesProviderProfile, profile);
      await this.record(
        m,
        profile,
        NPHIES_PRODUCTION_AUDIT.ENABLED,
        actorUserId,
        { requestedBy: open.requestedBy, approvers },
      );
      return this.view(profile, { approvers });
    });
  }

  /**
   * Containment (b) in R-24: stop production transmissions for ONE profile. One platform user is enough (stopping is the
   * safe direction), a reason code and an evidence reference are required, and it also closes an open enable request.
   * The ledger is untouched; held messages resume on a later re-enable.
   */
  async disable(
    profileId: string,
    dto: ProductionSwitchDto,
    actorUserId: string,
  ): Promise<ProductionEnableState> {
    return this.dataSource.transaction(async (m) => {
      const profile = await this.lockProfile(m, profileId);
      const open = await this.openRequest(m, profile);
      if (!profile.productionEnabled && !open) {
        return this.view(profile, null); // already off, nothing pending: idempotent
      }
      profile.productionEnabled = false;
      await m.save(NphiesProviderProfile, profile);
      await this.record(
        m,
        profile,
        NPHIES_PRODUCTION_AUDIT.DISABLED,
        actorUserId,
        { reasonCode: dto.reasonCode, evidenceRefs: dto.evidenceRefs },
      );
      return this.view(profile, null);
    });
  }
}
