import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { ClinicalEncounter } from '../../entities/Clinical/ClinicalEncounter';
import { ClinicalEntry } from '../../entities/Clinical/ClinicalEntry';
import { ClinicalEntryRevision } from '../../entities/Clinical/ClinicalEntryRevision';
import { ClinicalEntryKind } from '../../entities/enums';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { Customer } from '../../entities/CRM/Customer';
import { User } from '../../entities/Auth&RBAC/User';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { AppError, ErrorCode } from '../../common/errors';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';

import {
  CreateClinicalEncounterDto,
  CreateClinicalEntryDto,
  CorrectClinicalEntryDto,
} from './dto/clinical-entry.dto';
import {
  ClinicalNoteDataDto,
  ClinicalDiagnosisDataDto,
  ClinicalMedicationDataDto,
  ClinicalAllergyDataDto,
  ClinicalVitalsDataDto,
} from './dto/clinical-entry-data.dto';
import { parsePlatformInstant } from '../scheduling/timezone.util';

/** Additive only — mirrors `APPOINTMENT_AUDIT_ACTION`'s convention. Both
 *  values are on the Activity allow-list; before this writer existed they
 *  were listed there with nothing writing them. */
export const CLINICAL_AUDIT_ACTION = {
  ENTRY_CREATED: 'clinical.entry.created',
  ENTRY_CORRECTED: 'clinical.entry.corrected',
} as const;

const DATA_DTO_BY_KIND: Record<ClinicalEntryKind, new () => object> = {
  [ClinicalEntryKind.NOTE]: ClinicalNoteDataDto,
  [ClinicalEntryKind.DIAGNOSIS]: ClinicalDiagnosisDataDto,
  [ClinicalEntryKind.MEDICATION]: ClinicalMedicationDataDto,
  [ClinicalEntryKind.ALLERGY]: ClinicalAllergyDataDto,
  [ClinicalEntryKind.VITALS]: ClinicalVitalsDataDto,
};

/**
 * Entry kinds a `clinical.records.nursing` holder (without `.manage`) may
 * create, and the only kinds they may correct — see the permission's own
 * docblock in rbac.constants.ts. DIAGNOSIS/MEDICATION/ALLERGY stay
 * `.manage`-only: a nurse must never author or approve a diagnosis or a
 * prescription/treatment plan.
 */
const NURSING_ENTRY_KINDS: ReadonlySet<ClinicalEntryKind> = new Set([
  ClinicalEntryKind.NOTE,
  ClinicalEntryKind.VITALS,
]);

/**
 * The caller's identity for the nursing/manage split below. Routes reach
 * this service only after `PermissionsGuard` admits at least one of
 * `clinical.records.manage` / `clinical.records.nursing` (or super_admin) —
 * see `ClinicalController`'s `@RequireAnyPermission`. This service still
 * re-derives which one, because "admitted the route" and "may create a
 * DIAGNOSIS" are different questions.
 */
export interface ClinicalWriteCaller {
  roles: readonly string[];
  permissions: readonly string[];
}

/**
 * Spec 014 (Clinic Platform Completion) — T107 (US6, FR-H001–H003, FR-H008,
 * FR-H009, FR-H013, FR-H014).
 *
 * Creates, corrects and soft-deletes clinical entries and encounters. Every
 * write validates `data` against the DTO its `kind` selects — a rejected
 * input is stored NOWHERE (FR-H013): validation runs entirely before any
 * repository call. The author is always server-set from the authenticated
 * principal (`actorUserId`), never read from the request body.
 */
