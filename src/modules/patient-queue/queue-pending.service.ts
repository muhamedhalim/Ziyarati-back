import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';

import { Branch } from '../../entities/SaaS-Core/Branch';
import {
  QueuePendingResolution,
  QueuePendingResolutionKind,
} from '../../entities/Calendar&Appointments/QueuePendingResolution';
import { AppointmentStatus } from '../../entities/enums';
import { AppError, ErrorCode } from '../../common/errors';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { StaffScopeService } from '../../core/staff-scope/staff-scope.service';
import { encryptedFieldTransformer } from '../../common/crypto/field-cipher.registry';
import { PERMISSION, isScopedToOwnStaff } from '../../rbac/rbac.constants';
import {
  AppointmentsService,
  type AppointmentCaller,
} from '../appointment/appointment.service';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import {
  safeZone,
  zonedDayBoundsUtc,
  zonedYmd,
} from '../scheduling/timezone.util';

/** Additive; on the clinic Activity allow-list. A cancellation is already
 *  audited by the cancellation workflow itself (`appointment.cancelled`). */
export const QUEUE_PENDING_AUDIT_ACTION = {
  DISMISSED: 'queue.pending_dismissed',
} as const;

/**
 * Appointment statuses that can still be pending. COMPLETED, CANCELLED and
 * NO_SHOW are outcomes the clinic already recorded — never pending.
 */
export const PENDING_ELIGIBLE_STATUSES: readonly AppointmentStatus[] = [
  AppointmentStatus.PENDING_PAYMENT,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.RESCHEDULED,
  AppointmentStatus.IN_PROGRESS,
];

export type PendingReason = 'NOT_STARTED' | 'NOT_COMPLETED';

export interface PendingQueueRow {
  appointmentId: string;
  /** NOT_COMPLETED: started (IN_PROGRESS) but never completed. NOT_STARTED: arrived, never started. */
  reason: PendingReason;
  /** The branch-local day the visit belonged to (YYYY-MM-DD). */
  businessDate: string;
  timezone: string;
  arrivedAt: Date | null;
  startedAt: Date | null;
  /** `nationalId` is present only for callers holding `crm.customers.read`. */
  customer: { id: string; fullName: string; nationalId?: string | null };
  staff: { id: string; name: string } | null;
  branch: { id: string; name: string };
  appointment: {
    id: string;
    startAt: Date;
    endAt: Date;
    status: AppointmentStatus;
  };
}

export interface PendingQueueResult {
  data: PendingQueueRow[];
  total: number;
  page: number;
  limit: number;
  asOf: string;
  scope: { staff: 'ALL' | 'OWN' };
}

export interface PendingResolutionResult {
  appointmentId: string;
  resolution: QueuePendingResolutionKind;
  /** The appointment's status after the action (unchanged by a dismissal). */
  appointmentStatus: AppointmentStatus;
  resolvedAt: Date;
  /** True when the visit was already resolved this way — nothing new was written. */
  alreadyResolved: boolean;
}

/** The caller's reach: the branches they may see (with each one's local "today" start) and, for a doctor, their own staff profile. */
interface PendingScope {
  branches: Array<{ id: string; name: string; tz: string; dayStart: Date }>;
  staffId: string | null;
  ownScoped: boolean;
}

interface LockedAppointment {
  id: string;
  status: AppointmentStatus;
  branchId: string;
  startAt: Date;
  staffName: string | null;
}

/** Postgres unique_violation (23505), however the driver wraps it. */
function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; driverError?: { code?: string } };
  return e?.code === '23505' || e?.driverError?.code === '23505';
}

const ELIGIBLE_SQL = PENDING_ELIGIBLE_STATUSES.map((s) => `'${s}'`).join(', ');

