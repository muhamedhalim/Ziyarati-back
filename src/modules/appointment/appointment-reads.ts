import {
  And,
  DataSource,
  FindOptionsWhere,
  In,
  IsNull,
  LessThan,
  MoreThanOrEqual,
  Raw,
  Repository,
} from 'typeorm';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { AppointmentHistory } from '../../entities/Calendar&Appointments/AppointmentHistory';
import { AppointmentStatusLog } from '../../entities/Calendar&Appointments/AppointmentStatusLog';
import { AppointmentNote } from '../../entities/Calendar&Appointments/AppointmentNote';
import { AppointmentReschedule } from '../../entities/Calendar&Appointments/AppointmentReschedule';
import { AppointmentCancellation } from '../../entities/Calendar&Appointments/AppointmentCancellation';
import { ScheduledNotification } from '../../entities/Notifications/ScheduledNotification';
import {
  listAppointmentReminders,
  type ReminderView,
} from '../notifications/appointment-reminder-view';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { AppointmentStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import {
  PLATFORM_TIME_ZONE,
  isZonelessIso,
  parseInstantInZone,
} from '../scheduling/timezone.util';
import { isScopedToOwnStaff } from '../../rbac/rbac.constants';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { QueryAppointmentsDto } from './dto/query-appointments.dto';
import { clinicTimezoneOrDefault } from '../tenant/tenant-locale.defaults';
import {
  type AppointmentCaller,
  type TimelineEntry,
} from './appointment.shared';

/**
 * Appointment reads: the scoped list and detail, provider names, notes, the
 * unified timeline and scheduled reminders.
 *
 * Part of `AppointmentsService`, moved out verbatim (audit P-03): the service
 * builds one instance and keeps its constructor and public API.
 */
export class AppointmentReads {
  constructor(
    private readonly appointments: Repository<Appointment>,
    private readonly notes: Repository<AppointmentNote>,
    private readonly history: Repository<AppointmentHistory>,
    private readonly statusLogs: Repository<AppointmentStatusLog>,
    private readonly reschedules: Repository<AppointmentReschedule>,
    private readonly cancellations: Repository<AppointmentCancellation>,
    private readonly scheduledNotifications: Repository<ScheduledNotification>,
    private readonly dataSource: DataSource,
    private readonly branchScope: BranchScopeService,
    private readonly staffScope: StaffScopeService,
  ) {}

  /**
   * Paginated, tenant-scoped list with optional filters.
   *
   * `caller` drives ownership scoping: `isScopedToOwnStaff` (not holding the
   * tenant-wide `appointments.read`) FORCES the staff filter to the caller's
   * own StaffProfile — resolved via `StaffScopeService`, the shared authority
   * also used by `DashboardSummaryService` and `PatientQueueService` — this
   * OVERRIDES whatever `query.staffId` the client sent, so a doctor can never
   * widen their own scope via the query string.
   */
  async findAll(
    tenantId: string,
    query: QueryAppointmentsDto,
    caller: AppointmentCaller,
  ) {
    const where: FindOptionsWhere<Appointment> = { tenant: { id: tenantId } };

    if (isScopedToOwnStaff(caller.permissions)) {
      const ownStaffId = await this.staffScope.resolveOwnStaffId(
        tenantId,
        caller.id,
      );
      if (!ownStaffId) {
        return { data: [], total: 0, page: query.page, limit: query.limit };
      }
      where.staff = { id: ownStaffId };
    } else if (query.staffId) {
      where.staff = { id: query.staffId };
    }

    if (query.status) where.status = query.status;

    // ── Branch authorization, then the branch FILTER ──────────────────────
    // Order matters. `query.branchId` is client input and is only ever a
    // narrowing convenience; the SCOPE below is the boundary. A restricted
    // caller who asks for a foreign branch is refused outright (403) rather
    // than silently served their own — a silent substitution would make the
    // UI show numbers that do not match what was asked for.
    const branchScope = await this.branchScope.resolve(tenantId, caller);
    if (query.branchId) {
      this.branchScope.assertBranchAllowed(branchScope, query.branchId);
      where.branch = { id: query.branchId };
    } else {
      // No requested branch: fall back to the caller's whole scope. For a
      // tenant-wide caller this is `undefined` and the property is never set,
      // so their query plan is byte-identical to before.
      const scoped = this.branchScope.branchFilter(branchScope);
      if (scoped) where.branch = scoped;
    }

    if (query.customerId) where.customer = { id: query.customerId };

    if (query.serviceIds?.length) {
      // `tenant` here is belt-and-suspenders on top of the top-level
      // `where.tenant` scope above: even if a caller passes another clinic's
      // service id, an appointment can never join to it (appointments only
      // ever link services from their own tenant), but pinning it explicitly
      // means this filter's correctness never depends on that write-path
      // invariant holding elsewhere.
      //
      // It must be a SUBQUERY on the id, not a condition on `where.services`: that relation is
      // also LOADED (`relations.services`), so filtering it inside the same join keeps only the
      // matching rows and an appointment with services [A, B] filtered by A would report just
      // [A] (BE-01). The subquery selects which appointments match and leaves the join alone.
      where.id = Raw(
        (alias) =>
          `${alias} IN (SELECT aps."appointmentId" FROM appointment_services aps
             WHERE aps."tenantId" = :svcFilterTenant AND aps."serviceId" IN (:...svcFilterIds))`,
        { svcFilterTenant: tenantId, svcFilterIds: query.serviceIds },
      );
    }

    // Zone-less bounds ("2026-12-01", "2026-12-01T00:00") are the clinic's local
    // day, not UTC midnight — resolved only when one is actually sent, so the
    // common offset-bearing call costs no extra query.
    const zoneless = [query.from, query.to].some((v) => v && isZonelessIso(v));
    const boundZone = zoneless
      ? await this.listBoundZone(tenantId, query.branchId)
      : PLATFORM_TIME_ZONE;
    const fromAt = query.from
      ? parseInstantInZone(query.from, boundZone)
      : undefined;
    const toAt = query.to ? parseInstantInZone(query.to, boundZone) : undefined;

    if (fromAt && toAt) {
      // `to` is exclusive, matching the DTO and the `to`-only branch below.
      where.start_at = And(MoreThanOrEqual(fromAt), LessThan(toAt));
    } else if (fromAt) {
      where.start_at = MoreThanOrEqual(fromAt);
    } else if (toAt) {
      where.start_at = LessThan(toAt);
    }

    const [data, total] = await this.appointments.findAndCount({
      where,
      relations: {
        branch: true,
        customer: true,
        staff: true,
        services: { service: true },
      },
      // `id` breaks ties between appointments sharing a start time (very common), so
      // paginated readers — including the partner API — never see a row twice or miss one.
      order: { start_at: query.order ?? 'DESC', id: query.order ?? 'DESC' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return { data, total, page: query.page, limit: query.limit };
  }

  /**
   * Single appointment with full relations — tenant-scoped (404 otherwise).
   *
   * `caller` is optional so every INTERNAL call site (update/reschedule/
   * cancel/etc., all gated by broader permissions than `appointments.read`)
   * keeps its existing unrestricted behavior. Only the read-only controller
   * routes pass it, to additionally enforce ownership scoping: when the
   * caller holds only `appointments.read_own`, an appointment belonging to a
   * different staff member returns the SAME 404 as a cross-tenant appointment
   * — the established IDOR-safe pattern in this codebase (see StaffController
   * docs) — never a distinguishable "exists but forbidden" response.
   */
  async findOne(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<Appointment> {
    // `withDeleted`: deleting a patient (or removing a doctor) keeps their visits,
    // but TypeORM drops soft-deleted rows from joins. Every status change re-reads
    // the visit here AFTER committing and then needs `customer.id` for its event,
    // so a null patient answered 500 for a change that had in fact been saved.
    // The visit itself must still not be deleted.
    const appointment = await this.appointments.findOne({
      where: { id, tenant: { id: tenantId }, deleted_at: IsNull() },
      relations: {
        branch: true,
        customer: true,
        staff: true,
        services: { service: true },
        booked_by: true,
      },
      withDeleted: true,
    });
    if (!appointment) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }

    if (caller && isScopedToOwnStaff(caller.permissions)) {
      const ownStaffId = await this.staffScope.resolveOwnStaffId(
        tenantId,
        caller.id,
      );
      if (!ownStaffId || appointment.staff?.id !== ownStaffId) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Appointment not found',
        });
      }
    }

    // Branch boundary for a single record (IDOR). 404, not 403: unlike a
    // requested `branchId` filter, the id here identifies a RECORD, and a
    // record outside the caller's branch must be indistinguishable from one
    // that does not exist — the same discipline the ownership check above
    // uses two lines up.
    if (caller) {
      const scope = await this.branchScope.resolve(tenantId, caller);
      if (!this.branchScope.isAllowed(scope, appointment.branch?.id)) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Appointment not found',
        });
      }
    }

    return appointment;
  }

  /**
   * Names the provider on dashboard reads. Loaded apart from the appointments so
   * that only the account's id and full name ever leave the server; a removed
   * staff member still names their past appointments.
   */
  async withStaffNames<T extends { staff?: StaffProfile | null }>(
    tenantId: string,
    rows: T[],
  ): Promise<T[]> {
    const ids = [
      ...new Set(rows.flatMap((r) => (r.staff ? [r.staff.id] : []))),
    ];
    if (!ids.length) return rows;
    const found = await this.appointments.manager.find(StaffProfile, {
      where: { id: In(ids), tenant: { id: tenantId } },
      relations: { user: true },
      select: { id: true, user: { id: true, full_name: true } },
      withDeleted: true,
    });
    const users = new Map(found.map((s) => [s.id, s.user]));
    for (const row of rows) {
      const user = row.staff && users.get(row.staff.id);
      if (row.staff && user) row.staff.user = user;
    }
    return rows;
  }

  async listNotes(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<AppointmentNote[]> {
    await this.findOne(tenantId, id, caller); // throws 404 if not owned & caller lacks full read
    return this.notes.find({
      where: { appointment: { id }, tenant: { id: tenantId } },
      relations: { user: true },
      order: { created_at: 'DESC' },
    });
  }

  // ───────────────────────────── Timeline ────────────────────────────────── //

  /** Unified, chronological audit trail merged from every audit table. */
  async getTimeline(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<TimelineEntry[]> {
    const appointment = await this.findOne(tenantId, id, caller);

    const scope = { appointment: { id }, tenant: { id: tenantId } } as const;

    const [history, statusLogs, notes, reschedules, cancellations] =
      await Promise.all([
        this.history.find({ where: scope, order: { created_at: 'ASC' } }),
        this.statusLogs.find({ where: scope, order: { created_at: 'ASC' } }),
        this.notes.find({
          where: scope,
          relations: { user: true },
          order: { created_at: 'ASC' },
        }),
        this.reschedules.find({
          where: scope,
          relations: { rescheduled_by: true },
          order: { created_at: 'ASC' },
        }),
        this.cancellations.find({
          where: scope,
          relations: { cancelled_by: true },
          order: { created_at: 'ASC' },
        }),
      ]);

    const entries: TimelineEntry[] = [
      {
        type: 'created',
        at: appointment.created_at,
        data: { status: AppointmentStatus.PENDING_PAYMENT },
      },
      ...history.map<TimelineEntry>((h) => ({
        type: 'history',
        at: h.created_at,
        data: {
          oldStatus: h.old_status,
          newStatus: h.new_status,
          note: h.note,
          changedBy: h.changed_by,
        },
      })),
      ...statusLogs.map<TimelineEntry>((s) => ({
        type: 'status_log',
        at: s.created_at,
        data: { status: s.status, triggeredBy: s.triggered_by },
      })),
      ...notes.map<TimelineEntry>((n) => ({
        type: 'note',
        at: n.created_at,
        data: { content: n.content, author: n.user?.id },
      })),
      ...reschedules.map<TimelineEntry>((r) => ({
        type: 'reschedule',
        at: r.created_at,
        data: { reason: r.reason, by: r.rescheduled_by?.id },
      })),
      ...cancellations.map<TimelineEntry>((c) => ({
        type: 'cancellation',
        at: c.created_at,
        data: {
          reason: c.reason,
          by: c.cancelled_by?.id,
          refundAmount: c.refund_amount,
        },
      })),
    ];

    return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  // ───────────────────────────── Reminders ───────────────────────────────── //

  /**
   * Spec 014 (Clinic Platform Completion) — T055 (S3, FR-M015). Projects
   * from `scheduled_notifications` filtered by the `source_ref` convention
   * `ReminderSchedulerService` writes under (`appointment-reminder:{id}:%`)
   * — no new storage. Reuses `findOne`'s existing tenant/ownership check
   * (cross-tenant → 404) exactly like `getTimeline` above.
   */
  async listReminders(
    tenantId: string,
    id: string,
    caller?: AppointmentCaller,
  ): Promise<ReminderView[]> {
    await this.findOne(tenantId, id, caller);

    return listAppointmentReminders(this.scheduledNotifications, tenantId, id);
  }

  // ─────────────────── Payment outcome (system-triggered) ────────────────── //

  /**
   * Zone used to read a zone-less list bound: the filtered branch's zone, else
   * the tenant's default, else Asia/Riyadh.
   */
  private async listBoundZone(
    tenantId: string,
    branchId?: string,
  ): Promise<string> {
    const branch = branchId
      ? await this.dataSource.getRepository(Branch).findOne({
          where: { id: branchId, tenant: { id: tenantId } },
          select: { id: true, timezone: true },
        })
      : null;
    if (branch?.timezone) return clinicTimezoneOrDefault(null, branch.timezone);
    const tenant = await this.dataSource.getRepository(Tenant).findOne({
      where: { id: tenantId },
      select: { id: true, default_timezone: true },
    });
    return clinicTimezoneOrDefault(tenant?.default_timezone);
  }
}