@Injectable()
export class ClinicalRecordService {
  constructor(
    @InjectRepository(ClinicalEncounter)
    private readonly encounters: Repository<ClinicalEncounter>,
    @InjectRepository(ClinicalEntry)
    private readonly entries: Repository<ClinicalEntry>,
    @InjectRepository(ClinicalEntryRevision)
    private readonly revisions: Repository<ClinicalEntryRevision>,
    // Tenant-existence checks only (see assertBelongsToTenant) — never
    // written through.
    @InjectRepository(Customer)
    private readonly customers: Repository<Customer>,
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    @InjectRepository(Branch)
    private readonly branches: Repository<Branch>,
    private readonly dataSource: DataSource,
    /** Clinic-wide activity trail. Clinical WRITES are auditable actions; the
     *  high-volume clinical READS deliberately go to `clinical_access_logs`
     *  instead (FR-H012) and never reach the Activity surface. */
    private readonly activityAudit: ActivityAuditService,
  ) {}

  /**
   * True for super_admin (role-identity bypass, mirroring `PermissionsGuard`
   * itself) or a caller holding the full `clinical.records.manage` grant.
   * Everything this returns `false` for is restricted to the nursing subset
   * below — never silently treated as "no access", since the route only
   * ever admits a caller holding at least one of the two permissions.
   */
  private hasFullClinicalAccess(caller: ClinicalWriteCaller): boolean {
    return (
      caller.roles.includes(ROLE.SUPER_ADMIN) ||
      caller.permissions.includes(PERMISSION.CLINICAL_RECORDS_MANAGE)
    );
  }

  /**
   * Create-time gate for a nursing-only caller (FR-scope: D4). A DIAGNOSIS,
   * MEDICATION or ALLERGY entry — or an encounter, which has no `kind` of
   * its own and is create-only regardless of kind — created by a
   * `.manage` holder passes through unchecked; a nursing-only caller may
   * create only NOTE/VITALS.
   */
  assertNursingCreateAllowed(
    caller: ClinicalWriteCaller,
    kind: ClinicalEntryKind,
  ): void {
    if (this.hasFullClinicalAccess(caller)) return;
    if (NURSING_ENTRY_KINDS.has(kind)) return;
    throw new AppError(ErrorCode.PERMISSION_DENIED, {
      message: `Nursing staff may only record NOTE or VITALS entries, not ${kind}`,
    });
  }

  /**
   * Correction-time gate for a nursing-only caller: the entry's KIND must be
   * one they could have created, AND they must be its original author —
   * this is what makes `clinical.records.nursing` ownership-scoped on
   * correction (see OWNERSHIP_SCOPED_PERMISSIONS in rbac.constants.ts). A
   * nursing-only caller may never correct a doctor's NOTE, nor their own
   * DIAGNOSIS-kind entry (which they could not have created in the first
   * place, but might exist from before the role held only `.manage`).
   */
  private assertNursingCorrectAllowed(
    caller: ClinicalWriteCaller,
    entry: ClinicalEntry,
    actorUserId: string,
  ): void {
    if (this.hasFullClinicalAccess(caller)) return;
    const kindAllowed = NURSING_ENTRY_KINDS.has(entry.kind);
    const isOwnEntry = entry.author?.id === actorUserId;
    if (kindAllowed && isOwnEntry) return;
    throw new AppError(ErrorCode.PERMISSION_DENIED, {
      message:
        'Nursing staff may only correct their own NOTE or VITALS entries',
    });
  }

