import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { ClinicalEncounter } from '../../entities/Clinical/ClinicalEncounter';
import { ClinicalEntry } from '../../entities/Clinical/ClinicalEntry';
import { AppointmentStatus, ClinicalEntryKind } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { PERMISSION, ROLE } from '../../rbac/rbac.constants';
import { ActivityAuditService } from '../activity-log/activity-audit.service';

import {
  CLINICAL_AUDIT_ACTION,
  ClinicalRecordService,
  type ClinicalWriteCaller,
} from './clinical-record.service';
import { ClinicalTimelineService } from './clinical-timeline.service';
import { SaveClinicalVisitDto } from './dto/clinical-entry.dto';

/** Statuses a clinician may document against. Everything else is a 409. */
const DOCUMENTABLE: ReadonlySet<AppointmentStatus> = new Set([
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_PROGRESS,
  AppointmentStatus.COMPLETED,
]);

interface VisitEntryView {
  id: string;
  kind: ClinicalEntryKind;
  recordedAt: Date;
  data: Record<string, unknown>;
}

export interface ClinicalVisitContext {
  appointment: {
    id: string;
    status: AppointmentStatus;
    startAt: Date;
    staffName: string | null;
  };
  patient: {
    id: string;
    fullName: string | null;
    gender: string | null;
    dateOfBirth: string | null;
  };
  allergies: Record<string, unknown>[];
  activeMedications: Record<string, unknown>[];
  latestVitals: { recordedAt: Date; data: Record<string, unknown> } | null;
  recentEntries: VisitEntryView[];
  encounterId: string | null;
  /** Entries already saved on THIS visit (re-opening the popup shows them). */
  visitEntries: VisitEntryView[];
}

export interface SaveVisitResult {
  encounterId: string;
  customerId: string;
  created: number;
  /** Entries identical to one this author already saved on the visit - skipped, not re-written. */
  duplicates: number;
  /** The entries this call wrote (not the skipped duplicates), as persisted. */
  entries: VisitEntryView[];
}

const toView = (e: ClinicalEntry): VisitEntryView => ({
  id: e.id,
  kind: e.kind,
  recordedAt: e.recorded_at,
  data: e.data,
});

/**
 * The queue's clinical popup, server side. The CRM composer writes
 * patient-level entries one at a time; a visit started from the queue needs
 * them attached to the APPOINTMENT's encounter. Same tables, same per-kind
 * validation, same nursing rules (delegated to `ClinicalRecordService`) - this
 * class only adds the appointment binding:
 *
 *  - patient, branch and doctor come from the appointment, never the request;
 *  - the caller must be allowed to drive that appointment
 *    (`StaffScopeService.assertMayDriveAppointment`: a doctor reaches only
 *    their own, a foreign id is a 404) and be in the appointment's branch;
 *  - one encounter per appointment (unique partial index), found-or-created
 *    atomically;
 *  - an entry identical to one this author already saved on the visit is not
 *    written again, so a double click or retried request cannot duplicate.
 */
@Injectable()
export class ClinicalVisitService {
  constructor(
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    @InjectRepository(ClinicalEntry)
    private readonly entries: Repository<ClinicalEntry>,
    @InjectRepository(ClinicalEncounter)
    private readonly encounters: Repository<ClinicalEncounter>,
    private readonly dataSource: DataSource,
    private readonly records: ClinicalRecordService,
    private readonly timeline: ClinicalTimelineService,
    private readonly staffScope: StaffScopeService,
    private readonly branchScope: BranchScopeService,
    private readonly activityAudit: ActivityAuditService,
  ) {}

