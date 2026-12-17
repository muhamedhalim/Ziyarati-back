import { Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import {
  And,
  In,
  IsNull,
  LessThan,
  MoreThanOrEqual,
  Not,
  Repository,
} from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';

import { QueueEntry } from '../../entities/Calendar&Appointments/QueueEntry';
import { Appointment } from '../../entities/Calendar&Appointments/Appointment';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { Customer } from '../../entities/CRM/Customer';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import { AppointmentStatus, QueueState } from '../../entities/enums';
import { fromCents, toCents } from '../../common/utils/money.util';
import { AppError, ErrorCode } from '../../common/errors';
import { QueueEntryChangedEvent } from '../../events/queue.events';
import {
  AppointmentsService,
  type AppointmentCaller,
} from '../appointment/appointment.service';
import {
  zonedYmd,
  safeZone,
  zonedDayBoundsUtc,
  PLATFORM_TIME_ZONE,
} from '../scheduling/timezone.util';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { isScopedToOwnStaff } from '../../rbac/rbac.constants';
import type { AppointmentCapabilities } from '../appointment/appointment-capabilities';
import { CheckInQueueDto } from './dto/check-in-queue.dto';
import { QueryQueueDto } from './dto/query-queue.dto';
import { QueryQueueDayDto } from './dto/query-queue-day.dto';
import { orderDayRows, type QueueAttendance } from './queue-day';
import { orderQueueEntries, type OrderableQueueEntry } from './queue-ordering';

/** Additive only. On the Activity allow-list since T023 — this is the writer
 *  that entry had been missing. */
export const QUEUE_AUDIT_ACTION = {
  PATIENT_CHECKED_IN: 'queue.patient_checked_in',
} as const;

/** FR-Q007 — checking in a terminal appointment is refused. */
const TERMINAL_APPOINTMENT_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.CANCELLED,
  AppointmentStatus.NO_SHOW,
];

/** Unresolved-at-day-close states — see `closeUnresolvedEntries` (T174). */
const UNRESOLVED_STATES: QueueState[] = [
  QueueState.NOT_ARRIVED,
  QueueState.WAITING,
  QueueState.CALLED,
  QueueState.IN_CONSULTATION,
  QueueState.SKIPPED,
];

/** Terminal queue states — no further transition, never re-claimed. */
const TERMINAL_QUEUE_STATES: QueueState[] = [
  QueueState.COMPLETED,
  QueueState.CANCELLED,
  QueueState.NO_SHOW,
];

/**
 * Every queue read that needs a visit's patient or doctor.
 *
 * Deleting a patient or removing a staff member is a SOFT delete that keeps
 * their visits, and TypeORM leaves soft-deleted rows out of joined relations:
 * without `withDeleted` the relation is null, and one such visit turned the
 * whole day's board into a 500. `withDeleted` also lifts the filter from the
 * visit itself, so each query states `deleted_at: IsNull()` for it.
 */
const KEEP_DELETED_PEOPLE = { withDeleted: true } as const;
const NOT_DELETED = { deleted_at: IsNull() };

/** Postgres unique_violation (23505), however the driver wraps it. */
function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; driverError?: { code?: string } };
  return e?.code === '23505' || e?.driverError?.code === '23505';
}

export interface QueueEntryView {
  id: string;
  position: number | null;
  state: QueueState;
  /** NULL only for a patient skipped before arrival (`NOT_ARRIVED`). */
  arrivedAt: Date | null;
  waitingMinutes: number;
  customer: { id: string; fullName: string };
  staff: { id: string; name: string } | null;
  appointment: {
    id: string;
    startAt: Date;
    status: AppointmentStatus;
    paymentStatus: string;
  };
  blocked?: {
    reason: 'AWAITING_CONFIRMATION';
    requires: 'CONFIRM_APPOINTMENT';
  };
  /** What the caller may do with this visit's money; set at the response boundary. */
  capabilities?: Omit<AppointmentCapabilities, 'canCreatePaymentLink'>;
}

export interface QueueListResult {
  data: QueueEntryView[];
  total: number;
  page: number;
  limit: number;
  asOf: string;
  /**
   * The staff scope actually applied — 'OWN' when the caller holds only
   * `appointments.read_own` (their entries only, `dto.staffId` ignored) and
   * 'ALL' when they hold the tenant-wide `appointments.read` (`dto.staffId`,
   * if given, is honored as a filter). Echoed back so the UI states the
   * truth rather than guessing, mirroring `DashboardSummary.scope`.
   */
  scope: { staff: 'ALL' | 'OWN' };
}

/** The visit's invoice, as far as the board needs it (financial — redacted for callers who may not see money). */
export interface QueueDayInvoice {
  id: string;
  number: string;
  paymentStatus: string;
  total: number;
  paid: number;
  balanceDue: number;
}

export interface QueueDayRow {
  appointmentId: string;
  /** The live queue entry, if the patient has been marked arrived. */
  entryId: string | null;
  attendance: QueueAttendance;
  position: number | null;
  arrivedAt: Date | null;
  /** Skipped: sits behind everyone not skipped (before AND after arrival). */
  movedToBack: boolean;
  /**
   * The visit is assigned to the caller's OWN enabled medical profile: they are
   * its treating provider (a doctor, or an owner who gives care). Holding
   * tenant-wide appointment permissions never makes this true by itself.
   */
  callerIsProvider: boolean;
  /** The visit's live invoice, or null when none was issued yet. */
  invoice: QueueDayInvoice | null;
  waitingMinutes: number;
  /** `nationalId` is withheld at the response boundary from callers without `crm.customers.read`. */
  customer: { id: string; fullName: string; nationalId?: string | null };
  staff: { id: string; name: string } | null;
  appointment: {
    id: string;
    startAt: Date;
    endAt: Date;
    status: AppointmentStatus;
    paymentStatus: string;
    /** The consultation fee stored on the visit (server snapshot), shown in the Mark-as-paid dialog. */
    totalAmount: number | null;
    currency: string;
  };
  blocked?: {
    reason: 'AWAITING_CONFIRMATION';
    requires: 'CONFIRM_APPOINTMENT';
  };
  /** What the caller may do with this visit's money; set at the response boundary. */
  capabilities?: AppointmentCapabilities;
}

