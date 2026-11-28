import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ErrorCode } from '../../../common/errors';
import { NphiesPractitionerIdentity } from '../../../entities/Nphies/NphiesPractitionerIdentity';
import { ActivityAuditService } from '../../activity-log/activity-audit.service';
import { NPHIES_REASON, nphiesError } from '../nphies.errors';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PRACTITIONER_AUDIT = {
  REGISTRATION_REVIEWED: 'nphies.practitioner_identity.registration_reviewed',
} as const;

/** What a clinic maintains about a practitioner's NPHIES identity. */
export interface PractitionerIdentityInput {
  practitionerLicenceSystem?: string | null;
  practitionerLicenceValue?: string | null;
  /** An imported specialty code. The coded licence and specialty validation is task T053 (MISS-02). */
  specialtyCodeId?: string | null;
}

/**
 * The link from a clinic's staff member to an NPHIES practitioner identity (spec 020, T047, OD-07).
 *
 * - The link refers to the existing `StaffProfile` BY ID ONLY (no second staff master), and every operation
 *   proves that staff member belongs to the calling tenant first: a foreign or unknown id is a 404
 *   `NPHIES_PRACTITIONER_NOT_FOUND`, which never reveals that the id exists in another clinic.
 * - Practitioner REGISTRATION EVIDENCE (a reference, the reviewer and the date) is recorded by a separate,
 *   audited call, and is never set by maintaining the identity or by an upload (OD-07). It is independent
 *   of the facility licence.
 * - The licence system and the specialty code system are PENDING OQ-PRV-03; no value is invented here.
 */
@Injectable()
export class NphiesPractitionerIdentityService {
  constructor(
    @InjectRepository(NphiesPractitionerIdentity)
    private readonly identities: Repository<NphiesPractitionerIdentity>,
    @InjectDataSource() private readonly db: DataSource,
    private readonly audit: ActivityAuditService,
  ) {}

  async list(tenantId: string): Promise<NphiesPractitionerIdentity[]> {
    return this.identities.find({
      where: { tenantId },
      order: { createdAt: 'ASC' },
    });
  }

  async get(
    tenantId: string,
    staffProfileId: string,
  ): Promise<NphiesPractitionerIdentity> {
    await this.assertStaffInTenant(tenantId, staffProfileId);
    const found = await this.identities.findOne({
      where: { tenantId, staffProfileId },
    });
    if (!found) throw this.notFound();
    return found;
  }

  /**
   * Create or update the identity of one staff member. It never touches the registration evidence: that
   * is only written by {@link recordRegistrationReview}.
   */
  async upsert(
    tenantId: string,
    staffProfileId: string,
    input: PractitionerIdentityInput,
  ): Promise<NphiesPractitionerIdentity> {
    await this.assertStaffInTenant(tenantId, staffProfileId);
    const existing = await this.identities.findOne({
      where: { tenantId, staffProfileId },
    });
    const row =
      existing ??
      this.identities.create({
        tenantId,
        staffProfileId,
        practitionerLicenceSystem: null,
        practitionerLicenceValue: null,
        specialtyCodeId: null,
        registrationEvidenceRef: null,
        registrationReviewedByUserId: null,
        registrationReviewedAt: null,
      });
    if (input.practitionerLicenceSystem !== undefined)
      row.practitionerLicenceSystem = input.practitionerLicenceSystem;
    if (input.practitionerLicenceValue !== undefined)
      row.practitionerLicenceValue = input.practitionerLicenceValue;
    if (input.specialtyCodeId !== undefined)
      row.specialtyCodeId = input.specialtyCodeId;
    try {
      return await this.identities.save(row);
    } catch (err) {
      if ((err as { code?: string }).code === '23503') {
        throw nphiesError(
          ErrorCode.UNPROCESSABLE_ENTITY,
          NPHIES_REASON.CODE_NOT_IMPORTED,
          'The specialty code is not in an imported code list.',
        );
      }
      throw err;
    }
  }

  /**
   * Record that a reviewer examined the practitioner's registration evidence (OD-07). The evidence itself is
   * not stored here, only a reference to it. The reviewer and the time come from the caller, never from the
   * request body, and the call is audited.
   */
  async recordRegistrationReview(
    tenantId: string,
    staffProfileId: string,
    evidenceRef: string,
    reviewerUserId: string,
    now: Date = new Date(),
  ): Promise<NphiesPractitionerIdentity> {
    const row = await this.get(tenantId, staffProfileId);
    row.registrationEvidenceRef = evidenceRef.trim();
    row.registrationReviewedByUserId = reviewerUserId;
    row.registrationReviewedAt = now;
    const saved = await this.identities.save(row);
    await this.audit.record({
      tenantId,
      action: PRACTITIONER_AUDIT.REGISTRATION_REVIEWED,
      entityType: 'NphiesPractitionerIdentity',
      entityId: saved.id,
      actorUserId: reviewerUserId,
      after: { evidenceRef: saved.registrationEvidenceRef },
    });
    return saved;
  }

  async remove(tenantId: string, staffProfileId: string): Promise<void> {
    const row = await this.get(tenantId, staffProfileId);
    await this.identities.delete({ id: row.id, tenantId });
  }

  /** The staff member must exist in THIS tenant (the existing staff table is read by id only). */
  private async assertStaffInTenant(
    tenantId: string,
    staffProfileId: string,
  ): Promise<void> {
    if (!UUID_RE.test(staffProfileId)) throw this.notFound();
    const rows: unknown[] = await this.db.query(
      `SELECT 1 FROM "staff_profiles" WHERE "id" = $1 AND "tenantId" = $2 AND "deleted_at" IS NULL`,
      [staffProfileId, tenantId],
    );
    if (rows.length === 0) throw this.notFound();
  }

  private notFound() {
    return nphiesError(
      ErrorCode.NOT_FOUND,
      NPHIES_REASON.PRACTITIONER_NOT_FOUND,
      'Practitioner not found.',
    );
  }
}