  /**
   * Which appointments the caller may document.
   *
   *  - No appointment permission at all -> 403. A role that only holds a
   *    clinical grant must not reach an appointment by id.
   *  - Tenant-wide `appointments.read` / `appointments.update` (owner, manager,
   *    nurse) -> any appointment of the clinic (branch check follows).
   *  - Otherwise (a doctor: `read_own` and/or `status.update`) -> only the
   *    appointment assigned to the caller's own StaffProfile; anything else is
   *    the same 404 as a missing id. Decided HERE from the permission set, not
   *    from `status.update` alone, so a custom doctor-like role without
   *    `status.update` is still confined.
   */
  private async assertMayDocument(
    tenantId: string,
    actorUserId: string,
    appointmentStaffId: string | null | undefined,
    caller: ClinicalWriteCaller,
  ): Promise<void> {
    if (caller.roles.includes(ROLE.SUPER_ADMIN)) return;
    const has = (p: string) => caller.permissions.includes(p);
    if (
      has(PERMISSION.APPOINTMENTS_READ) ||
      has(PERMISSION.APPOINTMENTS_UPDATE)
    ) {
      return;
    }
    if (
      !has(PERMISSION.APPOINTMENTS_READ_OWN) &&
      !has(PERMISSION.APPOINTMENTS_STATUS_UPDATE)
    ) {
      throw new AppError(ErrorCode.PERMISSION_DENIED);
    }
    const ownStaffId = await this.staffScope.resolveOwnStaffId(
      tenantId,
      actorUserId,
    );
    if (!ownStaffId || ownStaffId !== appointmentStaffId) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }
  }

  /** Tenant-scoped load + the caller's scope checks. A miss and a foreign id look identical (404). */
  private async loadScoped(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
    caller: ClinicalWriteCaller,
  ): Promise<Appointment> {
    const appointment = await this.appointments.findOne({
      where: { id: appointmentId, tenant: { id: tenantId } },
      relations: { customer: true, staff: { user: true }, branch: true },
    });
    if (!appointment) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }
    await this.assertMayDocument(
      tenantId,
      actorUserId,
      appointment.staff?.id,
      caller,
    );
    const ownBranchIds = await this.branchScope.getMembershipBranchIds(
      tenantId,
      actorUserId,
    );
    if (
      ownBranchIds.length > 0 &&
      !ownBranchIds.includes(appointment.branch.id)
    ) {
      throw new AppError(ErrorCode.PERMISSION_DENIED, {
        message: 'This appointment belongs to a different branch',
      });
    }
    return appointment;
  }

  async getContext(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
    caller: ClinicalWriteCaller,
  ): Promise<ClinicalVisitContext> {
    const appointment = await this.loadScoped(
      tenantId,
      actorUserId,
      appointmentId,
      caller,
    );
    const customerId = appointment.customer.id;

    const [allergies, medications, vitals, recent, encounter] =
      await Promise.all([
        this.timeline.getActiveAllergies(tenantId, customerId),
        this.entries.find({
          where: {
            tenant: { id: tenantId },
            customer: { id: customerId },
            kind: ClinicalEntryKind.MEDICATION,
          },
          order: { recorded_at: 'DESC' },
          take: 50,
        }),
        this.entries.findOne({
          where: {
            tenant: { id: tenantId },
            customer: { id: customerId },
            kind: ClinicalEntryKind.VITALS,
          },
          order: { recorded_at: 'DESC' },
        }),
        this.entries
          .createQueryBuilder('e')
          .where('e."tenantId" = :tenantId AND e."customerId" = :customerId', {
            tenantId,
            customerId,
          })
          .andWhere('e.kind IN (:...kinds)', {
            kinds: [ClinicalEntryKind.NOTE, ClinicalEntryKind.DIAGNOSIS],
          })
          .orderBy('e.recorded_at', 'DESC')
          .limit(5)
          .getMany(),
        this.encounters.findOne({
          where: {
            tenant: { id: tenantId },
            appointment: { id: appointmentId },
          },
        }),
      ]);

    const visitEntries = encounter
      ? await this.entries.find({
          where: {
            tenant: { id: tenantId },
            encounter: { id: encounter.id },
          },
          order: { recorded_at: 'ASC' },
        })
      : [];

    return {
      appointment: {
        id: appointment.id,
        status: appointment.status,
        startAt: appointment.start_at,
        staffName: appointment.staff?.user?.full_name ?? null,
      },
      patient: {
        id: customerId,
        fullName: appointment.customer.full_name ?? null,
        gender: appointment.customer.gender ?? null,
        dateOfBirth: appointment.customer.date_of_birth
          ? String(appointment.customer.date_of_birth).slice(0, 10)
          : null,
      },
      allergies,
      activeMedications: medications
        .filter((m) => m.data.active !== false)
        .map((m) => m.data),
      latestVitals: vitals
        ? { recordedAt: vitals.recorded_at, data: vitals.data }
        : null,
      recentEntries: recent.map(toView),
      encounterId: encounter?.id ?? null,
      visitEntries: visitEntries.map(toView),
    };
  }

  async saveVisit(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
    dto: SaveClinicalVisitDto,
    caller: ClinicalWriteCaller,
  ): Promise<SaveVisitResult> {
    // Everything that can reject runs BEFORE the first write (FR-H013).
    for (const e of dto.entries) {
      this.records.assertNursingCreateAllowed(caller, e.kind);
      this.records.validateEntryData(e.kind, e.data);
    }
    const appointment = await this.loadScoped(
      tenantId,
      actorUserId,
      appointmentId,
      caller,
    );
    if (!DOCUMENTABLE.has(appointment.status)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A clinical record cannot be saved for an appointment in status ${appointment.status}`,
        publicContext: { reason: 'APPOINTMENT_NOT_DOCUMENTABLE' },
      });
    }
    const customerId = appointment.customer.id;

    const { encounterId, created } = await this.dataSource.transaction(
      async (manager) => {
        // Atomic find-or-create against UQ_clinical_encounters_appointment.
        await manager
          .createQueryBuilder()
          .insert()
          .into(ClinicalEncounter)
          .values({
            tenant: { id: tenantId },
            customer: { id: customerId },
            appointment: { id: appointmentId },
            branch: { id: appointment.branch.id },
            author: { id: actorUserId },
            occurred_at: new Date(),
          })
          .orIgnore()
          .execute();

        // Lock the encounter row so two concurrent saves serialise their
        // duplicate check instead of both passing it.
        const locked = await manager
          .createQueryBuilder(ClinicalEncounter, 'e')
          .setLock('pessimistic_write')
          .where(
            'e."tenantId" = :tenantId AND e."appointmentId" = :appointmentId',
            { tenantId, appointmentId },
          )
          .getOne();
        if (!locked) {
          throw new AppError(ErrorCode.INTERNAL_ERROR, {
            message: 'Encounter could not be resolved',
          });
        }

        const made: ClinicalEntry[] = [];
        const repo = manager.getRepository(ClinicalEntry);
        for (const e of dto.entries) {
          const dup: unknown[] = await manager.query(
            `SELECT 1 FROM clinical_entries
              WHERE "encounterId" = $1 AND "authorId" = $2 AND kind = $3
                AND data = $4::jsonb AND deleted_at IS NULL
              LIMIT 1`,
            [locked.id, actorUserId, e.kind, JSON.stringify(e.data)],
          );
          if (dup.length > 0) continue;
          made.push(
            await repo.save(
              repo.create({
                tenant: { id: tenantId },
                customer: { id: customerId },
                encounter: { id: locked.id },
                kind: e.kind,
                data: e.data,
                recorded_at: e.recordedAt ? new Date(e.recordedAt) : new Date(),
                author: { id: actorUserId },
              }),
            ),
          );
        }
        return { encounterId: locked.id, created: made };
      },
    );

    for (const saved of created) {
      await this.activityAudit.record({
        tenantId,
        action: CLINICAL_AUDIT_ACTION.ENTRY_CREATED,
        entityType: 'ClinicalEntry',
        entityId: saved.id,
        actorUserId,
        entityLabel: saved.kind,
        after: { kind: saved.kind },
      });
    }

    return {
      encounterId,
      customerId,
      created: created.length,
      duplicates: dto.entries.length - created.length,
      entries: created.map(toView),
    };
  }
}