export interface QueueDayResult {
  data: QueueDayRow[];
  /** Branch-local day shown (YYYY-MM-DD). */
  date: string;
  timezone: string;
  /** True when `date` is the branch's current day; attendance actions need it. */
  isToday: boolean;
  asOf: string;
  scope: { staff: 'ALL' | 'OWN' };
}

/**
 * Spec 014 (Clinic Platform Completion) — T169/T170 (US10, data-model.md
 * §4). Queue management does NOT replace the appointment lifecycle
 * (FR-Q004): every transition that has an appointment-side equivalent is
 * driven through the EXISTING, UNCHANGED `AppointmentsService.changeStatus`
 * — never a duplicated write. `ALLOWED_TRANSITIONS` on the appointment side
 * is never widened (R10).
 *
 * Ordering of "claim the queue transition" vs. "drive the appointment":
 * every queue-entry state change is claimed FIRST via a conditional
 * `UPDATE … WHERE state = :from` (checked by affected-row count, never
 * read-then-write — T170/FR-Q009). Only the request that WINS that claim
 * goes on to call `changeStatus`, so `changeStatus` is invoked AT MOST ONCE
 * per queue action even when two callers race — this is what makes T166's
 * single-write property (exactly one status log / history row / event per
 * completion) hold under concurrency, not merely in the single-caller case.
 */
