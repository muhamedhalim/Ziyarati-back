import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesProviderProfile } from '../../../entities/Nphies/NphiesProviderProfile';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { isUuid, NPHIES_REASON, nphiesError } from '../nphies.errors';
import type {
  ChangeLicenceDto,
  VerifyLicenceDto,
} from './dto/platform-profile.dto';

export type NphiesEnvironment = 'simulated' | 'oba' | 'production';

/** Audit actions (additive only, Principle XX). Not in the clinic activity allow-list: platform-only. */
export const NPHIES_PROFILE_AUDIT = {
  CREATED: 'nphies.provider_profile.create',
  UPDATED: 'nphies.provider_profile.update',
  LICENCE_VERIFIED: 'nphies.provider_profile.licence_verified',
  LICENCE_CHANGED: 'nphies.provider_profile.licence_changed',
  BRANCH_FLAG_CHANGED: 'nphies.provider_profile.branch_flag_changed',
} as const;

/** Statuses from which the licence and the branch are locked against tenant edits ("REGISTERED or later"). */
export const LICENCE_LOCKED_STATUSES: ReadonlySet<string> = new Set([
  'REGISTERED',
  'OBA_CERTIFIED',
  'ACTIVATION_PENDING',
  'ACTIVE',
  'SUSPENDED',
]);

/** What a clinic may change on its own profile. `production_enabled`, the status and the verification are never here. */
export interface TenantProfilePatch {
  displayName?: string;
  providerType?: string | null;
  claimIdentifierSystem?: string | null;
  episodeIdentifierSystem?: string | null;
  invoiceIdentifierSystem?: string | null;
  licenceSystem?: string;
  licenceValue?: string;
  branchId?: string | null;
}

const PATCH_COLUMNS: Readonly<
  Record<keyof TenantProfilePatch, keyof NphiesProviderProfile>
> = {
  displayName: 'displayName',
  providerType: 'providerType',
  claimIdentifierSystem: 'claimIdentifierSystem',
  episodeIdentifierSystem: 'episodeIdentifierSystem',
  invoiceIdentifierSystem: 'invoiceIdentifierSystem',
  licenceSystem: 'licenceSystem',
  licenceValue: 'licenceValue',
  branchId: 'branchId',
};
const LICENCE_FIELDS = ['licenceSystem', 'licenceValue', 'branchId'] as const;

/** The three ids a claim must agree on (spec 020, research R-13, task T045). */
export interface ClaimBranchTriple {
  appointmentBranchId: string | null | undefined;
  claimBranchId: string | null | undefined;
  profile: Pick<NphiesProviderProfile, 'id' | 'branchId'>;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Provider profiles for NPHIES (spec 020, T045 and T046).
 *
 * A clinic holds one provider profile per environment, either at TENANT level (`branchId` null: one licence
 * for the whole clinic) or at BRANCH level (one licence per facility). Which one NPHIES requires is the
 * open question OQ-PRV-01, so BOTH are supported and a branch-level profile wins over the tenant-level one.
 *
 * Every tenant read and write is scoped by a tenant id that callers take from `TenantContextService`, never
 * from request input (Principle LXXXIX). The platform operations below take the profile id alone, because
 * a super admin acts across tenants; they derive the tenant from the profile and audit under it.
 * Nothing here contacts NPHIES.
 */
@Injectable()
export class NphiesProviderProfileService {
  constructor(
    @InjectRepository(NphiesProviderProfile)
    private readonly profiles: Repository<NphiesProviderProfile>,
    private readonly audit: ActivityAuditService,
  ) {}

  /**
   * The profile that applies to a branch in an environment: the branch's own profile when one exists,
   * otherwise the clinic-level profile. Refuses when neither exists.
   */
  async resolveForBranch(
    tenantId: string,
    environment: NphiesEnvironment,
    branchId: string | null | undefined,
  ): Promise<NphiesProviderProfile> {
    if (branchId) {
      const own = await this.profiles.findOne({
        where: { tenantId, environment, branchId },
      });
      if (own) return own;
    }
    const clinicLevel = await this.profiles.findOne({
      where: { tenantId, environment, branchId: IsNull() },
    });
    if (clinicLevel) return clinicLevel;
    throw nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.PROFILE_NOT_FOUND,
      'No NPHIES provider profile is configured for this branch.',
    );
  }

