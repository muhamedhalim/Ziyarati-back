import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { ActivityAuditService } from '../activity-log/activity-audit.service';

export interface ClinicSpecialtyOption {
  id: string;
  slug: string;
  nameEn: string;
  nameAr: string;
  /** The clinic is listed under this specialty. */
  selected: boolean;
  /** Set by ZiyaraTech (a platform correction): shown, but the clinic cannot remove it. */
  locked: boolean;
}

/** Most specialties one clinic may list (the catalogue is ~20). */
export const MAX_CLINIC_SPECIALTIES = 30;

/**
 * Settings audit 2026-12-11 (T-04) — the clinic's own marketplace specialties
 * (`tenant_specialties`), chosen under Settings → Profile.
 *
 * Before this, only a super admin could write them (`platform/specialties`), so
 * a new clinic could never meet the listing readiness item `SPECIALTY` — while
 * the checklist told it to "choose your specialties under Settings → Profile".
 * Specialties also drive the public search filter.
 *
 * One source of truth, three provenances: `DERIVED` (backfill from services),
 * `CLINIC` (chosen here) and `ASSERTED` (platform correction). The clinic's
 * save REPLACES its own selection — `DERIVED` and `CLINIC` rows not chosen are
 * removed — but never touches an `ASSERTED` row, which it cannot remove.
 *
 * Tenant from the caller's context only; every statement is tenant-scoped.
 */
@Injectable()
export class TenantSpecialtiesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly activityAudit: ActivityAuditService,
  ) {}

  /** The active catalogue, with this clinic's selection (an inactive one still shows while selected). */
  async list(tenantId: string): Promise<{ items: ClinicSpecialtyOption[] }> {
    const rows: Array<{
      id: string;
      slug: string;
      name_en: string;
      name_ar: string;
      provenance: string | null;
    }> = await this.dataSource.query(
      `SELECT sp.id, sp.slug, sp.name_en, sp.name_ar, ts.provenance
         FROM specialties sp
         LEFT JOIN tenant_specialties ts
           ON ts."specialtyId" = sp.id AND ts."tenantId" = $1
        WHERE sp.is_active = true OR ts.id IS NOT NULL
        ORDER BY sp.sort_order ASC, sp.name_en ASC`,
      [tenantId],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        nameEn: r.name_en,
        nameAr: r.name_ar,
        selected: r.provenance !== null,
        locked: r.provenance === 'ASSERTED',
      })),
    };
  }

  async replace(
    tenantId: string,
    specialtyIds: string[],
    actorUserId?: string,
  ): Promise<{ items: ClinicSpecialtyOption[] }> {
    const ids = [...new Set(specialtyIds)];
    if (ids.length > 0) {
      const found: Array<{ id: string }> = await this.dataSource.query(
        `SELECT id FROM specialties WHERE id = ANY($1::uuid[]) AND is_active = true`,
        [ids],
      );
      if (found.length !== ids.length) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: 'One or more specialties do not exist or are not offered',
          publicContext: { reason: 'UNKNOWN_SPECIALTY' },
        });
      }
    }

    const { before, after } = await this.dataSource.transaction(async (m) => {
      // Serialises two saves of the same clinic (the unique index is the backstop).
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `tenant_specialties:${tenantId}`,
      ]);
      const current: Array<{ specialtyId: string }> = await m.query(
        `SELECT "specialtyId" FROM tenant_specialties WHERE "tenantId" = $1`,
        [tenantId],
      );
      await m.query(
        `DELETE FROM tenant_specialties
          WHERE "tenantId" = $1
            AND provenance <> 'ASSERTED'::tenant_specialty_provenance_enum
            AND NOT ("specialtyId" = ANY($2::uuid[]))`,
        [tenantId, ids],
      );
      if (ids.length > 0) {
        await m.query(
          `INSERT INTO tenant_specialties ("tenantId", "specialtyId", provenance)
           SELECT $1, unnest($2::uuid[]), 'CLINIC'::tenant_specialty_provenance_enum
           ON CONFLICT ("tenantId", "specialtyId") DO NOTHING`,
          [tenantId, ids],
        );
      }
      const next: Array<{ specialtyId: string }> = await m.query(
        `SELECT "specialtyId" FROM tenant_specialties WHERE "tenantId" = $1`,
        [tenantId],
      );
      const b = current.map((r) => r.specialtyId).sort();
      const a = next.map((r) => r.specialtyId).sort();
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        // An approved listing goes back to the reviewers' re-check queue, as for
        // any other edit to what the public page shows.
        await m.query(
          `UPDATE clinic_marketplace_listings SET needs_recheck = true
            WHERE tenant_id = $1 AND status = 'APPROVED'`,
          [tenantId],
        );
      }
      return { before: b, after: a };
    });

    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await this.activityAudit.record({
        tenantId,
        actorUserId,
        action: 'tenant.specialties_updated',
        entityType: 'tenant_specialties',
        entityId: tenantId,
        before: { specialtyIds: before },
        after: { specialtyIds: after },
      });
    }
    return this.list(tenantId);
  }
}