@Injectable()
export class PatientQueueService {
  constructor(
    @InjectRepository(QueueEntry)
    private readonly entries: Repository<QueueEntry>,
    @InjectRepository(Appointment)
    private readonly appointments: Repository<Appointment>,
    @InjectRepository(Branch)
    private readonly branches: Repository<Branch>,
    private readonly appointmentsService: AppointmentsService,
    private readonly activityAudit: ActivityAuditService,
    private readonly branchScope: BranchScopeService,
    /** The one authority on "which StaffProfile, if any, IS this caller". */
    private readonly staffScope: StaffScopeService,
    /** Optional so hand-built test instances need not supply it; the app always does. */
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** Post-commit notice for a transition that changes no appointment status. */
  private emitEntryChanged(
    tenantId: string,
    appointmentId: string,
    action: QueueEntryChangedEvent['action'],
  ): void {
    this.events?.emit(
      QueueEntryChangedEvent.eventName,
      new QueueEntryChangedEvent(tenantId, appointmentId, action),
    );
  }

  // ───────────────────────────── Check-in ────────────────────────────────── //

  /**
   * FR-Q001/FR-Q005/FR-Q006/FR-Q007/FR-Q007a. An appointment still
   * `PENDING_PAYMENT` IS accepted — a patient at the desk is never turned
   * away by a payment state — but the returned view carries `blocked` so the
   * queue surfaces the confirmation requirement explicitly.
   */
  async checkIn(
    tenantId: string,
    actorUserId: string,
    dto: CheckInQueueDto,
  ): Promise<QueueEntryView> {
    const appointment = await this.appointments.findOne({
      where: {
        id: dto.appointmentId,
        tenant: { id: tenantId },
        branch: NOT_DELETED,
        ...NOT_DELETED,
      },
      relations: { branch: true, customer: true, staff: { user: true } },
      ...KEEP_DELETED_PEOPLE,
    });
    if (!appointment) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }

    // A provider (doctor) may check in only an appointment assigned to them —
    // the same 404 as a missing appointment, before any state is inspected.
    await this.staffScope.assertMayDriveAppointment(
      tenantId,
      appointment.staff?.id,
    );

    // FR-Q007 — cancelled / completed / no-show appointments are refused.
    if (TERMINAL_APPOINTMENT_STATUSES.includes(appointment.status)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A ${appointment.status} appointment cannot be checked in`,
      });
    }

    // FR-Q006 — refused when the appointment's branch differs from the
    // caller's own branch. A tenant-wide caller (no branch_users rows at
    // all) may check in at any of their tenant's branches.
    const ownBranchIds = await this.resolveOwnBranchIds(tenantId, actorUserId);
    if (
      ownBranchIds.length > 0 &&
      !ownBranchIds.includes(appointment.branch.id)
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This appointment belongs to a different branch than the one performing the check-in',
        publicContext: { reason: 'WRONG_BRANCH' },
      });
    }

    const businessDate = zonedYmd(
      new Date(),
      safeZone(appointment.branch.timezone),
    );
    const arrivedAt = new Date();

    // FR-Q005 — a second concurrent check-in for the SAME appointment fails
    // at the database (`UQ_queue_entries_appointment_live`, a partial unique
    // index over live states), mapped by the global TypeORM error mapper to
    // a clean 409 (`CONSTRAINT_MESSAGES` in typeorm-error.mapper.ts) — never
    // an application-level pre-check, which would race.
    //
    // A patient skipped BEFORE arriving already has a NOT_ARRIVED row: arriving
    // converts it in place (keeping `moved_to_back_at`, so they join the back
    // of the waiting line) rather than inserting a second live row.
    let entryId = await this.convertNotArrived(
      tenantId,
      appointment.id,
      arrivedAt,
    );
    if (!entryId) {
      try {
        const saved = await this.entries.save(
          this.entries.create({
            tenant: { id: tenantId } as Tenant,
            branch: { id: appointment.branch.id } as Branch,
            appointment: { id: appointment.id } as Appointment,
            customer: { id: appointment.customer.id } as Customer,
            staff: { id: appointment.staff.id } as StaffProfile,
            business_date: businessDate,
            state: QueueState.WAITING,
            arrived_at: arrivedAt,
          }),
        );
        entryId = saved.id;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // A concurrent skip-before-arrival inserted the NOT_ARRIVED row
        // between our two statements: convert it, else it really is a repeat.
        entryId = await this.convertNotArrived(
          tenantId,
          appointment.id,
          arrivedAt,
        );
        if (!entryId) throw err;
      }
    }

    // Re-fetch with full relations rather than building the view off `saved`
    // directly: `.save()` returns the entity with relations set to the bare
    // `{ id }` stubs it was created with (e.g. `saved.customer.full_name` is
    // undefined), which would render a blank customer/staff name on the
    // check-in response. `reload` (used by every transition method below)
    // fetches the entry back with `customer`/`staff.user` populated.
    // Activity trail, after the check-in row exists. A check-in is a real
    // front-desk action with a branch and an actor; the label is the treating
    // staff member (an employee), never the patient (ActivityAuditService).
    await this.activityAudit.record({
      tenantId,
      action: QUEUE_AUDIT_ACTION.PATIENT_CHECKED_IN,
      entityType: 'QueueEntry',
      entityId: entryId,
      actorUserId,
      branchId: appointment.branch.id,
      entityLabel: appointment.staff?.user?.full_name ?? null,
      after: { appointmentId: appointment.id, businessDate },
    });
    this.emitEntryChanged(tenantId, appointment.id, 'CHECKED_IN');

    return this.reload(tenantId, entryId);
  }

  /**
   * NOT_ARRIVED → WAITING for one appointment (the patient arrived after being
   * skipped). One conditional UPDATE; returns the entry id, or null when the
   * appointment has no NOT_ARRIVED row. `moved_to_back_at` is left untouched.
   */
  private async convertNotArrived(
    tenantId: string,
    appointmentId: string,
    arrivedAt: Date,
  ): Promise<string | null> {
    const res = await this.entries
      .createQueryBuilder()
      .update(QueueEntry)
      .set({ state: QueueState.WAITING, arrived_at: arrivedAt })
      .where(
        '"tenantId" = :tenantId AND "appointmentId" = :appointmentId AND state = :notArrived',
        { tenantId, appointmentId, notArrived: QueueState.NOT_ARRIVED },
      )
      .returning('id')
      .execute();
    const rows = res.raw as Array<{ id: string }> | undefined;
    return rows?.[0]?.id ?? null;
  }

  // ───────────────────────────── Read ────────────────────────────────────── //

  /**
   * FR-Q008/FR-Q013/FR-Q014. `branchId` is mandatory — a queue is always one
   * branch's one day.
   *
   * Staff scoping: a `caller` holding only `appointments.read_own` (today:
   * `doctor`) is FORCED to their own StaffProfile — resolved via
   * `StaffScopeService`, never trusted from `dto.staffId` — exactly mirroring
   * `AppointmentsService.findAll`'s ownership scope. `dto.staffId` is
   * silently overridden in that case, never rejected, so a doctor narrowing
   * an already-own-scoped view via the query string is a harmless no-op
   * rather than an error. A caller with no StaffProfile at all sees an empty
   * queue — the same fail-closed answer `findAll` gives.
   */
  async list(
    tenantId: string,
    caller: AppointmentCaller,
    dto: QueryQueueDto,
  ): Promise<QueueListResult> {
    const branch = await this.branches.findOne({
      where: { id: dto.branchId, tenant: { id: tenantId } },
    });
    if (!branch) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
    }
    await this.assertOwnBranch(tenantId, caller.id, branch.id);

    const ownScoped = isScopedToOwnStaff(caller.permissions);
    const ownStaffId = ownScoped
      ? await this.staffScope.resolveOwnStaffId(tenantId, caller.id)
      : null;

    const page = dto.page ?? 1;
    const limit = dto.limit ?? 200;
    if (ownScoped && !ownStaffId) {
      return {
        data: [],
        total: 0,
        page,
        limit,
        asOf: new Date().toISOString(),
        scope: { staff: 'OWN' },
      };
    }

    const businessDate =
      dto.date ?? zonedYmd(new Date(), safeZone(branch.timezone));

    const rows = await this.entries.find({
      where: {
        tenant: { id: tenantId },
        branch: { id: branch.id },
        business_date: businessDate,
        appointment: NOT_DELETED,
        // A patient skipped before arrival is not in the live queue yet.
        state: Not(QueueState.NOT_ARRIVED),
        ...(ownScoped
          ? { staff: { id: ownStaffId as string } }
          : dto.staffId
            ? { staff: { id: dto.staffId } }
            : {}),
      },
      relations: { appointment: true, customer: true, staff: { user: true } },
      ...KEEP_DELETED_PEOPLE,
    });

    const orderable: (OrderableQueueEntry & { row: QueueEntry })[] = rows.map(
      (row) => ({
        id: row.id,
        state: row.state,
        appointmentStartAt: row.appointment.start_at,
        arrivedAt: row.arrived_at,
        movedToBackAt: row.moved_to_back_at ?? null,
        endedAt: row.ended_at ?? null,
        startedAt: row.started_at ?? null,
        row,
      }),
    );
    const ordered = orderQueueEntries(orderable);

    const start = (page - 1) * limit;
    const pageSlice = ordered.slice(start, start + limit);

    const data = pageSlice.map(({ entry, position, waitingMinutes }) =>
      this.toView(entry.row, entry.row.appointment, position, waitingMinutes),
    );

    return {
      data,
      total: rows.length,
      page,
      limit,
      asOf: new Date().toISOString(),
      scope: { staff: ownScoped ? 'OWN' : 'ALL' },
    };
  }

  /**
   * The branches this caller's queue picker may offer. Mirrors
   * `assertOwnBranch`'s FR-Q014 rule exactly — assigned-to-some-branch
   * callers get only those branches, everyone else (no `branch_users` rows)
   * gets the whole tenant — so a branch returned here is guaranteed to be
   * one `list()` will actually accept. Keeps the frontend picker from ever
   * offering a branch that only 403s once selected.
   */
  async myBranches(tenantId: string, userId: string): Promise<Branch[]> {
    const ownIds = await this.resolveOwnBranchIds(tenantId, userId);
    return this.branches.find({
      where: {
        tenant: { id: tenantId },
        ...(ownIds.length > 0 ? { id: In(ownIds) } : {}),
      },
      order: { created_at: 'ASC' },
    });
  }

  // ─────────────────────── Daily board (appointment-derived) ──────────────── //

  /**
   * The reception board: every non-cancelled appointment of the branch's local
   * `date`, LEFT-joined to its queue entry. Nothing is pre-created or synced —
   * an appointment appears on its own day simply because its `start_at` falls
   * inside that branch-local day, so the board is correct after restarts,
   * refreshes and downtime, and cannot produce duplicates.
   *
   * Staff scoping is identical to {@link list}: a caller holding only
   * `appointments.read_own` is forced to their own StaffProfile server-side and
   * `dto.staffId` is ignored; no StaffProfile → empty (fail-closed).
   */
  async day(
    tenantId: string,
    caller: AppointmentCaller,
    dto: QueryQueueDayDto,
  ): Promise<QueueDayResult> {
    const branch = await this.branches.findOne({
      where: { id: dto.branchId, tenant: { id: tenantId } },
    });
    if (!branch) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Branch not found' });
    }
    await this.assertOwnBranch(tenantId, caller.id, branch.id);

    const tz = safeZone(branch.timezone);
    const today = zonedYmd(new Date(), tz);
    const date = dto.date ?? today;
    const base = {
      date,
      timezone: tz,
      isToday: date === today,
      asOf: new Date().toISOString(),
    };

    const ownScoped = isScopedToOwnStaff(caller.permissions);
    const ownStaffId = ownScoped
      ? await this.staffScope.resolveOwnStaffId(tenantId, caller.id)
      : null;
    if (ownScoped && !ownStaffId) {
      return { ...base, data: [], scope: { staff: 'OWN' } };
    }

    const { dayStart, dayEnd } = zonedDayBoundsUtc(date, tz);
    const staffFilter = ownScoped
      ? (ownStaffId as string)
      : (dto.staffId ?? null);

    const appts = await this.appointments.find({
      where: {
        tenant: { id: tenantId },
        branch: { id: branch.id },
        start_at: And(MoreThanOrEqual(dayStart), LessThan(dayEnd)),
        status: Not(AppointmentStatus.CANCELLED),
        ...NOT_DELETED,
        ...(staffFilter ? { staff: { id: staffFilter } } : {}),
      },
      relations: { customer: true, staff: { user: true } },
      ...KEEP_DELETED_PEOPLE,
      order: { start_at: 'ASC' },
      take: 200,
    });

    const entries = appts.length
      ? await this.entries.find({
          where: {
            tenant: { id: tenantId },
            business_date: date,
            appointment: { id: In(appts.map((a) => a.id)) },
          },
          relations: { appointment: true },
          order: { created_at: 'DESC' },
        })
      : [];
    // One entry per appointment: a LIVE one wins, else the most recent.
    const byAppt = new Map<string, QueueEntry>();
    for (const e of entries) {
      const prev = byAppt.get(e.appointment.id);
      const live = !TERMINAL_QUEUE_STATES.includes(e.state);
      if (!prev || (live && TERMINAL_QUEUE_STATES.includes(prev.state))) {
        byAppt.set(e.appointment.id, e);
      }
    }

    const invoices = await this.invoicesByAppointment(
      tenantId,
      appts.map((a) => a.id),
    );

    const ordered = orderDayRows(
      appts.map((a) => {
        const e = byAppt.get(a.id) ?? null;
        return {
          appointment: { id: a.id, startAt: a.start_at, status: a.status },
          entry: e
            ? {
                id: e.id,
                state: e.state,
                arrivedAt: e.arrived_at,
                movedToBackAt: e.moved_to_back_at ?? null,
                endedAt: e.ended_at ?? null,
                startedAt: e.started_at ?? null,
              }
            : null,
          a,
        };
      }),
    );

    const data: QueueDayRow[] = ordered.map(
      ({ row, attendance, position, waitingMinutes }) => {
        const a = row.a;
        return {
          appointmentId: a.id,
          entryId: row.entry?.id ?? null,
          attendance,
          position,
          arrivedAt: row.entry?.arrivedAt ?? null,
          invoice: invoices.get(a.id) ?? null,
          callerIsProvider:
            a.staff?.is_medical_provider === true &&
            a.staff.user?.id === caller.id,
          movedToBack:
            row.entry !== null &&
            !TERMINAL_QUEUE_STATES.includes(row.entry.state) &&
            row.entry.state !== QueueState.IN_CONSULTATION &&
            !!row.entry.movedToBackAt,
          waitingMinutes,
          customer: {
            id: a.customer.id,
            fullName: a.customer.full_name ?? '',
            // Already loaded (and decrypted) with the `customer` relation above.
            nationalId: a.customer.national_id ?? null,
          },
          staff: a.staff
            ? {
                id: a.staff.id,
                name: a.staff.user?.full_name || '',
              }
            : null,
          appointment: {
            id: a.id,
            startAt: a.start_at,
            endAt: a.end_at,
            status: a.status,
            paymentStatus: a.payment_status,
            totalAmount: a.total_amount ?? null,
            currency: a.currency,
          },
          blocked:
            a.status === AppointmentStatus.PENDING_PAYMENT
              ? ({
                  reason: 'AWAITING_CONFIRMATION',
                  requires: 'CONFIRM_APPOINTMENT',
                } as const)
              : undefined,
        };
      },
    );

    return { ...base, data, scope: { staff: ownScoped ? 'OWN' : 'ALL' } };
  }

  /** The live (non-void) invoice of each visit, for the board's End-session / Collect button. */
  private async invoicesByAppointment(
    tenantId: string,
    appointmentIds: string[],
  ): Promise<Map<string, QueueDayInvoice>> {
    if (appointmentIds.length === 0) return new Map();
    const rows: Array<{
      appointment_id: string;
      id: string;
      invoice_number: string;
      payment_status: string;
      total_amount: string;
      paid_amount: string;
      balance_due: string;
    }> = await this.entries.manager.query(
      `SELECT "appointmentId" AS appointment_id, "id", "invoice_number", "payment_status",
              "total_amount", "paid_amount", "balance_due"
         FROM "invoices"
        WHERE "tenantId" = $1 AND "appointmentId" = ANY($2::uuid[])
          AND "source" <> 'MANUAL' AND "status" <> 'VOID' AND "deleted_at" IS NULL`,
      [tenantId, appointmentIds],
    );
    return new Map(
      rows.map((r) => {
        const total = toCents(r.total_amount);
        const paid = toCents(r.paid_amount);
        return [
          r.appointment_id,
          {
            id: r.id,
            number: r.invoice_number,
            paymentStatus: r.payment_status,
            total: fromCents(total),
            paid: fromCents(paid),
            balanceDue: fromCents(toCents(r.balance_due)),
          },
        ];
      }),
    );
  }

  // ───────────────────── Reception attendance (by appointment) ────────────── //

  /**
   * Loads the appointment for an attendance action: tenant-scoped (404 across
   * tenants), doctor-confined (404 for another doctor's), branch-confined
   * (FR-Q014) and — new — only valid on the branch's CURRENT local day.
   */
  private async loadForAttendance(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
  ): Promise<Appointment> {
    const appointment = await this.appointments.findOne({
      where: {
        id: appointmentId,
        tenant: { id: tenantId },
        branch: NOT_DELETED,
        ...NOT_DELETED,
      },
      relations: { branch: true, staff: true, customer: true },
      ...KEEP_DELETED_PEOPLE,
    });
    if (!appointment) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Appointment not found',
      });
    }
    await this.staffScope.assertMayDriveAppointment(
      tenantId,
      appointment.staff?.id,
    );
    await this.assertOwnBranch(tenantId, actorUserId, appointment.branch.id);

    const tz = safeZone(appointment.branch.timezone);
    if (zonedYmd(appointment.start_at, tz) !== zonedYmd(new Date(), tz)) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: "Attendance can only be recorded on the appointment's day",
        publicContext: { reason: 'NOT_TODAY' },
      });
    }
    return appointment;
  }

  private findLiveEntry(
    tenantId: string,
    appointmentId: string,
  ): Promise<QueueEntry | null> {
    return this.entries.findOne({
      where: {
        tenant: { id: tenantId },
        appointment: { id: appointmentId },
        state: Not(In(TERMINAL_QUEUE_STATES)),
      },
      order: { created_at: 'DESC' },
    });
  }

  /** حضر — arrived. A second click is a clean 409, never a duplicate row. */
  async markArrived(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
  ): Promise<QueueEntryView> {
    await this.loadForAttendance(tenantId, actorUserId, appointmentId);
    const live = await this.findLiveEntry(tenantId, appointmentId);
    if (!live) {
      // The partial unique index turns a concurrent double check-in into 409.
      return this.checkIn(tenantId, actorUserId, { appointmentId });
    }
    if (live.state === QueueState.SKIPPED) {
      return this.recall(tenantId, actorUserId, live.id);
    }
    if (live.state === QueueState.NOT_ARRIVED) {
      // Skipped before arrival: arriving converts that row (and keeps the skip).
      return this.checkIn(tenantId, actorUserId, { appointmentId });
    }
    throw new AppError(ErrorCode.CONFLICT, {
      message: 'Patient is already marked as arrived',
      publicContext: { reason: 'ALREADY_ARRIVED', state: live.state },
    });
  }

  /** لم يحضر — absent. Records NO_SHOW on the appointment exactly once. */
  async markAbsent(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
  ): Promise<{ appointmentId: string; attendance: QueueAttendance }> {
    const appointment = await this.loadForAttendance(
      tenantId,
      actorUserId,
      appointmentId,
    );
    if (appointment.status === AppointmentStatus.NO_SHOW) {
      // `changeStatus` answers a same-status repeat with 400; the attendance
      // routes answer every repeat with the same clean 409 instead.
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'Patient is already marked as absent',
        publicContext: { reason: 'ALREADY_ABSENT' },
      });
    }
    const live = await this.findLiveEntry(tenantId, appointmentId);
    if (live) {
      await this.noShow(tenantId, actorUserId, live.id);
    } else {
      await this.appointmentsService.changeStatus(
        tenantId,
        actorUserId,
        appointmentId,
        { status: AppointmentStatus.NO_SHOW, note: 'Marked absent (queue)' },
      );
    }
    return { appointmentId, attendance: QueueState.NO_SHOW };
  }

  /**
   * تخطي — skip, whether or not the patient has arrived. It only stamps
   * `moved_to_back_at` (sorts the patient behind everyone not skipped) and
   * NEVER changes attendance: a patient who has not arrived stays "not
   * arrived" (a `NOT_ARRIVED` row remembers the skip, so it persists once they
   * do arrive). No invoice, sale or appointment-status change is involved.
   *
   * One atomic upsert on the partial unique index of live entries, so a double
   * click or a retry can never create a second row; a repeat while the patient
   * is already at the very back is a no-op.
   */
  async markSkipped(
    tenantId: string,
    actorUserId: string,
    appointmentId: string,
  ): Promise<QueueEntryView> {
    const appointment = await this.loadForAttendance(
      tenantId,
      actorUserId,
      appointmentId,
    );
    if (
      TERMINAL_APPOINTMENT_STATUSES.includes(appointment.status) ||
      appointment.status === AppointmentStatus.IN_PROGRESS
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `A ${appointment.status} appointment cannot be skipped`,
        publicContext: { reason: 'NOT_SKIPPABLE', state: appointment.status },
      });
    }

    const businessDate = zonedYmd(
      appointment.start_at,
      safeZone(appointment.branch.timezone),
    );
    const terminal = TERMINAL_QUEUE_STATES.map((s) => `'${s}'`).join(', ');
    await this.entries.manager.query(
      `INSERT INTO "queue_entries"
         ("tenantId", "branchId", "appointmentId", "customerId", "staffId",
          "business_date", "state", "arrived_at", "moved_to_back_at")
       VALUES ($1, $2, $3, $4, $5, $6, '${QueueState.NOT_ARRIVED}', NULL, clock_timestamp())
       ON CONFLICT ("tenantId", "appointmentId") WHERE "state" NOT IN (${terminal})
       DO UPDATE SET "moved_to_back_at" = clock_timestamp(), "updated_at" = now()
        WHERE "queue_entries"."state" IN ('${QueueState.NOT_ARRIVED}', '${QueueState.WAITING}', '${QueueState.CALLED}')
          AND ("queue_entries"."moved_to_back_at" IS NULL OR EXISTS (
                SELECT 1 FROM "queue_entries" o
                 WHERE o."tenantId" = "queue_entries"."tenantId"
                   AND o."branchId" = "queue_entries"."branchId"
                   AND o."business_date" = "queue_entries"."business_date"
                   AND o."id" <> "queue_entries"."id"
                   AND o."state" NOT IN (${terminal})
                   AND o."moved_to_back_at" > "queue_entries"."moved_to_back_at"))`,
      [
        tenantId,
        appointment.branch.id,
        appointment.id,
        appointment.customer.id,
        appointment.staff?.id ?? null,
        businessDate,
      ],
    );

    // Whatever the upsert did (inserted, re-stamped or left alone as already
    // last), the answer is the appointment's live row — or a clean 409 when it
    // is one that must not be skipped.
    const live = await this.findLiveEntry(tenantId, appointmentId);
    if (!live) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The patient could not be skipped',
        publicContext: { reason: 'NOT_SKIPPABLE' },
      });
    }
    if (
      live.state !== QueueState.NOT_ARRIVED &&
      live.state !== QueueState.WAITING &&
      live.state !== QueueState.CALLED
    ) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Queue entry is "${live.state}" — only a patient who has not started can be skipped`,
        publicContext: { state: live.state },
      });
    }
    return this.reload(tenantId, live.id);
  }

  // ───────────────────────────── Transitions ─────────────────────────────── //

  /** FR-Q009 — exclusive: `UPDATE … WHERE state = 'WAITING'`, checked by affected-row count. */
  async call(
    tenantId: string,
    actorUserId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    const entry = await this.assertEntryBranchAccess(
      tenantId,
      actorUserId,
      entryId,
    );
    await this.claim(
      tenantId,
      entryId,
      [QueueState.WAITING],
      QueueState.CALLED,
      {
        called_at: () => 'now()',
        called_by: { id: actorUserId },
      },
    );
    this.emitEntryChanged(tenantId, entry.appointment.id, 'CALLED');
    return this.reload(tenantId, entryId);
  }

  /**
   * FR-Q007a/FR-Q007b/FR-Q007c — refuses with `AWAITING_CONFIRMATION` while
   * the appointment is still `PENDING_PAYMENT`. Confirmation happens through
   * the EXISTING `POST /appointments/:id/status` route — this method never
   * confirms an appointment implicitly, and the queue entry is left
   * untouched (still `CALLED`) when refused.
   */
  async start(
    tenantId: string,
    actorUserId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    const entry = await this.assertEntryBranchAccess(
      tenantId,
      actorUserId,
      entryId,
    );

    if (entry.appointment.status === AppointmentStatus.PENDING_PAYMENT) {
      throw new AppError(ErrorCode.AWAITING_CONFIRMATION, {
        publicContext: { requires: 'CONFIRM_APPOINTMENT' },
      });
    }

    const previousState = entry.state;
    await this.claim(
      tenantId,
      entryId,
      [QueueState.WAITING, QueueState.CALLED],
      QueueState.IN_CONSULTATION,
      { started_at: () => 'now()' },
    );

    try {
      // Moves the appointment to IN_PROGRESS AND records its Sales row in ONE
      // transaction (AppointmentsService.changeStatus). It is the only thing
      // that makes a consultation "started" for analytics.
      await this.appointmentsService.changeStatus(
        tenantId,
        actorUserId,
        entry.appointment.id,
        {
          status: AppointmentStatus.IN_PROGRESS,
          note: 'Consultation started (queue)',
        },
      );
    } catch (err) {
      // The appointment side rolled back (illegal transition, ledger failure…),
      // so the queue row must not claim a consultation that never started:
      // put it back exactly where it was so Start can be retried.
      await this.entries
        .createQueryBuilder()
        .update(QueueEntry)
        .set({
          state: previousState,
          started_at: null,
        } as QueryDeepPartialEntity<QueueEntry>)
        .where('id = :id AND "tenantId" = :tenantId AND state = :now', {
          id: entryId,
          tenantId,
          now: QueueState.IN_CONSULTATION,
        })
        .execute();
      throw err;
    }

    return this.reload(tenantId, entryId);
  }

  /** Drives the appointment to `COMPLETED` (FR-Q004) — exactly once (T166). */
  async complete(
    tenantId: string,
    actorUserId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    const entry = await this.assertEntryBranchAccess(
      tenantId,
      actorUserId,
      entryId,
    );

    if (entry.state !== QueueState.IN_CONSULTATION) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Queue entry is "${entry.state}" — expected one of ${QueueState.IN_CONSULTATION}`,
        publicContext: { state: entry.state },
      });
    }

    try {
      // Completes the appointment AND closes this entry in ONE transaction
      // (`closeLiveQueueEntry` inside `changeStatus`): a failure leaves the
      // entry IN_CONSULTATION so Complete can be retried, never a COMPLETED
      // row beside an unfinished visit.
      await this.appointmentsService.changeStatus(
        tenantId,
        actorUserId,
        entry.appointment.id,
        {
          status: AppointmentStatus.COMPLETED,
          note: 'Consultation completed (queue)',
        },
      );
    } catch (err) {
      // A concurrent Complete won: report it as the same clean 409 the claim
      // used to give, not the appointment's "same status" 400.
      const current = await this.entries.findOne({
        where: { id: entryId, tenant: { id: tenantId } },
      });
      if (current && current.state !== QueueState.IN_CONSULTATION) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: `Queue entry is "${current.state}" — expected one of ${QueueState.IN_CONSULTATION}`,
          publicContext: { state: current.state },
        });
      }
      throw err;
    }

    return this.reload(tenantId, entryId);
  }

  /**
   * Skip — moves the patient to the back of the active order. The state is
   * NOT changed. Only a patient not yet in consultation (WAITING / CALLED) can
   * be skipped; the guarded UPDATE is atomic, so a concurrent Start wins or
   * loses cleanly (409) and a double Skip just re-stamps the same row — never
   * a second entry.
   */
  async skip(
    tenantId: string,
    actorUserId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    await this.assertEntryBranchAccess(tenantId, actorUserId, entryId);
    const from = [
      QueueState.NOT_ARRIVED,
      QueueState.WAITING,
      QueueState.CALLED,
    ];
    const result = await this.entries
      .createQueryBuilder()
      .update(QueueEntry)
      .set({
        moved_to_back_at: () => 'clock_timestamp()',
      } as QueryDeepPartialEntity<QueueEntry>)
      .where('id = :id AND "tenantId" = :tenantId AND state IN (:...from)', {
        id: entryId,
        tenantId,
        from,
      })
      .execute();
    if (!result.affected) {
      const current = await this.entries.findOne({
        where: { id: entryId, tenant: { id: tenantId } },
      });
      if (!current) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Queue entry not found',
        });
      }
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Queue entry is "${current.state}" — only a patient who has not started can be skipped`,
        publicContext: { state: current.state },
      });
    }
    return this.reload(tenantId, entryId);
  }

  /** FR-Q010 — `SKIPPED → WAITING`, never lost. */
  async recall(
    tenantId: string,
    actorUserId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    await this.assertEntryBranchAccess(tenantId, actorUserId, entryId);
    await this.claim(
      tenantId,
      entryId,
      [QueueState.SKIPPED],
      QueueState.WAITING,
      {},
    );
    return this.reload(tenantId, entryId);
  }

  /** FR-Q012 — closes the entry AND records the no-show outcome exactly once. */
  async noShow(
    tenantId: string,
    actorUserId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    const entry = await this.assertEntryBranchAccess(
      tenantId,
      actorUserId,
      entryId,
    );

    await this.claim(
      tenantId,
      entryId,
      [
        QueueState.NOT_ARRIVED,
        QueueState.WAITING,
        QueueState.CALLED,
        QueueState.SKIPPED,
      ],
      QueueState.NO_SHOW,
      { ended_at: () => 'now()' },
    );

    await this.appointmentsService.changeStatus(
      tenantId,
      actorUserId,
      entry.appointment.id,
      { status: AppointmentStatus.NO_SHOW, note: 'Marked no-show (queue)' },
    );

    return this.reload(tenantId, entryId);
  }

  // ────────────────────────── Event-driven cleanup ───────────────────────── //

  /**
   * FR-Q011 — consumes the ALREADY-EMITTED `AppointmentCancelledEvent` (no
   * new event class) and closes the live entry, if any. Idempotent: a
   * cancelled appointment with no live entry (or already closed) is a no-op.
   */
  async closeEntryForCancelledAppointment(
    tenantId: string,
    appointmentId: string,
  ): Promise<void> {
    await this.entries
      .createQueryBuilder()
      .update(QueueEntry)
      .set({ state: QueueState.CANCELLED, ended_at: () => 'now()' })
      .where(
        '"tenantId" = :tenantId AND "appointmentId" = :appointmentId AND state NOT IN (:...terminal)',
        {
          tenantId,
          appointmentId,
          terminal: TERMINAL_QUEUE_STATES,
        },
      )
      .execute();
  }

  /**
   * Closes a LIVE entry whose `business_date` is no longer the appointment's
   * (branch-local) day after a reschedule. Idempotent: a second run, or a
   * same-day reschedule, matches nothing.
   */
  async closeEntryForRescheduledAppointment(
    tenantId: string,
    appointmentId: string,
    newStartAt: Date,
  ): Promise<void> {
    const appt = await this.appointments.findOne({
      where: { id: appointmentId, tenant: { id: tenantId } },
      relations: { branch: true },
    });
    if (!appt) return;
    const newDay = zonedYmd(newStartAt, safeZone(appt.branch.timezone));
    await this.entries
      .createQueryBuilder()
      .update(QueueEntry)
      .set({ state: QueueState.CANCELLED, ended_at: () => 'now()' })
      .where(
        '"tenantId" = :tenantId AND "appointmentId" = :appointmentId AND business_date <> :newDay AND state NOT IN (:...terminal)',
        {
          tenantId,
          appointmentId,
          newDay,
          terminal: TERMINAL_QUEUE_STATES,
        },
      )
      .execute();
  }

  // ─────────────────────────── Day-close sweep (T174) ────────────────────── //

  /**
   * FR-Q016 — every unresolved entry (still in an active/skipped state) for
   * `business_date <= CURRENT_DATE` is closed to `CANCELLED` — an explicit
   * terminal state, never carried silently into the next day. Scoped to the
   * queue bookkeeping only: it does NOT drive the underlying appointment
   * (unlike the patient-initiated transitions above) — the sweep is closing
   * out a stale FRONT-DESK ROW, not adjudicating what clinically happened to
   * the appointment, so `AppointmentsService.changeStatus` is deliberately
   * not called here.
   *
   * A bulk conditional `UPDATE`, not a read-then-write loop — mirrors
   * `WaitlistService.expireDueEntries`. `<=` (not `=`) `CURRENT_DATE` makes a
   * delayed or manually re-run sweep still correct, and re-running it is a
   * no-op (idempotent): the second run matches nothing, since every row it
   * would have touched is already `CANCELLED`.
   */
  async closeUnresolvedEntries(): Promise<{ closed: number }> {
    const result = await this.entries
      .createQueryBuilder()
      .update(QueueEntry)
      .set({ state: QueueState.CANCELLED, ended_at: () => 'now()' })
      // Each entry is judged against ITS branch's local day, not the DB
      // server's CURRENT_DATE: a UTC sweep must not close a UTC-minus branch's
      // live evening queue, nor leave a UTC-plus branch's yesterday open. An
      // unknown zone name degrades to Asia/Riyadh (like `safeZone`) instead of
      // aborting the whole sweep.
      .where(
        `state IN (:...unresolved) AND business_date < (
          SELECT (now() AT TIME ZONE COALESCE(
            (SELECT z.name FROM pg_timezone_names z WHERE z.name = b.timezone LIMIT 1),
            '${PLATFORM_TIME_ZONE}'
          ))::date
          FROM branches b WHERE b.id = "queue_entries"."branchId"
        )`,
        { unresolved: UNRESOLVED_STATES },
      )
      .execute();
    return { closed: result.affected ?? 0 };
  }

  // ─────────────────────────────── Internals ─────────────────────────────── //

  /**
   * Delegates to the shared {@link BranchScopeService} rather than re-running
   * the `branch_users` query this service used to own — same rows, now with
   * the Redis cache this call site never had.
   *
   * Deliberately MEMBERSHIP, not `BranchScopeService.resolve`: FR-Q014's rule
   * is "assigned to a branch ⇒ confined to it", which is stricter than the
   * RBAC-permission rule and already applies to receptionists. Switching to
   * the permission rule here would WIDEN a receptionist's queue reach — a
   * regression, not a fix.
   */
  private resolveOwnBranchIds(
    tenantId: string,
    userId: string,
  ): Promise<string[]> {
    return this.branchScope.getMembershipBranchIds(tenantId, userId);
  }

  /** FR-Q014 — a branch-restricted caller may act on/see only their own branch(es). */
  private async assertOwnBranch(
    tenantId: string,
    userId: string,
    branchId: string,
  ): Promise<void> {
    const ownIds = await this.resolveOwnBranchIds(tenantId, userId);
    if (ownIds.length > 0 && !ownIds.includes(branchId)) {
      throw new AppError(ErrorCode.PERMISSION_DENIED, {
        message: 'You can only manage the queue for your own branch',
      });
    }
  }

  /**
   * Loads a queue entry scoped to the caller's tenant (a cross-tenant id
   * NEVER distinguishably 404s vs. "wrong branch" — no enumeration) and
   * asserts branch access. Returns the loaded entry (with `appointment`)
   * for callers that need its current appointment status.
   */
  private async assertEntryBranchAccess(
    tenantId: string,
    userId: string,
    entryId: string,
  ): Promise<QueueEntry> {
    const entry = await this.entries.findOne({
      where: {
        id: entryId,
        tenant: { id: tenantId },
        branch: NOT_DELETED,
        appointment: NOT_DELETED,
      },
      relations: {
        branch: true,
        appointment: { staff: true },
        customer: true,
        staff: { user: true },
      },
      ...KEEP_DELETED_PEOPLE,
    });
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Queue entry not found',
      });
    }
    // A provider (doctor) drives only entries whose appointment is assigned to
    // them. Keyed on the appointment's CURRENT staff, not `entry.staff` (a
    // snapshot taken at check-in that goes stale on reassignment), and checked
    // BEFORE the branch rule and before `claim`: the queue claims the state
    // first and is not transactional, so a late refusal would still have
    // moved the entry. Same 404 a missing entry returns.
    await this.staffScope.assertMayDriveAppointment(
      tenantId,
      entry.appointment?.staff?.id,
      'Queue entry not found',
    );
    await this.assertOwnBranch(tenantId, userId, entry.branch.id);
    return entry;
  }

  /**
   * T170 — the ONE place every queue-entry state transition is claimed:
   * `UPDATE … WHERE id = :id AND "tenantId" = :tenantId AND state IN
   * (:...from)`, checked by affected-row count, never read-then-write. Only
   * the caller that wins this claim may proceed to drive the appointment
   * (see this class's own docblock).
   */
  private async claim(
    tenantId: string,
    entryId: string,
    from: QueueState[],
    to: QueueState,
    extraSet: Record<string, unknown>,
  ): Promise<void> {
    const result = await this.entries
      .createQueryBuilder()
      .update(QueueEntry)
      .set({ state: to, ...extraSet } as QueryDeepPartialEntity<QueueEntry>)
      .where('id = :id AND "tenantId" = :tenantId AND state IN (:...from)', {
        id: entryId,
        tenantId,
        from,
      })
      .execute();

    if (!result.affected) {
      const current = await this.entries.findOne({
        where: { id: entryId, tenant: { id: tenantId } },
      });
      if (!current) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Queue entry not found',
        });
      }
      throw new AppError(ErrorCode.CONFLICT, {
        message: `Queue entry is "${current.state}" — expected one of ${from.join(', ')}`,
        publicContext: { state: current.state },
      });
    }
  }

  private async reload(
    tenantId: string,
    entryId: string,
  ): Promise<QueueEntryView> {
    const entry = await this.entries.findOne({
      where: { id: entryId, tenant: { id: tenantId } },
      relations: { appointment: true, customer: true, staff: { user: true } },
      ...KEEP_DELETED_PEOPLE,
    });
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Queue entry not found',
      });
    }
    return this.toView(entry, entry.appointment, null, 0);
  }

  private toView(
    entry: QueueEntry,
    appointment: Appointment,
    position: number | null,
    waitingMinutes: number,
  ): QueueEntryView {
    const blocked =
      appointment.status === AppointmentStatus.PENDING_PAYMENT
        ? ({
            reason: 'AWAITING_CONFIRMATION',
            requires: 'CONFIRM_APPOINTMENT',
          } as const)
        : undefined;

    return {
      id: entry.id,
      position,
      state: entry.state,
      arrivedAt: entry.arrived_at,
      waitingMinutes,
      customer: {
        id: entry.customer.id,
        fullName: entry.customer.full_name ?? '',
      },
      staff: entry.staff
        ? {
            id: entry.staff.id,
            name: entry.staff.user?.full_name || '',
          }
        : null,
      appointment: {
        id: appointment.id,
        startAt: appointment.start_at,
        status: appointment.status,
        paymentStatus: appointment.payment_status,
      },
      blocked,
    };
  }
}
