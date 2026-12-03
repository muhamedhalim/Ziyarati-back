import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { UserRole } from '../../entities/Auth&RBAC/UserRole';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import {
  StaffTarget,
  StaffTargetPeriod,
} from '../../entities/Staff/StaffTarget';
import { STAFF_TARGET_ELIGIBLE_ROLES } from '../../rbac/rbac.constants';
import { AnalyticsAggregationService } from '../analytics/analytics-aggregation.service';
import { todayInZone } from '../analytics/analytics.constants';
import {
  addDays,
  resolveStaffTargetPeriod,
  type StaffTargetPeriodRange,
} from './staff-target-period.util';
import {
  computeMetricProgress,
  type TargetMetricProgress,
} from './tenant-target-progress.util';
import {
  StaffTargetsQueryDto,
  UpsertStaffTargetDto,
} from './dto/staff-targets.dto';
import { toCents } from '../../common/utils/money.util';

/** How far ahead (in days) a goal's period may START. */
export const MAX_STAFF_TARGET_DAYS_AHEAD = 366;

export interface StaffTargetRow {
  staff: { id: string; name: string | null };
  /** Holds a role that may be given goals; false = existing goals are read-only. */
  eligible: boolean;
  targetId: string | null;
  appointments: TargetMetricProgress;
  revenue: TargetMetricProgress;
  /** When the goal row was last changed; null = no goal set. */
  updatedAt: string | null;
  createdAt: string | null;
}

export interface StaffTargetsResult {
  period: {
    type: StaffTargetPeriod;
    start: string;
    end: string;
    timezone: string;
  };
  currency: string;
  items: StaffTargetRow[];
}

/** Revenue progress computed on integer cents, reported back in major units. */
function revenueProgress(
  target: string | null,
  actual: number,
): TargetMetricProgress {
  const p = computeMetricProgress(
    target === null ? null : toCents(target),
    toCents(actual),
  );
  return {
    ...p,
    target: p.target === null ? null : p.target / 100,
    current: p.current / 100,
    remaining: p.remaining === null ? null : p.remaining / 100,
  };
}

/**
 * Per-staff appointment / revenue goals for a day, week or month.
 *
 * Trust model: the tenant comes from the authenticated context; every staff
 * id and goal id the client names is re-resolved INSIDE that tenant (a foreign
 * id is a 404, indistinguishable from a missing one); actuals are always
 * recomputed from appointments/payments — nothing numeric is accepted from the
 * client except the goal itself; the actor stamped on a row is the principal.
 * Authorization (owner-only writes) is enforced by the controller guards.
 */
@Injectable()
export class StaffTargetsService {
  constructor(
    @InjectRepository(StaffTarget)
    private readonly targets: Repository<StaffTarget>,
    @InjectRepository(StaffProfile)
    private readonly staff: Repository<StaffProfile>,
    private readonly dataSource: DataSource,
    private readonly aggregation: AnalyticsAggregationService,
  ) {}

  // ───────────────────────────── reads ───────────────────────────── //

  /**
   * Every ACTIVE doctor / branch manager (or one) with progress for the period.
   * Another staff member appears only if they already hold a goal for it, so
   * existing records stay visible (`eligible: false`).
   */
  async list(
    tenantId: string,
    q: StaffTargetsQueryDto,
  ): Promise<StaffTargetsResult> {
    const tz = await this.aggregation.resolveReportingTimezone(tenantId);
    const range = this.rangeFor(q, tz);
    const staff = await this.activeStaff(tenantId, q.staffId);
    if (q.staffId && staff.length === 0) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    const result = await this.buildResult(tenantId, tz, range, staff);
    result.items = result.items.filter((i) => i.eligible || i.targetId);
    return result;
  }