/**
 * Pending queue visits — the ONE definition, shared by the list, the badge
 * count and both owner actions, so the three can never disagree.
 *
 * A visit is pending when ALL of these hold, judged on server data only:
 *  1. its branch-local day has ENDED (`start_at` before the start of the
 *     branch's current local day — the same zone rule as the daily board);
 *  2. it is not deleted and its status is still open (`PENDING_ELIGIBLE_STATUSES`);
 *  3. the consultation was not properly processed:
 *       - IN_PROGRESS — started but never completed, or
 *       - the patient ENTERED THE QUEUE (an arrived `queue_entries` row, in any
 *         state — the day-close sweep closes it) but was never started;
 *     an appointment nobody marked arrived never entered the queue, so it is
 *     NOT pending (it is an unrecorded no-show question, not a queue visit);
 *  4. the clinic owner has not dismissed it.
 *
 * A cancelled visit leaves the set by rule 2. The rule reads appointments and
 * queue entries as they are — nothing is copied or synced — so it survives
 * restarts, refreshes and new days by construction.
 */
@Injectable()
export class QueuePendingService {
  constructor(
    @InjectRepository(QueuePendingResolution)
    private readonly resolutions: Repository<QueuePendingResolution>,
    @InjectRepository(Branch)
    private readonly branches: Repository<Branch>,
    private readonly appointmentsService: AppointmentsService,
    private readonly activityAudit: ActivityAuditService,
    private readonly branchScope: BranchScopeService,
    private readonly staffScope: StaffScopeService,
  ) {}

  // ─────────────────────────────── Read ──────────────────────────────────── //