  /** One profile of this tenant by id. A foreign or unknown id is a 404 (never reveals another tenant). */
  async getForTenant(
    tenantId: string,
    id: string,
  ): Promise<NphiesProviderProfile> {
    const profile = isUuid(id)
      ? await this.profiles.findOne({ where: { id, tenantId } })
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

  /**
   * A branch must belong to the clinic the profile belongs to. The database foreign key only proves the branch EXISTS, so
   * without this a clinic could attach another clinic's branch (a cross-tenant reference). A foreign or unknown branch is
   * the same 400 as a missing one: it never reveals that the other clinic's branch exists.
   */
  private async assertBranchInTenant(
    tenantId: string,
    branchId: string | null | undefined,
  ): Promise<void> {
    if (!branchId) return;
    const rows: unknown[] = isUuid(branchId)
      ? await this.profiles.manager.query(
          `SELECT 1 FROM branches WHERE id = $1 AND "tenantId" = $2`,
          [branchId, tenantId],
        )
      : [];
    if (rows.length === 0) {
      throw nphiesError(
        ErrorCode.BAD_REQUEST,
        NPHIES_REASON.BRANCH_MISMATCH,
        'The branch does not exist in this clinic.',
      );
    }
  }

  /**
   * Create a profile through the TENANT API (T179). It starts DRAFT with every switch OFF (`production_enabled` and
   * `branch_enabled` are never inputs). A licence already registered in that environment, or an environment that already
   * has a profile at that scope, is a 409; a branch that is not this clinic's is a 400. Audited with ids and field names.
   */
  async createForTenant(
    tenantId: string,
    input: {
      environment: NphiesEnvironment;
      displayName: string;
      licenceSystem: string;
      licenceValue: string;
      providerType?: string | null;
      branchId?: string | null;
    },
    actorUserId: string | null,
  ): Promise<NphiesProviderProfile> {
    await this.assertBranchInTenant(tenantId, input.branchId);
    let saved: NphiesProviderProfile;
    try {
      saved = await this.profiles.save(
        this.profiles.create({
          tenantId,
          environment: input.environment,
          displayName: input.displayName.trim(),
          licenceSystem: input.licenceSystem.trim(),
          licenceValue: input.licenceValue.trim(),
          providerType: input.providerType?.trim() || null,
          branchId: input.branchId ?? null,
          status: 'DRAFT',
          productionEnabled: false,
          branchEnabled: false,
        }),
      );
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === '23505') {
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.PROFILE_LICENCE_LOCKED,
          'A profile for this environment and scope, or this licence, already exists.',
        );
      }
      if (code === '23503') {
        throw nphiesError(
          ErrorCode.BAD_REQUEST,
          NPHIES_REASON.BRANCH_MISMATCH,
          'The branch does not exist in this clinic.',
        );
      }
      throw err;
    }
    await this.audit.record({
      tenantId,
      action: NPHIES_PROFILE_AUDIT.CREATED,
      entityType: 'NphiesProviderProfile',
      entityId: saved.id,
      actorUserId,
      branchId: saved.branchId,
      entityLabel: saved.displayName,
      after: { environment: saved.environment, status: saved.status },
    });
    return saved;
  }

  /** The clinic's own profiles, newest scope first. Tenant scoped by the caller's context id. */
  async listForTenant(tenantId: string): Promise<NphiesProviderProfile[]> {
    return this.profiles.find({
      where: { tenantId },
      order: { environment: 'ASC', createdAt: 'ASC' },
    });
  }

  /**
   * Edit a profile through the TENANT API (T046, R-36). Once the profile is REGISTERED or later the licence
   * system, the licence value and the branch cannot change here: the request is refused with 409
   * `NPHIES_PROFILE_LICENCE_LOCKED` BEFORE anything is written, so nothing changes. The verification fields,
   * `production_enabled` and the status are not part of the patch type and are refused if sent anyway.
   */
  async updateForTenant(
    tenantId: string,
    id: string,
    patch: TenantProfilePatch,
    actorUserId: string | null,
  ): Promise<NphiesProviderProfile> {
    const unknown = Object.keys(patch).filter((k) => !(k in PATCH_COLUMNS));
    if (unknown.length > 0) {
      throw nphiesError(
        ErrorCode.BAD_REQUEST,
        NPHIES_REASON.FIELD_NOT_WRITABLE,
        'These fields cannot be changed through the clinic API.',
        { fields: unknown },
      );
    }
    const profile = await this.getForTenant(tenantId, id);
    if (LICENCE_LOCKED_STATUSES.has(profile.status)) {
      const changed = LICENCE_FIELDS.filter(
        (f) => f in patch && patch[f] !== profile[f],
      );
      if (changed.length > 0) {
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.PROFILE_LICENCE_LOCKED,
          'The licence and the branch of a registered profile can only be changed by the platform.',
          { fields: changed },
        );
      }
    }

    // After the licence lock: a locked profile answers 409 first, as before. A branch of another clinic is a 400.
    if ('branchId' in patch && patch.branchId !== profile.branchId) {
      await this.assertBranchInTenant(tenantId, patch.branchId);
    }

    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const key of Object.keys(patch) as Array<keyof TenantProfilePatch>) {
      const column = PATCH_COLUMNS[key];
      const value = patch[key] as unknown;
      if (value === undefined || profile[column] === value) continue;
      before[key] = profile[column];
      after[key] = value;
      (profile as unknown as Record<string, unknown>)[column] = value;
    }
    if (Object.keys(after).length === 0) return profile;
    const saved = await this.profiles.save(profile);
    await this.audit.record({
      tenantId,
      action: NPHIES_PROFILE_AUDIT.UPDATED,
      entityType: 'NphiesProviderProfile',
      entityId: saved.id,
      actorUserId,
      branchId: saved.branchId,
      entityLabel: saved.displayName,
      // field names only: licence ids are not secrets, but no value is needed to prove who changed what
      before: { fields: Object.keys(before) },
      after: { fields: Object.keys(after) },
    });
    return saved;
  }

  /**
   * The clinic's own NPHIES switch for one profile's scope (the branch, or the whole clinic for a profile with no
   * branch). It is NOT `production_enabled` and does not touch it, and turning it on never makes anything sendable
   * by itself: the transmit guard still requires the tenant entitlement, the tenant feature grant and (in
   * production) `production_enabled`, and re-reads every one of them at send time. Turning it off stops sending at
   * once and changes no message state and no resend budget. Audited in both directions; the profile is looked up
   * with the tenant id, so another clinic's profile is "not found".
   */
  async setBranchEnabled(
    tenantId: string,
    id: string,
    enabled: boolean,
    actorUserId: string | null,
  ): Promise<NphiesProviderProfile> {
    const profile = await this.getForTenant(tenantId, id);
    if (profile.branchEnabled === enabled) return profile;
    const before = profile.branchEnabled;
    profile.branchEnabled = enabled;
    const saved = await this.profiles.save(profile);
    await this.audit.record({
      tenantId,
      action: NPHIES_PROFILE_AUDIT.BRANCH_FLAG_CHANGED,
      entityType: 'NphiesProviderProfile',
      entityId: saved.id,
      actorUserId,
      branchId: saved.branchId,
      entityLabel: saved.displayName,
      before: { branchEnabled: before },
      after: { branchEnabled: enabled },
    });
    return saved;
  }

  /**
   * Platform: record the verification of the facility licence (T046, OD-07). The reviewer supplies what the
   * licence says; the identifier must be the profile's own, the validity period must be sensible and must
   * contain today, and an evidence reference is required. This is the ONLY writer of `licence_verified_at`;
   * an upload never sets it. No government registry is queried and none is claimed.
   */
  async verifyLicence(
    profileId: string,
    dto: VerifyLicenceDto,
    reviewerUserId: string,
    now: Date = new Date(),
  ): Promise<NphiesProviderProfile> {
    const profile = await this.getById(profileId);
    const refuse = (detail: string) =>
      nphiesError(
        ErrorCode.UNPROCESSABLE_ENTITY,
        NPHIES_REASON.LICENCE_NOT_VERIFIABLE,
        'The licence cannot be verified.',
        { detail },
      );
    if (dto.licenceValue.trim() !== profile.licenceValue) {
      throw refuse('LICENCE_ID_MISMATCH');
    }
    if (dto.validFrom > dto.validUntil) throw refuse('INVALID_PERIOD');
    const today = isoDay(now);
    if (today < dto.validFrom) throw refuse('NOT_YET_VALID');
    if (today > dto.validUntil) throw refuse('EXPIRED');

    profile.licenceIssuingAuthority = dto.issuingAuthority.trim();
    profile.licenceFacilityName = dto.facilityName.trim();
    profile.licenceValidFrom = dto.validFrom;
    profile.licenceValidUntil = dto.validUntil;
    profile.licenceVerifiedAt = now;
    profile.licenceVerifiedByUserId = reviewerUserId;
    profile.licenceVerificationRef = dto.evidenceRef.trim();
    const saved = await this.profiles.save(profile);
    await this.audit.record({
      tenantId: saved.tenantId,
      action: NPHIES_PROFILE_AUDIT.LICENCE_VERIFIED,
      entityType: 'NphiesProviderProfile',
      entityId: saved.id,
      actorUserId: reviewerUserId,
      branchId: saved.branchId,
      entityLabel: saved.displayName,
      after: {
        licenceValidFrom: dto.validFrom,
        licenceValidUntil: dto.validUntil,
        evidenceRef: saved.licenceVerificationRef,
      },
    });
    return saved;
  }

  /**
   * Platform: change a locked licence or branch, with a reason and an evidence reference (T046, R-36). The
   * change CLEARS the verification and the licence details that described the old licence, so the new one must
   * be verified again before production can be enabled.
   */
  async changeLicence(
    profileId: string,
    dto: ChangeLicenceDto,
    actorUserId: string,
  ): Promise<NphiesProviderProfile> {
    const profile = await this.getById(profileId);
    if (dto.branchId !== undefined && dto.branchId !== null) {
      await this.assertBranchInTenant(profile.tenantId, dto.branchId);
    }
    const before = {
      licenceSystem: profile.licenceSystem,
      licenceValue: profile.licenceValue,
      branchId: profile.branchId,
      verified: profile.licenceVerifiedAt !== null,
    };
    profile.licenceSystem = dto.licenceSystem.trim();
    profile.licenceValue = dto.licenceValue.trim();
    if (dto.branchId !== undefined) profile.branchId = dto.branchId;
    profile.licenceIssuingAuthority = null;
    profile.licenceFacilityName = null;
    profile.licenceValidFrom = null;
    profile.licenceValidUntil = null;
    profile.licenceVerifiedAt = null;
    profile.licenceVerifiedByUserId = null;
    profile.licenceVerificationRef = null;
    let saved: NphiesProviderProfile;
    try {
      saved = await this.profiles.save(profile);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw nphiesError(
          ErrorCode.CONFLICT,
          NPHIES_REASON.PROFILE_LICENCE_LOCKED,
          'That licence or branch is already registered in this environment.',
        );
      }
      if ((err as { code?: string }).code === '23503') {
        throw nphiesError(
          ErrorCode.BAD_REQUEST,
          NPHIES_REASON.BRANCH_MISMATCH,
          'The branch does not exist.',
        );
      }
      throw err;
    }
    await this.audit.record({
      tenantId: saved.tenantId,
      action: NPHIES_PROFILE_AUDIT.LICENCE_CHANGED,
      entityType: 'NphiesProviderProfile',
      entityId: saved.id,
      actorUserId,
      branchId: saved.branchId,
      entityLabel: saved.displayName,
      before,
      after: {
        licenceSystem: saved.licenceSystem,
        licenceValue: saved.licenceValue,
        branchId: saved.branchId,
        verified: false,
        reason: dto.reason,
        evidenceRef: dto.evidenceRef,
      },
    });
    return saved;
  }

  private async getById(id: string): Promise<NphiesProviderProfile> {
    const profile = await this.profiles.findOne({ where: { id } });
    if (!profile) {
      throw nphiesError(
        ErrorCode.NOT_FOUND,
        NPHIES_REASON.PROFILE_NOT_FOUND,
        'NPHIES provider profile not found.',
      );
    }
    return profile;
  }
}

/**
 * The branch rule for a claim: the claim's branch = the appointment's branch = the profile's branch.
 * A tenant-level profile (no branch) applies to every branch of the clinic, so it imposes no branch of
 * its own; a branch-level profile imposes its branch. A missing branch is a mismatch, never a pass.
 */
export function assertClaimBranchConsistency(t: ClaimBranchTriple): void {
  const { appointmentBranchId, claimBranchId, profile } = t;
  const mismatch = (detail: string) =>
    nphiesError(
      ErrorCode.CONFLICT,
      NPHIES_REASON.BRANCH_MISMATCH,
      'The claim, the appointment and the provider profile must belong to the same branch.',
      { detail },
    );
  if (!appointmentBranchId || !claimBranchId) {
    throw mismatch('BRANCH_MISSING');
  }
  if (claimBranchId !== appointmentBranchId) {
    throw mismatch('CLAIM_BRANCH_DIFFERS_FROM_APPOINTMENT');
  }
  if (profile.branchId && profile.branchId !== appointmentBranchId) {
    throw mismatch('PROFILE_BRANCH_DIFFERS_FROM_APPOINTMENT');
  }
}
