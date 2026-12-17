import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Not, Repository } from 'typeorm';

import { StaffSchedule } from '../../entities/Staff/StaffSchedule';
import { WorkingHour } from '../../entities/Staff/WorkingHour';
import { StaffTimeOff } from '../../entities/Staff/StaffTimeOff';
import { StaffProfile } from '../../entities/Staff/StaffProfile';
import type { ProfessionalTitle } from '../../entities/Staff/professional-title.enum';
import { Branch } from '../../entities/SaaS-Core/Branch';
import { Tenant } from '../../entities/SaaS-Core/Tenant';
import { BranchUser } from '../../entities/Multi Branch/BranchUser';

import { AppError, ErrorCode } from '../../common/errors';
import { CreateScheduleDto } from './dto/create-schedule.dto';
import { UpdateScheduleDto } from './dto/update-schedule.dto';
import { CreateWorkingHoursDto } from './dto/create-working-hours.dto';
import { UpdateWorkingHoursDto } from './dto/update-working-hours.dto';
import {
  BranchWeekday,
  MinuteWindow,
  branchOpenWindowsForWeekday,
  branchWeek,
  hhmmToMinutes as toMinutes,
  minutesToHhmm as toHHMM,
  weekdayOfYmd,
} from '../scheduling/branch-hours';
import {
  EffectiveShift,
  HhmmWindow,
  effectiveShifts,
  weeklyEffectiveShifts,
} from '../scheduling/staff-shifts';

/** Half-open overlap of two [start,end) ranges expressed in minutes. */
function overlaps(aS: number, aE: number, bS: number, bE: number): boolean {
  return aS < bE && bS < aE;
}

/** A shift as the dashboard lists it: the row, plus what of it can be booked. */
export type ListedSchedule = StaffSchedule & { bookable_windows: HhmmWindow[] };

/** One staff member's bookable day at a branch, as the availability engine reads it. */
export interface StaffDayRoster {
  staffId: string;
  professionalTitle: ProfessionalTitle | null;
  name?: string;
  /** One entry per shift; {@link windows} is the same time without the shift boundaries. */
  shifts: EffectiveShift[];
  windows: HhmmWindow[];
}

/**
 * Serializes every write that can change what is bookable for `key` (one staff
 * member, or one branch's hours) until the surrounding transaction ends, so a
 * read-then-write check cannot be passed by two requests at once. Different
 * keys never block each other.
 */
export async function lockScheduleWrites(
  manager: EntityManager,
  kind: 'staff_schedule' | 'branch_hours' | 'calendar_slot',
  id: string,
): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `${kind}:${id}`,
  ]);
}

/**
 * Switches off a staff member's shifts at branches they were just unassigned
 * from. A shift may only exist at an assigned branch (`createSchedule` refuses
 * it otherwise); left active, it kept the doctor bookable on Ziyara Booking at a
 * branch they had left. Deactivated rather than deleted: the hours stay visible
 * on the staff page, and existing appointments are not touched.
 */
export async function deactivateShiftsAtBranches(
  manager: EntityManager,
  tenantId: string,
  staffId: string,
  branchIds: string[],
): Promise<void> {
  if (branchIds.length === 0) return;
  await lockScheduleWrites(manager, 'staff_schedule', staffId);
  await manager.getRepository(StaffSchedule).update(
    {
      tenant: { id: tenantId },
      staff: { id: staffId },
      branch: { id: In(branchIds) },
      is_active: true,
    },
    { is_active: false },
  );
}

/**
 * Staff weekly schedules (per-staff availability), branch working hours
 * (clinic open/close), and the availability lookup that combines them.
 *
 * Tenant isolation: every query is scoped to `tenant: { id }`; staff and branch
 * references are validated against the tenant before any write.
 */
@Injectable()
export class StaffScheduleService {
  private readonly logger = new Logger(StaffScheduleService.name);