  async list(
    tenantId: string,
    caller: AppointmentCaller,
    opts: { page?: number; limit?: number } = {},
  ): Promise<PendingQueueResult> {
    const page = opts.page ?? 1;
    const limit = opts.limit ?? 50;
    const scope = await this.resolveScope(tenantId, caller);
    const base = {
      page,
      limit,
      asOf: new Date().toISOString(),
      scope: {
        staff: isScopedToOwnStaff(caller.permissions)
          ? ('OWN' as const)
          : ('ALL' as const),
      },
    };
    if (!scope) return { ...base, data: [], total: 0 };

    const m = this.resolutions.manager;
    const where = this.pendingWhere(tenantId, scope);
    const [{ total }] = (await m.query(
      `SELECT COUNT(*)::int AS total ${where.sql}`,
      where.params,
    )) as Array<{ total: number }>;
    if (total === 0) return { ...base, data: [], total };

    const n = where.params.length;
    const rows = (await m.query(
      `SELECT a."id", a."status", a."start_at", a."end_at", a."branchId" AS branch_id,
              c."id" AS customer_id, c."full_name" AS customer_name,
              c."national_id" AS customer_national_id,
              s."id" AS staff_id, u."full_name" AS staff_name,
              qe."arrived_at", qe."started_at"
         ${where.from}
         JOIN "customers" c ON c."id" = a."customerId"
         LEFT JOIN "staff_profiles" s ON s."id" = a."staffId"
         LEFT JOIN "users" u ON u."id" = s."user_id"
         LEFT JOIN LATERAL (
           SELECT e."arrived_at", e."started_at"
             FROM "queue_entries" e
            WHERE e."tenantId" = a."tenantId" AND e."appointmentId" = a."id"
              AND e."arrived_at" IS NOT NULL
            ORDER BY e."created_at" DESC
            LIMIT 1
         ) qe ON true
         ${where.where}
        ORDER BY a."start_at" DESC, a."id"
        LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...where.params, limit, (page - 1) * limit],
    )) as Array<{
      id: string;
      status: AppointmentStatus;
      start_at: Date;
      end_at: Date;
      branch_id: string;
      customer_id: string;
      customer_name: string | null;
      customer_national_id: string | null;
      staff_id: string | null;
      staff_name: string | null;
      arrived_at: Date | null;
      started_at: Date | null;
    }>;

    const branchById = new Map(scope.branches.map((b) => [b.id, b]));
    // The ID number is CRM data: queue access alone does not grant it.
    const canReadCustomers = caller.permissions?.includes(
      PERMISSION.CRM_CUSTOMERS_READ,
    );
    const data: PendingQueueRow[] = rows.map((r) => {
      const b = branchById.get(r.branch_id)!;
      return {
        appointmentId: r.id,
        reason:
          r.status === AppointmentStatus.IN_PROGRESS
            ? 'NOT_COMPLETED'
            : 'NOT_STARTED',
        businessDate: zonedYmd(new Date(r.start_at), b.tz),
        timezone: b.tz,
        arrivedAt: r.arrived_at,
        startedAt: r.started_at,
        customer: {
          id: r.customer_id,
          fullName: r.customer_name ?? '',
          // Raw SQL bypasses the entity's column transformer, so decrypt here.
          ...(canReadCustomers
            ? {
                nationalId: (encryptedFieldTransformer.from(
                  r.customer_national_id,
                ) ?? null) as string | null,
              }
            : {}),
        },
        staff: r.staff_id ? { id: r.staff_id, name: r.staff_name ?? '' } : null,
        branch: { id: b.id, name: b.name },
        appointment: {
          id: r.id,
          startAt: r.start_at,
          endAt: r.end_at,
          status: r.status,
        },
      };
    });
    return { ...base, data, total };
  }

  /** The sidebar badge. Same predicate and scope as {@link list}. */
  async count(
    tenantId: string,
    caller: AppointmentCaller,
  ): Promise<{ count: number; asOf: string }> {
    const asOf = new Date().toISOString();
    const scope = await this.resolveScope(tenantId, caller);
    if (!scope) return { count: 0, asOf };
    const where = this.pendingWhere(tenantId, scope);
    const [{ total }] = (await this.resolutions.manager.query(
      `SELECT COUNT(*)::int AS total ${where.sql}`,
      where.params,
    )) as Array<{ total: number }>;
    return { count: total, asOf };
  }

  // ─────────────────────────── Owner actions ─────────────────────────────── //

  /**
   * "Ignore and hide": records a DISMISSED resolution and nothing else — the
   * appointment's status, history, invoices and payments are not touched.
   *
   * Idempotent and race-safe: the appointment row is locked for the decision
   * and the unique index admits one resolution per appointment, so a repeat
   * (or a concurrent twin) answers `alreadyResolved: true` and writes nothing,
   * while a visit already being cancelled answers 409.
   */
  async dismiss(
    tenantId: string,
    caller: AppointmentCaller,
    appointmentId: string,
    note?: string | null,
  ): Promise<PendingResolutionResult> {
    const scope = await this.requireScope(tenantId, caller);
    let audited: LockedAppointment | null = null;

    const result = await this.resolutions.manager.transaction(async (m) => {
      const appt = await this.lockAppointment(
        m,
        tenantId,
        scope,
        appointmentId,
      );
      const existing = await this.findResolution(m, tenantId, appointmentId);
      if (existing) {
        return this.answerExisting(
          existing,
          appt,
          QueuePendingResolutionKind.DISMISSED,
        );
      }
      await this.assertPending(m, tenantId, scope, appt);

      let row: QueuePendingResolution;
      try {
        row = await m.getRepository(QueuePendingResolution).save(
          m.getRepository(QueuePendingResolution).create({
            tenant: { id: tenantId },
            appointment: { id: appointmentId },
            resolution: QueuePendingResolutionKind.DISMISSED,
            previous_status: appt.status,
            resolved_by: { id: caller.id },
            note: note?.trim() || null,
          }),
        );
      } catch (err) {
        // Unreachable while the row lock is held, kept as the last line.
        if (!isUniqueViolation(err)) throw err;
        throw this.alreadyResolvedConflict();
      }
      audited = appt;
      return {
        appointmentId,
        resolution: QueuePendingResolutionKind.DISMISSED,
        appointmentStatus: appt.status,
        resolvedAt: row.resolved_at,
        alreadyResolved: false,
      };
    });

    if (audited) {
      const appt = audited as LockedAppointment;
      // Post-commit, like every other audit write: the trail names who hid
      // which visit and what its status was. The free-text note stays out.
      await this.activityAudit.record({
        tenantId,
        action: QUEUE_PENDING_AUDIT_ACTION.DISMISSED,
        entityType: 'Appointment',
        entityId: appointmentId,
        actorUserId: caller.id,
        branchId: appt.branchId,
        entityLabel: appt.staffName,
        after: { resolution: 'DISMISSED', appointmentStatus: appt.status },
      });
    }
    return result;
  }

  /**
   * "Mark as cancelled": claims the visit (a CANCELLED resolution row, under
   * the appointment row lock) and then runs the EXISTING cancellation workflow
   * (`AppointmentsService.cancel` — cancellation record with reason and actor,
   * status log, history, audit, `appointment.cancelled` event). No refund is
   * recorded, so no payment or invoice is changed.
   *
   * The claim is what keeps a dismiss and a cancel from both winning. If the
   * cancellation itself fails, this request's claim is released so the visit
   * stays pending and can be retried; a concurrent request that loses the
   * cancellation race (the appointment is already CANCELLED) answers
   * `alreadyResolved: true`, never a second cancellation.
   */
  async cancel(
    tenantId: string,
    caller: AppointmentCaller,
    appointmentId: string,
    reason?: string | null,
  ): Promise<PendingResolutionResult> {
    const scope = await this.requireScope(tenantId, caller);
    const cleanReason = reason?.trim() || undefined;

    const claim = await this.resolutions.manager.transaction(async (m) => {
      const appt = await this.lockAppointment(
        m,
        tenantId,
        scope,
        appointmentId,
      );
      const existing = await this.findResolution(m, tenantId, appointmentId);
      if (existing?.resolution === QueuePendingResolutionKind.DISMISSED) {
        throw this.alreadyResolvedConflict(existing.resolution);
      }
      if (appt.status === AppointmentStatus.CANCELLED) {
        // Cancelled already — by this flow or another door. The visit is not
        // pending any more, which is exactly what was asked.
        return {
          done: true as const,
          resolvedAt: existing?.resolved_at ?? new Date(),
        };
      }
      if (existing) {
        // An earlier claim whose cancellation has not landed (in flight, or it
        // failed and its release did not run): drive the cancellation again.
        return { done: false as const, claimId: null };
      }
      await this.assertPending(m, tenantId, scope, appt);
      const row = await m.getRepository(QueuePendingResolution).save(
        m.getRepository(QueuePendingResolution).create({
          tenant: { id: tenantId },
          appointment: { id: appointmentId },
          resolution: QueuePendingResolutionKind.CANCELLED,
          previous_status: appt.status,
          resolved_by: { id: caller.id },
          note: cleanReason ?? null,
        }),
      );
      return { done: false as const, claimId: row.id };
    });

    if (claim.done) {
      return {
        appointmentId,
        resolution: QueuePendingResolutionKind.CANCELLED,
        appointmentStatus: AppointmentStatus.CANCELLED,
        resolvedAt: claim.resolvedAt,
        alreadyResolved: true,
      };
    }

    try {
      await this.appointmentsService.cancel(
        tenantId,
        caller.id,
        appointmentId,
        {
          reason:
            cleanReason ?? 'Pending queue visit cancelled by the clinic owner',
        },
      );
    } catch (err) {
      const status = await this.currentStatus(tenantId, appointmentId);
      if (status === AppointmentStatus.CANCELLED) {
        // A concurrent request cancelled it first: one cancellation, not two.
        return {
          appointmentId,
          resolution: QueuePendingResolutionKind.CANCELLED,
          appointmentStatus: AppointmentStatus.CANCELLED,
          resolvedAt: new Date(),
          alreadyResolved: true,
        };
      }
      if (claim.claimId) {
        await this.resolutions.delete({ id: claim.claimId });
      }
      throw err;
    }

    const row = await this.findResolution(
      this.resolutions.manager,
      tenantId,
      appointmentId,
    );
    return {
      appointmentId,
      resolution: QueuePendingResolutionKind.CANCELLED,
      appointmentStatus: AppointmentStatus.CANCELLED,
      resolvedAt: row?.resolved_at ?? new Date(),
      alreadyResolved: false,
    };
  }

  // ───────────────────────────── Internals ───────────────────────────────── //

  /**
   * Branch reach mirrors the queue's FR-Q014 rule (`branch_users` membership
   * confines; none = the whole tenant); staff reach mirrors `day()`: an
   * own-scoped caller (doctor) sees only their own StaffProfile, and none at
   * all without one (fail-closed). Returns null when the caller can see nothing.
   */
  private async resolveScope(
    tenantId: string,
    caller: AppointmentCaller,
  ): Promise<PendingScope | null> {
    const ownScoped = isScopedToOwnStaff(caller.permissions);
    const staffId = ownScoped
      ? await this.staffScope.resolveOwnStaffId(tenantId, caller.id)
      : null;
    if (ownScoped && !staffId) return null;

    const memberIds = await this.branchScope.getMembershipBranchIds(
      tenantId,
      caller.id,
    );
    const rows = await this.branches.find({
      where: {
        tenant: { id: tenantId },
        ...(memberIds.length > 0 ? { id: In(memberIds) } : {}),
      },
      select: { id: true, name: true, timezone: true },
    });
    if (rows.length === 0) return null;

    const now = new Date();
    return {
      ownScoped,
      staffId,
      branches: rows.map((b) => {
        const tz = safeZone(b.timezone);
        return {
          id: b.id,
          name: b.name,
          tz,
          dayStart: zonedDayBoundsUtc(zonedYmd(now, tz), tz).dayStart,
        };
      }),
    };
  }

  private async requireScope(
    tenantId: string,
    caller: AppointmentCaller,
  ): Promise<PendingScope> {
    const scope = await this.resolveScope(tenantId, caller);
    if (!scope) throw this.notFound();
    return scope;
  }

  /**
   * `FROM … WHERE …` of the pending predicate (see the class docblock). Each
   * visible branch is joined with ITS local day start, so "the day ended" is
   * judged per branch zone, never by the database clock.
   */
  private pendingWhere(
    tenantId: string,
    scope: PendingScope,
    appointmentId?: string,
  ): { sql: string; from: string; where: string; params: unknown[] } {
    const params: unknown[] = [
      tenantId,
      scope.branches.map((b) => b.id),
      scope.branches.map((b) => b.dayStart.toISOString()),
    ];
    let extra = '';
    if (scope.staffId) {
      params.push(scope.staffId);
      extra += ` AND a."staffId" = $${params.length}`;
    }
    if (appointmentId) {
      params.push(appointmentId);
      extra += ` AND a."id" = $${params.length}`;
    }
    const from = `
      FROM "appointments" a
      JOIN unnest($2::uuid[], $3::timestamptz[]) AS bd(branch_id, day_start)
        ON bd.branch_id = a."branchId"`;
    const where = `
     WHERE a."tenantId" = $1
       AND a."deleted_at" IS NULL
       AND a."status" IN (${ELIGIBLE_SQL})
       AND a."start_at" < bd.day_start
       AND (a."status" = '${AppointmentStatus.IN_PROGRESS}' OR EXISTS (
             SELECT 1 FROM "queue_entries" qa
              WHERE qa."tenantId" = a."tenantId" AND qa."appointmentId" = a."id"
                AND qa."arrived_at" IS NOT NULL))
       AND NOT EXISTS (
             SELECT 1 FROM "queue_pending_resolutions" r
              WHERE r."tenantId" = a."tenantId" AND r."appointmentId" = a."id"
                AND r."resolution" = '${QueuePendingResolutionKind.DISMISSED}')
       ${extra}`;
    // `from` and `where` are returned apart so `list()` can add its display
    // JOINs between them without touching the predicate itself.
    return { sql: `${from} ${where}`, from, where, params };
  }

  /**
   * Locks the appointment row (tenant-scoped; outside the caller's visible
   * branches or staff = 404, never distinguishable from a missing id).
   */
  private async lockAppointment(
    m: EntityManager,
    tenantId: string,
    scope: PendingScope,
    appointmentId: string,
  ): Promise<LockedAppointment> {
    const [row] = (await m.query(
      `SELECT a."id", a."status", a."branchId" AS branch_id, a."start_at", a."staffId" AS staff_id
         FROM "appointments" a
        WHERE a."id" = $1 AND a."tenantId" = $2 AND a."deleted_at" IS NULL
        FOR UPDATE`,
      [appointmentId, tenantId],
    )) as Array<{
      id: string;
      status: AppointmentStatus;
      branch_id: string;
      start_at: Date;
      staff_id: string | null;
    }>;
    if (
      !row ||
      !scope.branches.some((b) => b.id === row.branch_id) ||
      (scope.staffId !== null && row.staff_id !== scope.staffId)
    ) {
      throw this.notFound();
    }
    let staffName: string | null = null;
    if (row.staff_id) {
      const [s] = (await m.query(
        `SELECT u."full_name" FROM "staff_profiles" s JOIN "users" u ON u."id" = s."user_id" WHERE s."id" = $1`,
        [row.staff_id],
      )) as Array<{ full_name: string | null }>;
      staffName = s?.full_name ?? null;
    }
    return {
      id: row.id,
      status: row.status,
      branchId: row.branch_id,
      startAt: new Date(row.start_at),
      staffName,
    };
  }

  private async assertPending(
    m: EntityManager,
    tenantId: string,
    scope: PendingScope,
    appt: LockedAppointment,
  ): Promise<void> {
    const where = this.pendingWhere(tenantId, scope, appt.id);
    const rows = (await m.query(
      `SELECT 1 ${where.sql}`,
      where.params,
    )) as unknown[];
    if (rows.length === 0) {
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'This appointment is not a pending queue visit',
        publicContext: { reason: 'NOT_PENDING', status: appt.status },
      });
    }
  }

  private findResolution(
    m: EntityManager,
    tenantId: string,
    appointmentId: string,
  ): Promise<QueuePendingResolution | null> {
    return m.getRepository(QueuePendingResolution).findOne({
      where: { tenant: { id: tenantId }, appointment: { id: appointmentId } },
    });
  }

  /** A second request for a visit that already has a resolution. */
  private answerExisting(
    existing: QueuePendingResolution,
    appt: LockedAppointment,
    requested: QueuePendingResolutionKind,
  ): PendingResolutionResult {
    if (existing.resolution !== requested) {
      throw this.alreadyResolvedConflict(existing.resolution);
    }
    return {
      appointmentId: appt.id,
      resolution: existing.resolution,
      appointmentStatus: appt.status,
      resolvedAt: existing.resolved_at,
      alreadyResolved: true,
    };
  }

  private async currentStatus(
    tenantId: string,
    appointmentId: string,
  ): Promise<AppointmentStatus | null> {
    const [row] = (await this.resolutions.manager.query(
      `SELECT "status" FROM "appointments" WHERE "id" = $1 AND "tenantId" = $2`,
      [appointmentId, tenantId],
    )) as Array<{ status: AppointmentStatus }>;
    return row?.status ?? null;
  }

  private alreadyResolvedConflict(
    resolution?: QueuePendingResolutionKind,
  ): AppError {
    return new AppError(ErrorCode.CONFLICT, {
      message: 'This pending visit has already been resolved',
      publicContext: { reason: 'ALREADY_RESOLVED', resolution },
    });
  }

  private notFound(): AppError {
    return new AppError(ErrorCode.NOT_FOUND, {
      message: 'Appointment not found',
    });
  }
}