  /**
   * Tenant-existence guard for a client-supplied id on a clinical CREATE —
   * `customerId`, and (when given) `appointmentId`/`branchId`. Previously
   * these were attached to the new row unchecked (a plain FK reference), so
   * a fabricated or cross-tenant id would either violate the FK constraint
   * with a raw 500 or, worse, silently succeed if the id happened to exist
   * in another tenant with no FK to catch it. 404 (not 403): from the
   * caller's point of view a foreign id is indistinguishable from one that
   * does not exist, matching this module's own IDOR convention elsewhere
   * (see the controller's docblock).
   */
  private async assertBelongsToTenant(
    tenantId: string,
    refs: { customerId: string; appointmentId?: string; branchId?: string },
  ): Promise<void> {
    const customerOk = await this.customers.exists({
      where: { id: refs.customerId, tenant: { id: tenantId } },
    });
    if (!customerOk) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Customer not found for this clinic',
      });
    }
    if (refs.appointmentId) {
      const appointmentOk = await this.appointments.exists({
        where: { id: refs.appointmentId, tenant: { id: tenantId } },
      });
      if (!appointmentOk) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Appointment not found for this clinic',
        });
      }
    }
    if (refs.branchId) {
      const branchOk = await this.branches.exists({
        where: { id: refs.branchId, tenant: { id: tenantId } },
      });
      if (!branchOk) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Branch not found for this clinic',
        });
      }
    }
  }

  /** Validates `data` against its kind's DTO. Throws BAD_REQUEST on the FIRST violation — nothing is stored on a rejected input. */
  validateEntryData(
    kind: ClinicalEntryKind,
    data: Record<string, unknown>,
  ): void {
    const DtoClass = DATA_DTO_BY_KIND[kind];
    const instance = plainToInstance(DtoClass, data, {
      excludeExtraneousValues: false,
    });
    const errors = validateSync(instance, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    if (errors.length > 0) {
      const messages = errors.flatMap((e) =>
        Object.values(e.constraints ?? {}),
      );
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Invalid ${kind.toLowerCase()} entry: ${messages.join('; ')}`,
      });
    }
  }

  /**
   * No nursing/manage kind split here — an encounter has no `kind` of its
   * own (D5: nurses may open/record patient-level visits), so any caller
   * the route admits (holds `.manage` OR `.nursing`) may create one.
   */
  async createEncounter(
    tenantId: string,
    customerId: string,
    actorUserId: string,
    dto: CreateClinicalEncounterDto,
  ): Promise<ClinicalEncounter> {
    await this.assertBelongsToTenant(tenantId, {
      customerId,
      appointmentId: dto.appointmentId,
      branchId: dto.branchId,
    });
    const encounter = this.encounters.create({
      tenant: { id: tenantId } as Tenant,
      customer: { id: customerId } as Customer,
      appointment: dto.appointmentId
        ? ({ id: dto.appointmentId } as Appointment)
        : undefined,
      branch: dto.branchId ? ({ id: dto.branchId } as Branch) : undefined,
      author: { id: actorUserId } as User,
      occurred_at: dto.occurredAt ? parsePlatformInstant(dto.occurredAt) : new Date(),
      summary: dto.summary,
    });
    return this.encounters.save(encounter);
  }

  /** `encounterId` omitted → a patient-level entry (e.g. a standing allergy with no visit). */
  async createEntry(
    tenantId: string,
    customerId: string,
    actorUserId: string,
    dto: CreateClinicalEntryDto,
    caller: ClinicalWriteCaller,
    encounterId?: string,
  ): Promise<ClinicalEntry> {
    this.assertNursingCreateAllowed(caller, dto.kind);
    this.validateEntryData(dto.kind, dto.data);
    await this.assertBelongsToTenant(tenantId, { customerId });

    const entry = this.entries.create({
      tenant: { id: tenantId } as Tenant,
      customer: { id: customerId } as Customer,
      encounter: encounterId
        ? ({ id: encounterId } as ClinicalEncounter)
        : undefined,
      kind: dto.kind,
      data: dto.data,
      recorded_at: dto.recordedAt ? parsePlatformInstant(dto.recordedAt) : new Date(),
      author: { id: actorUserId } as User,
    });
    const saved = await this.entries.save(entry);

    // Activity trail, after the write succeeded. `entityLabel` is the entry
    // KIND ("DIAGNOSIS"), never any of `data`'s clinical content — the
    // Activity log records THAT a clinical entry was written and by whom,
    // which is the accountability question, and nothing about what it says.
    await this.activityAudit.record({
      tenantId,
      action: CLINICAL_AUDIT_ACTION.ENTRY_CREATED,
      entityType: 'ClinicalEntry',
      entityId: saved.id,
      actorUserId,
      entityLabel: saved.kind,
      after: { kind: saved.kind },
    });

    return saved;
  }

  /**
   * Correction (FR-H008/H009): the prior payload is written to
   * `clinical_entry_revisions` in the SAME transaction as the update.
   * A stale `dto.version` is rejected with 409 BEFORE any write — an
   * explicit check against the client's own view, backed by TypeORM's
   * `@VersionColumn` save-time check as defense-in-depth against a tighter
   * concurrent race between the read and the write.
   */
  async correctEntry(
    tenantId: string,
    entryId: string,
    actorUserId: string,
    dto: CorrectClinicalEntryDto,
    caller: ClinicalWriteCaller,
  ): Promise<ClinicalEntry> {
    const corrected = await this.dataSource.transaction(async (manager) => {
      const entryRepo = manager.getRepository(ClinicalEntry);
      const entry = await entryRepo.findOne({
        where: { id: entryId, tenant: { id: tenantId } },
        // `author` is needed for the nursing-caller ownership check below —
        // a `.manage` caller / super_admin never reads it.
        relations: { author: true },
      });
      if (!entry) {
        throw new AppError(ErrorCode.NOT_FOUND, { message: 'Entry not found' });
      }
      this.assertNursingCorrectAllowed(caller, entry, actorUserId);
      if (entry.version !== dto.version) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'This entry was modified by someone else. Reload and try again.',
        });
      }

      this.validateEntryData(entry.kind, dto.data);

      await manager.getRepository(ClinicalEntryRevision).save(
        manager.getRepository(ClinicalEntryRevision).create({
          tenant: { id: tenantId } as Tenant,
          entry: { id: entryId } as ClinicalEntry,
          previous_data: entry.data,
          changed_by: { id: actorUserId } as User,
        }),
      );

      entry.data = dto.data;
      return entryRepo.save(entry);
    });

    // After the correction transaction commits. A correction to a clinical
    // record is exactly the kind of action an owner must be able to review —
    // but the trail records only that it happened, never the prior or new
    // clinical content (the full prior payload lives in
    // `clinical_entry_revisions`, which is access-controlled separately).
    await this.activityAudit.record({
      tenantId,
      action: CLINICAL_AUDIT_ACTION.ENTRY_CORRECTED,
      entityType: 'ClinicalEntry',
      entityId: corrected.id,
      actorUserId,
      entityLabel: corrected.kind,
      after: { kind: corrected.kind, version: corrected.version },
    });

    return corrected;
  }

  /** Soft delete only (FR-H014) — clinical content is never destroyed. */
  async softDeleteEntry(tenantId: string, entryId: string): Promise<void> {
    const entry = await this.entries.findOne({
      where: { id: entryId, tenant: { id: tenantId } },
    });
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Entry not found' });
    }
    await this.entries.softDelete(entry.id);
  }

  /** `GET /clinical/encounters/:id`. Cross-tenant is a 404, indistinguishable from non-existent. */
  async getEncounter(tenantId: string, id: string): Promise<ClinicalEncounter> {
    const encounter = await this.encounters.findOne({
      where: { id, tenant: { id: tenantId } },
      relations: {
        author: true,
        appointment: true,
        branch: true,
        customer: true,
      },
    });
    if (!encounter) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Encounter not found',
      });
    }
    return encounter;
  }

  /** `GET /clinical/entries/:id/revisions` — append-only history, newest first. */
  async listRevisions(
    tenantId: string,
    entryId: string,
  ): Promise<ClinicalEntryRevision[]> {
    const entry = await this.entries.findOne({
      where: { id: entryId, tenant: { id: tenantId } },
    });
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Entry not found' });
    }
    return this.revisions.find({
      where: { entry: { id: entryId } },
      relations: { changed_by: true },
      order: { created_at: 'DESC' },
    });
  }

  /** `GET /clinical/entries/:id` — used by the controller to resolve `customerId` for the access-log write. */
  async getEntry(tenantId: string, entryId: string): Promise<ClinicalEntry> {
    const entry = await this.entries.findOne({
      where: { id: entryId, tenant: { id: tenantId } },
      relations: { customer: true, author: true },
    });
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Entry not found' });
    }
    return entry;
  }
}