  /** The caller's OWN goals — the staff profile is derived from the token. */
  async listOwn(
    tenantId: string,
    userId: string,
    q: StaffTargetsQueryDto,
  ): Promise<StaffTargetsResult> {
    const tz = await this.aggregation.resolveReportingTimezone(tenantId);
    const range = this.rangeFor(q, tz);
    const own = await this.staff
      .createQueryBuilder('sp')
      .innerJoin('sp.tenant', 't')
      .innerJoin('sp.user', 'u')
      .select(['sp.id', 'u.full_name'])
      .where('t.id = :tenantId', { tenantId })
      .andWhere('u.id = :userId', { userId })
      .getOne();
    if (!own) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'No staff profile for this user',
      });
    }
    return this.buildResult(tenantId, tz, range, [own]);
  }

  // ───────────────────────────── writes ───────────────────────────── //

  /**
   * Creates or changes the goals of one staff member for one period. Omitted
   * fields keep their value, `null` clears one; a row must always keep at
   * least one goal (use `remove` to drop it entirely).
   */
  async upsert(
    tenantId: string,
    actorId: string,
    dto: UpsertStaffTargetDto,
  ): Promise<StaffTargetsResult> {
    const tz = await this.aggregation.resolveReportingTimezone(tenantId);
    const range = this.rangeFor(dto, tz);
    this.assertSettable(range, tz);
    const [member] = await this.activeStaff(tenantId, dto.staffId);
    if (!member) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Staff member not found',
      });
    }
    if (!(await this.eligibleIds(tenantId, [member.id])).has(member.id)) {
      throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
        message: 'Targets can only be assigned to doctors and branch managers',
        publicContext: { reason: 'STAFF_NOT_TARGET_ELIGIBLE' },
      });
    }

    await this.dataSource.transaction(async (m) => {
      const existing = await m
        .createQueryBuilder(StaffTarget, 't')
        .setLock('pessimistic_write')
        .where('t.tenant_id = :tenantId', { tenantId })
        .andWhere('t.staff_id = :staffId', { staffId: dto.staffId })
        .andWhere('t.period_type = :type', { type: range.type })
        .andWhere('t.period_start = :start', { start: range.periodStart })
        .getOne();

      const appt =
        dto.appointmentTarget === undefined
          ? (existing?.appointment_target ?? null)
          : dto.appointmentTarget;
      const rev =
        dto.revenueTarget === undefined
          ? (existing?.revenue_target ?? null)
          : dto.revenueTarget === null
            ? null
            : dto.revenueTarget.toFixed(2);
      if (appt === null && rev === null) {
        throw new AppError(ErrorCode.BAD_REQUEST, {
          message:
            'At least one of appointmentTarget / revenueTarget is required',
        });
      }

      if (existing) {
        existing.appointment_target = appt;
        existing.revenue_target = rev;
        existing.updated_by = actorId;
        await m.save(existing);
        return;
      }
      try {
        await m.save(
          m.create(StaffTarget, {
            tenant_id: tenantId,
            staff_id: dto.staffId,
            period_type: range.type,
            period_start: range.periodStart,
            period_end: range.periodEnd,
            appointment_target: appt,
            revenue_target: rev,
            created_by: actorId,
            updated_by: actorId,
          }),
        );
      } catch (e) {
        // Two first-writers raced past the (empty) lock: the unique index is
        // the arbiter — a conflict, never a duplicate row.
        if ((e as { code?: string }).code === '23505') {
          throw new AppError(ErrorCode.CONFLICT, {
            message: 'Target was set concurrently, please retry',
          });
        }
        throw e;
      }
    });

    return this.buildResult(tenantId, tz, range, [member]);
  }

  /** Deletes one goal row. Scoped to the tenant; a foreign id is a 404. */
  async remove(tenantId: string, id: string): Promise<{ deleted: true }> {
    const res = await this.targets.delete({ id, tenant_id: tenantId });
    if (!res.affected) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Target not found' });
    }
    return { deleted: true };
  }

  // ───────────────────────────── helpers ───────────────────────────── //

  private rangeFor(
    q: { periodType: StaffTargetPeriod; date?: string },
    tz: string,
  ): StaffTargetPeriodRange {
    const anchor = q.date ?? todayInZone(tz);
    // A syntactically valid but impossible date (2026-02-31) round-trips to a
    // different string — reject rather than silently shift the period.
    if (new Date(`${anchor}T00:00:00Z`).toISOString().slice(0, 10) !== anchor) {
      throw new AppError(ErrorCode.BAD_REQUEST, { message: 'Invalid date' });
    }
    return resolveStaffTargetPeriod(q.periodType, anchor, tz);
  }

  /** Goals may be set for the current or a future period, not a finished one. */
  private assertSettable(range: StaffTargetPeriodRange, tz: string): void {
    const today = todayInZone(tz);
    if (range.periodEnd < today) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'Targets cannot be set for a period that has already ended',
      });
    }
    if (range.periodStart > addDays(today, MAX_STAFF_TARGET_DAYS_AHEAD)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: `Targets can be set at most ${MAX_STAFF_TARGET_DAYS_AHEAD} days ahead`,
      });
    }
  }

  /** Active, non-deleted staff of THIS tenant (optionally one id). */
  private activeStaff(
    tenantId: string,
    staffId?: string,
  ): Promise<StaffProfile[]> {
    const qb = this.staff
      .createQueryBuilder('sp')
      .innerJoin('sp.tenant', 't')
      .innerJoin('sp.user', 'u')
      .select(['sp.id', 'u.full_name'])
      .where('t.id = :tenantId', { tenantId })
      .andWhere('u.is_active = true')
      .andWhere('u.deleted_at IS NULL')
      .orderBy('u.full_name', 'ASC')
      .addOrderBy('sp.id', 'ASC');
    if (staffId) qb.andWhere('sp.id = :staffId', { staffId });
    return qb.getMany();
  }

  /** Which of these staff hold a system role that may be given goals. */
  private async eligibleIds(
    tenantId: string,
    staffIds: string[],
  ): Promise<Set<string>> {
    if (!staffIds.length) return new Set();
    const rows = await this.staff
      .createQueryBuilder('sp')
      .innerJoin('sp.tenant', 't')
      .innerJoin('sp.user', 'u')
      .innerJoin(UserRole, 'ur', 'ur.userId = u.id')
      .innerJoin('ur.role', 'r')
      .select('sp.id', 'id')
      .distinct(true)
      .where('t.id = :tenantId', { tenantId })
      .andWhere('sp.id IN (:...staffIds)', { staffIds })
      .andWhere('r.slug IN (:...slugs)', {
        slugs: [...STAFF_TARGET_ELIGIBLE_ROLES],
      })
      .andWhere('r.is_system = true')
      .andWhere('r.tenant IS NULL')
      .andWhere('r.deleted_at IS NULL')
      .getRawMany<{ id: string }>();
    return new Set(rows.map((row) => row.id));
  }

  private async buildResult(
    tenantId: string,
    tz: string,
    range: StaffTargetPeriodRange,
    staff: StaffProfile[],
  ): Promise<StaffTargetsResult> {
    const { currency } =
      await this.aggregation.resolveReportingCurrency(tenantId);
    const ids = staff.map((s) => s.id);
    const [eligible, actuals, rows] = await Promise.all([
      this.eligibleIds(tenantId, ids),
      ids.length
        ? this.aggregation.computeStaffGoalActuals(
            tenantId,
            currency,
            range.start,
            range.end,
          )
        : Promise.resolve(
            new Map<string, { completed: number; revenue: number }>(),
          ),
      ids.length
        ? this.targets
            .createQueryBuilder('t')
            .where('t.tenant_id = :tenantId', { tenantId })
            .andWhere('t.period_type = :type', { type: range.type })
            .andWhere('t.period_start = :start', { start: range.periodStart })
            .andWhere('t.staff_id IN (:...ids)', { ids })
            .getMany()
        : Promise.resolve([] as StaffTarget[]),
    ]);
    const byStaff = new Map(rows.map((r) => [r.staff_id, r]));

    return {
      period: {
        type: range.type,
        start: range.periodStart,
        end: range.periodEnd,
        timezone: tz,
      },
      currency,
      items: staff.map((s) => {
        const goal = byStaff.get(s.id);
        const a = actuals.get(s.id) ?? { completed: 0, revenue: 0 };
        return {
          staff: { id: s.id, name: s.user?.full_name ?? null },
          eligible: eligible.has(s.id),
          targetId: goal?.id ?? null,
          appointments: computeMetricProgress(
            goal?.appointment_target ?? null,
            a.completed,
          ),
          revenue: revenueProgress(goal?.revenue_target ?? null, a.revenue),
          updatedAt: goal ? goal.updated_at.toISOString() : null,
          createdAt: goal ? goal.created_at.toISOString() : null,
        };
      }),
    };
  }
}