  constructor(
    @InjectRepository(StaffSchedule)
    private readonly schedules: Repository<StaffSchedule>,
    @InjectRepository(WorkingHour)
    private readonly workingHours: Repository<WorkingHour>,
    @InjectRepository(StaffTimeOff)
    private readonly timeOff: Repository<StaffTimeOff>,
    @InjectRepository(StaffProfile)
    private readonly staff: Repository<StaffProfile>,
    @InjectRepository(Branch) private readonly branches: Repository<Branch>,
    @InjectRepository(BranchUser)
    private readonly branchUsers: Repository<BranchUser>,
  ) {}

  // ─────────────────────────── Staff schedules ───────────────────────────── //

  async createSchedule(
    tenantId: string,
    staffId: string,
    dto: CreateScheduleDto,
  ): Promise<StaffSchedule> {
    await this.assertStaff(tenantId, staffId);
    await this.assertBranch(tenantId, dto.branchId);
    await this.assertStaffAssignedToBranch(tenantId, staffId, dto.branchId);
    this.assertTimeOrder(dto.startTime, dto.endTime);

    // Check-then-insert must be atomic per staff member: two parallel "Add
    // shift" calls would otherwise both pass the overlap check and persist
    // overlapping shifts. The per-staff advisory lock serializes them.
    return this.withStaffScheduleLock(staffId, async (repo) => {
      await this.assertNoScheduleOverlap(
        tenantId,
        staffId,
        dto.dayOfWeek,
        dto.startTime,
        dto.endTime,
        undefined,
        repo,
      );

      const row = repo.create({
        staff: { id: staffId } as StaffProfile,
        branch: { id: dto.branchId } as Branch,
        tenant: { id: tenantId } as Tenant,
        day_of_week: dto.dayOfWeek,
        start_time: dto.startTime,
        end_time: dto.endTime,
        is_active: dto.isActive ?? true,
      });
      return repo.save(row);
    });
  }

  /**
   * Runs `fn` in a transaction holding a transaction-scoped advisory lock keyed
   * on the staff member, so schedule writes for one person are serialized while
   * different people never block each other. Released on commit/rollback.
   */
  private withStaffScheduleLock<T>(
    staffId: string,
    fn: (repo: Repository<StaffSchedule>) => Promise<T>,
  ): Promise<T> {
    return this.schedules.manager.transaction(async (manager) => {
      await lockScheduleWrites(manager, 'staff_schedule', staffId);
      return fn(manager.getRepository(StaffSchedule));
    });
  }

  /**
   * Every shift as entered, each with `bookable_windows`: the part inside its
   * branch's opening hours, which is exactly what the booking engine offers
   * (empty = nothing can be booked on it). The staff page shows both, so a shift
   * trimmed or split by the branch's hours is explained where it is edited.
   */
  async listSchedules(
    tenantId: string,
    staffId: string,
  ): Promise<ListedSchedule[]> {
    await this.assertStaff(tenantId, staffId);
    const rows = await this.schedules.find({
      where: { staff: { id: staffId }, tenant: { id: tenantId } },
      relations: { branch: true },
      order: { day_of_week: 'ASC', start_time: 'ASC' },
    });
    const branchIds = [
      ...new Set(rows.flatMap((r) => (r.branch ? [r.branch.id] : []))),
    ];
    const hours = await this.hoursByBranch(tenantId, branchIds);
    return rows.map((row) => {
      const [shift] =
        row.is_active && row.branch
          ? effectiveShifts(
              [row],
              branchOpenWindowsForWeekday(
                hours.get(row.branch.id) ?? [],
                row.day_of_week,
              ),
            )
          : [];
      return Object.assign(row, { bookable_windows: shift?.windows ?? [] });
    });
  }

  /**
   * The recurring week one staff member works at one branch: what the assistant
   * says when asked "when does Dr. X work?". Same shifts, same clipping as
   * {@link getAvailability}; leave, holidays and bookings are not subtracted.
   */
  async weeklyShifts(tenantId: string, branchId: string, staffId: string) {
    const [rows, hours] = await Promise.all([
      this.schedules.find({
        where: {
          staff: { id: staffId },
          tenant: { id: tenantId },
          branch: { id: branchId },
          is_active: true,
        },
      }),
      this.hoursByBranch(tenantId, [branchId]),
    ]);
    return weeklyEffectiveShifts(rows, hours.get(branchId) ?? []);
  }

  /**
   * Has this staff member been given ANY active weekly schedule (on any day,
   * at any branch)? Used by `AvailabilityService` to decide whether "no
   * schedule row for this particular day" means "unrestricted" (never
   * configured — the pre-existing default-open behaviour) or "not a working
   * day" (the admin explicitly defined a working-days set for this person,
   * so a day outside it must be enforced regardless of the tenant-wide
   * `enforce_staff_working_hours` toggle).
   *
   * With `branchId`, the same question narrowed to ONE branch — what lets the
   * availability engine tell "works here, just not that day" apart from "works
   * only at another branch" (two answers that used to read identically).
   */
  async hasAnySchedule(
    tenantId: string,
    staffId: string,
    branchId?: string,
  ): Promise<boolean> {
    return this.schedules.exists({
      where: {
        staff: { id: staffId },
        tenant: { id: tenantId },
        is_active: true,
        ...(branchId ? { branch: { id: branchId } } : {}),
      },
    });
  }

  async updateSchedule(
    tenantId: string,
    staffId: string,
    scheduleId: string,
    dto: UpdateScheduleDto,
  ): Promise<StaffSchedule> {
    await this.assertStaff(tenantId, staffId);
    if (dto.branchId) {
      await this.assertBranch(tenantId, dto.branchId);
      await this.assertStaffAssignedToBranch(tenantId, staffId, dto.branchId);
    } else if (dto.isActive) {
      await this.assertReactivatable(tenantId, staffId, scheduleId);
    }

    // The row is read INSIDE the lock. Read before it, the save below could
    // write back times a concurrent edit had just replaced, or re-insert a shift
    // a concurrent delete had just removed (`save` inserts a missing id).
    return this.withStaffScheduleLock(staffId, async (repo) => {
      const row = await repo.findOne({
        where: {
          id: scheduleId,
          staff: { id: staffId },
          tenant: { id: tenantId },
        },
        relations: { branch: true },
      });
      if (!row) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Schedule not found',
        });
      }
      if (dto.branchId) row.branch = { id: dto.branchId } as Branch;
      if (dto.dayOfWeek !== undefined) row.day_of_week = dto.dayOfWeek;
      if (dto.startTime) row.start_time = dto.startTime;
      if (dto.endTime) row.end_time = dto.endTime;
      if (dto.isActive !== undefined) row.is_active = dto.isActive;
      this.assertTimeOrder(row.start_time, row.end_time);

      if (row.is_active) {
        await this.assertNoScheduleOverlap(
          tenantId,
          staffId,
          row.day_of_week,
          row.start_time,
          row.end_time,
          scheduleId,
          repo,
        );
      }
      return repo.save(row);
    });
  }

  async removeSchedule(
    tenantId: string,
    staffId: string,
    scheduleId: string,
  ): Promise<void> {
    await this.assertStaff(tenantId, staffId);
    await this.withStaffScheduleLock(staffId, async (repo) => {
      const res = await repo.delete({
        id: scheduleId,
        staff: { id: staffId },
        tenant: { id: tenantId },
      });
      if (!res.affected) {
        throw new AppError(ErrorCode.NOT_FOUND, {
          message: 'Schedule not found',
        });
      }
    });
  }

  // ─────────────────────────── Working hours ─────────────────────────────── //

  async createWorkingHours(
    tenantId: string,
    dto: CreateWorkingHoursDto,
  ): Promise<WorkingHour> {
    await this.assertBranch(tenantId, dto.branchId);
    this.assertTimeOrder(dto.startTime, dto.endTime);

    return this.withBranchHoursLock(dto.branchId, async (repo) => {
      const row = repo.create({
        branch: { id: dto.branchId } as Branch,
        tenant: { id: tenantId } as Tenant,
        day_of_week: dto.dayOfWeek,
        start_time: dto.startTime,
        end_time: dto.endTime,
        is_closed: dto.isClosed ?? false,
      });
      await this.assertNoWorkingHoursConflict(
        tenantId,
        dto.branchId,
        row,
        undefined,
        repo,
      );
      return repo.save(row);
    });
  }

  /** The branch-hours counterpart of {@link withStaffScheduleLock}. */
  private withBranchHoursLock<T>(
    branchId: string,
    fn: (repo: Repository<WorkingHour>) => Promise<T>,
  ): Promise<T> {
    return this.workingHours.manager.transaction(async (manager) => {
      await lockScheduleWrites(manager, 'branch_hours', branchId);
      return fn(manager.getRepository(WorkingHour));
    });
  }

  async listWorkingHours(tenantId: string, branchId: string): Promise<WorkingHour[]> {
    await this.assertBranch(tenantId, branchId);
    return this.workingHours.find({
      where: { branch: { id: branchId }, tenant: { id: tenantId } },
      order: { day_of_week: 'ASC', start_time: 'ASC' },
    });
  }

  /**
   * The branch's week as booking applies it (`branchWeek`): what any screen
   * that SHOWS opening hours should read, instead of re-deriving the rule from
   * the raw rows {@link listWorkingHours} returns for editing.
   */
  async weeklyBranchHours(
    tenantId: string,
    branchId: string,
  ): Promise<BranchWeekday[]> {
    return branchWeek(await this.listWorkingHours(tenantId, branchId));
  }

  async updateWorkingHours(
    tenantId: string,
    id: string,
    dto: UpdateWorkingHoursDto,
  ): Promise<WorkingHour> {
    const where = { id, tenant: { id: tenantId } };
    const notFound = () =>
      new AppError(ErrorCode.NOT_FOUND, {
        message: 'Working-hours entry not found',
      });
    const current = await this.workingHours.findOne({
      where,
      relations: { branch: true },
    });
    if (!current) throw notFound();
    if (dto.branchId) await this.assertBranch(tenantId, dto.branchId);

    const branchId = dto.branchId ?? current.branch.id;
    return this.withBranchHoursLock(branchId, async (repo) => {
      // Re-read inside the lock: see `updateSchedule`.
      const row = await repo.findOne({ where, relations: { branch: true } });
      if (!row) throw notFound();
      row.branch = { id: branchId } as Branch;
      if (dto.dayOfWeek !== undefined) row.day_of_week = dto.dayOfWeek;
      if (dto.startTime) row.start_time = dto.startTime;
      if (dto.endTime) row.end_time = dto.endTime;
      if (dto.isClosed !== undefined) row.is_closed = dto.isClosed;

      this.assertTimeOrder(row.start_time, row.end_time);
      await this.assertNoWorkingHoursConflict(tenantId, branchId, row, id, repo);
      return repo.save(row);
    });
  }

  async removeWorkingHours(tenantId: string, id: string): Promise<void> {
    const res = await this.workingHours.delete({ id, tenant: { id: tenantId } });
    if (!res.affected) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Working-hours entry not found' });
    }
  }

  // ─────────────────────────── Availability ──────────────────────────────── //

  /**
   * Which staff are bookable at a branch on a date, with concrete time windows
   * (their active schedule slots intersected with the branch's open hours),
   * excluding unavailable staff and anyone on time off that day.
   */
  async getAvailability(
    tenantId: string,
    branchId: string,
    dateStr: string,
  ): Promise<{
    date: string;
    branchId: string;
    dayOfWeek: number;
    open: boolean;
    branchHours?: HhmmWindow[];
    branchHoursConfigured?: boolean;
    staff: StaffDayRoster[];
  }> {
    await this.assertBranch(tenantId, branchId);

    // `dateStr` is the branch's LOCAL calendar date — see `weekdayOfYmd`.
    const dayOfWeek = weekdayOfYmd(dateStr); // 0=Sun … 6=Sat

    // 1) Is the branch open that day? — the ONE shared rule
    // (`scheduling/branch-hours.ts`), the same one the WhatsApp AI schedule
    // reads: a branch with NO hours configured imposes no constraint (a single
    // all-day window, so the staff member's own hours pass through untouched);
    // once it lists any hours, only the listed windows are open and an unlisted
    // weekday — like an explicit `is_closed` row — is CLOSED.
    const openWindows = await this.branchOpenWindows(tenantId, branchId, dayOfWeek);
    if (openWindows !== null && openWindows.length === 0) {
      return { date: dateStr, branchId, dayOfWeek, open: false, staff: [] };
    }
    const branchHoursConfigured = openWindows !== null;

    // 2) Active staff schedules at this branch/day.
    //
    // Uses an explicit INNER JOIN to `staff` (and `staff.tenant`), not
    // `.find({ relations: { staff: ... } })`. TypeORM's `relations` option
    // always compiles to a LEFT JOIN, and for a soft-deletable target
    // (`StaffProfile.deleted_at`) it appends `staff.deleted_at IS NULL` to
    // the JOIN CONDITION, not a WHERE clause — so a `StaffSchedule` row left
    // behind by a soft-deleted staff member (soft-delete does not cascade;
    // only a hard DELETE does, via `onDelete: 'CASCADE'`) survives the LEFT
    // JOIN with `staff: null` instead of being dropped. One such row is
    // enough to crash every staff member's availability lookup for that
    // branch/day, since this query returns them all in one batch. An INNER
    // JOIN drops the row when the match fails, which is also the correct
    // business rule: a deleted (or otherwise no-longer-resolvable) staff
    // member is never bookable.
    const slots = await this.schedules
      .createQueryBuilder('schedule')
      .innerJoinAndSelect('schedule.staff', 'staff')
      .leftJoinAndSelect('staff.user', 'user')
      .innerJoin('schedule.branch', 'branch')
      .innerJoin('schedule.tenant', 'tenant')
      .innerJoin('staff.tenant', 'staffTenant')
      .where('branch.id = :branchId', { branchId })
      .andWhere('tenant.id = :tenantId', { tenantId })
      .andWhere('staffTenant.id = :tenantId', { tenantId })
      .andWhere('schedule.day_of_week = :dayOfWeek', { dayOfWeek })
      .andWhere('schedule.is_active = :isActive', { isActive: true })
      .getMany();

    // Defense-in-depth, not the fix: the query above already excludes any
    // schedule whose staff member no longer resolves (soft-deleted, or any
    // future orphaned reference) via an INNER JOIN, so `resolvedSlots` should
    // always equal `slots` in production. This guard means that if that ever
    // stops being true — a future refactor back to `find({ relations })`, a
    // raw-SQL insert, replica lag — one bad row still cannot 500 every OTHER
    // staff member's availability in the same batch; it is just excluded,
    // and logged so the underlying data issue stays visible.
    const resolvedSlots = slots.filter((slot) => {
      if (slot.staff) return true;
      this.logger.warn(
        `Schedule ${slot.id} has no resolvable staff member (branch ${branchId}, tenant ${tenantId}, day ${dayOfWeek}) — skipped`,
      );
      return false;
    });
    if (resolvedSlots.length === 0) {
      return { date: dateStr, branchId, dayOfWeek, open: true, staff: [] };
    }

    // 3) Exclude staff on time off covering the date (date strings compare lexicographically).
    const staffIds = [...new Set(resolvedSlots.map((s) => s.staff.id))];
    const onLeaveStaff = new Set<string>();
    const offs = await this.timeOff.find({
      where: { staff: In(staffIds), tenant: { id: tenantId } },
      relations: { staff: true },
    });
    for (const o of offs) {
      const start = this.dateOnly(o.start_date);
      const end = this.dateOnly(o.end_date);
      if (start <= dateStr && dateStr <= end) onLeaveStaff.add(o.staff.id);
    }

    // 4) Build per-staff bookable windows (schedule ∩ branch open hours).
    const rowsByStaff = new Map<string, StaffSchedule[]>();
    for (const slot of resolvedSlots) {
      if (!slot.staff.is_available_for_booking) continue;
      if (onLeaveStaff.has(slot.staff.id)) continue;
      const rows = rowsByStaff.get(slot.staff.id) ?? [];
      rows.push(slot);
      rowsByStaff.set(slot.staff.id, rows);
    }
    const roster: StaffDayRoster[] = [];
    for (const rows of rowsByStaff.values()) {
      // The ONE shift rule (`scheduling/staff-shifts.ts`).
      const shifts = effectiveShifts(rows, openWindows);
      if (shifts.length === 0) continue;
      const { staff } = rows[0];
      roster.push({
        staffId: staff.id,
        professionalTitle: staff.is_medical_provider
          ? (staff.professional_title ?? null)
          : null,
        name: staff.user?.full_name ?? undefined,
        shifts,
        windows: shifts.flatMap((s) => s.windows),
      });
    }

    return {
      date: dateStr,
      branchId,
      dayOfWeek,
      open: true,
      // Reports the branch's ACTUAL configured hours — `[]` (not an
      // all-day window) when none exist for this day, so a caller can tell
      // "the branch imposed no constraint because nobody configured it"
      // apart from "the branch is open all day by design".
      branchHours: (openWindows ?? []).map((w) => ({
        start: toHHMM(w.start),
        end: toHHMM(w.end),
      })),
      branchHoursConfigured,
      staff: roster,
    };
  }

  /**
   * The branch's open windows (local minutes) on `dayOfWeek`, or `null` when the
   * branch has no working hours configured at all — see `branch-hours.ts`.
   * Reads every row of the branch (a week is a handful of rows): whether the
   * branch is "configured" depends on its other days too.
   */
  async branchOpenWindows(
    tenantId: string,
    branchId: string,
    dayOfWeek: number,
  ): Promise<MinuteWindow[] | null> {
    const rows = await this.workingHours.find({
      where: { branch: { id: branchId }, tenant: { id: tenantId } },
      select: {
        id: true,
        day_of_week: true,
        start_time: true,
        end_time: true,
        is_closed: true,
      },
    });
    return branchOpenWindowsForWeekday(rows ?? [], dayOfWeek);
  }

  // ──────────────────────────── Private helpers ──────────────────────────── //

  /** Every working-hours row of `branchIds`, grouped by branch. */
  private async hoursByBranch(
    tenantId: string,
    branchIds: string[],
  ): Promise<Map<string, WorkingHour[]>> {
    const byBranch = new Map<string, WorkingHour[]>();
    if (branchIds.length === 0) return byBranch;
    const rows = await this.workingHours.find({
      where: { branch: { id: In(branchIds) }, tenant: { id: tenantId } },
      relations: { branch: true },
    });
    for (const row of rows) {
      const list = byBranch.get(row.branch.id) ?? [];
      list.push(row);
      byBranch.set(row.branch.id, list);
    }
    return byBranch;
  }

  /** Switching a shift back on needs its branch assignment, like creating one. */
  private async assertReactivatable(
    tenantId: string,
    staffId: string,
    scheduleId: string,
  ): Promise<void> {
    const row = await this.schedules.findOne({
      where: { id: scheduleId, staff: { id: staffId }, tenant: { id: tenantId } },
      relations: { branch: true },
    });
    if (row && !row.is_active) {
      await this.assertStaffAssignedToBranch(tenantId, staffId, row.branch.id);
    }
  }

  private dateOnly(value: Date | string): string {
    return typeof value === 'string'
      ? value.slice(0, 10)
      : new Date(value).toISOString().slice(0, 10);
  }

  private assertTimeOrder(start: string, end: string): void {
    if (toMinutes(end) <= toMinutes(start)) {
      throw new AppError(ErrorCode.BAD_REQUEST, {
        message: 'endTime must be after startTime',
      });
    }
  }

  private async assertStaff(tenantId: string, staffId: string): Promise<void> {
    const ok = await this.staff.exists({
      where: { id: staffId, tenant: { id: tenantId } },
    });
    if (!ok) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Staff member not found' });
    }
  }

  private async assertBranch(tenantId: string, branchId: string): Promise<void> {
    const ok = await this.branches.exists({
      where: { id: branchId, tenant: { id: tenantId } },
    });
    if (!ok) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'Branch not found in this clinic',
      });
    }
  }

  /**
   * A weekly schedule at a branch the staff member isn't even assigned to
   * (via `branch_users`) is silently unreachable: the "New Appointment"
   * employee picker filters staff by `branch_users`, so this person would
   * never even be selectable for that branch to begin with, while
   * `AvailabilityService` resolves recurring windows strictly by
   * `StaffSchedule.branch` — the two never meet, and the ONLY symptom is an
   * empty slot grid with no indication why. Rejecting the mismatch here, at
   * write time, is cheaper than ever having to diagnose it from an empty
   * read. A staff member with NO branch assignment at all (legacy data,
   * pre-dating branch assignment, or a single-branch clinic where the
   * assignment step was skipped) is let through — nothing to check against.
   */
  private async assertStaffAssignedToBranch(
    tenantId: string,
    staffId: string,
    branchId: string,
  ): Promise<void> {
    const profile = await this.staff.findOne({
      where: { id: staffId, tenant: { id: tenantId } },
      relations: { user: true },
    });
    if (!profile) {
      throw new AppError(ErrorCode.NOT_FOUND, { message: 'Staff member not found' });
    }

    const assignedAnywhere = await this.branchUsers.exists({
      where: { tenant: { id: tenantId }, user: { id: profile.user.id } },
    });
    // No branch assignment at all — legacy/unconfigured data, nothing to
    // check the schedule's branch against. `createSchedule`/`updateSchedule`
    // already validated `branchId` belongs to this TENANT via `assertBranch`.
    if (!assignedAnywhere) return;

    const assignedHere = await this.branchUsers.exists({
      where: {
        tenant: { id: tenantId },
        user: { id: profile.user.id },
        branch: { id: branchId },
      },
    });
    if (!assignedHere) {
      throw new AppError(ErrorCode.CONFLICT, {
        message:
          'This staff member is not assigned to the selected branch. Assign them to this branch first (Staff → Branches).',
        publicContext: { staffId, branchId },
      });
    }
  }

  private async assertNoScheduleOverlap(
    tenantId: string,
    staffId: string,
    dayOfWeek: number,
    startTime: string,
    endTime: string,
    excludeId?: string,
    repo: Repository<StaffSchedule> = this.schedules,
  ): Promise<void> {
    const existing = await repo.find({
      where: {
        staff: { id: staffId },
        tenant: { id: tenantId },
        day_of_week: dayOfWeek,
        is_active: true,
        ...(excludeId ? { id: Not(excludeId) } : {}),
      },
    });
    const s = toMinutes(startTime);
    const e = toMinutes(endTime);
    for (const row of existing) {
      if (overlaps(s, e, toMinutes(row.start_time), toMinutes(row.end_time))) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'This schedule overlaps an existing slot for the staff member on that day',
          publicContext: { conflictingScheduleId: row.id },
        });
      }
    }
  }

  /**
   * Open windows of a day may not overlap. A day is marked closed once: a
   * repeated "closed" request must not leave a second row behind, or deleting
   * the one on screen would still leave the branch closed.
   */
  private async assertNoWorkingHoursConflict(
    tenantId: string,
    branchId: string,
    candidate: Pick<
      WorkingHour,
      'day_of_week' | 'start_time' | 'end_time' | 'is_closed'
    >,
    excludeId: string | undefined,
    repo: Repository<WorkingHour>,
  ): Promise<void> {
    const existing = await repo.find({
      where: {
        branch: { id: branchId },
        tenant: { id: tenantId },
        day_of_week: candidate.day_of_week,
        is_closed: candidate.is_closed,
        ...(excludeId ? { id: Not(excludeId) } : {}),
      },
    });
    if (candidate.is_closed) {
      if (existing.length === 0) return;
      throw new AppError(ErrorCode.CONFLICT, {
        message: 'The branch is already marked as closed on that day',
        publicContext: { conflictingWorkingHoursId: existing[0].id },
      });
    }
    const s = toMinutes(candidate.start_time);
    const e = toMinutes(candidate.end_time);
    for (const row of existing) {
      if (overlaps(s, e, toMinutes(row.start_time), toMinutes(row.end_time))) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'These working hours overlap an existing open slot for the branch on that day',
          publicContext: { conflictingWorkingHoursId: row.id },
        });
      }
    }
  }
}
