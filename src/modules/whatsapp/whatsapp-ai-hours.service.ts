import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { Branch } from '../../entities/SaaS-Core/Branch';
import { WorkingHour } from '../../entities/Staff/WorkingHour';
import { Holiday } from '../../entities/Calendar&Appointments/Holiday';
import { BranchHoursRow, isOpenAt } from '../scheduling/branch-hours';
import { holidayAppliesOn } from '../scheduling/holiday.service';
import { safeZone, zonedYmd } from '../scheduling/timezone.util';

/**
 * Is the clinic open right now? Reads `working_hours`, `holidays` and
 * `Branch.timezone` — the same sources, through the same rule
 * (`scheduling/branch-hours.ts`), the booking engine uses — so the AI schedule
 * can never disagree with the hours the clinic published.
 *
 * A holiday closes its branch for the whole local day (a clinic-wide holiday,
 * `branch IS NULL`, closes every branch), exactly as it blocks booking.
 *
 * Tenant-scoped on every read. Throws on a read failure — the policy service
 * turns that into `POLICY_READ_FAILED`, i.e. fails closed.
 */
@Injectable()
export class WhatsappAiHoursService {
  constructor(
    @InjectRepository(WorkingHour)
    private readonly hours: Repository<WorkingHour>,
    @InjectRepository(Branch)
    private readonly branches: Repository<Branch>,
    @InjectRepository(Holiday)
    private readonly holidays: Repository<Holiday>,
  ) {}

  /**
   * `branchId` given → that branch. Otherwise the clinic as a whole: open when
   * ANY of its active branches is open (a conversation not tied to a branch
   * belongs to the clinic, and a clinic with one branch open is open).
   *
   * `null` = no hours configured for the scope, so the schedule is not
   * applicable (see `isOpenAt`). A holiday does not make hours "configured": a
   * clinic with no hours stays not-applicable on a holiday too.
   */
  async isOpen(
    tenantId: string,
    branchId: string | null,
    at: Date = new Date(),
  ): Promise<boolean | null> {
    const facts = await this.load(tenantId, branchId);
    return facts ? openAt(facts, at) : null;
  }

  /**
   * Was the clinic open at any moment in (`from`, `to`]? Sampled every
   * {@link SAMPLE_MINUTES} minutes over the facts read ONCE — hours are minute
   * windows set by people, so a shorter opening is not a real case. A span
   * longer than {@link MAX_SPAN_DAYS} counts as "yes" without sampling. `null`
   * = no hours configured.
   *
   * Used by the after-hours reply: one reply per closed PERIOD means "not again
   * until the clinic has opened since the last one".
   */
  async wasOpenBetween(
    tenantId: string,
    branchId: string | null,
    from: Date,
    to: Date = new Date(),
  ): Promise<boolean | null> {
    const facts = await this.load(tenantId, branchId);
    if (!facts) return null;
    // Whether hours are configured does not depend on the instant.
    if (openAt(facts, to) === null) return null;
    const span = to.getTime() - from.getTime();
    if (span <= 0) return false;
    if (span > MAX_SPAN_DAYS * 86_400_000) return true;
    const step = SAMPLE_MINUTES * 60_000;
    for (let t = from.getTime() + step; t < to.getTime(); t += step) {
      if (openAt(facts, new Date(t)) === true) return true;
    }
    return openAt(facts, to) === true;
  }

  /** Every fact the decision needs, read once and tenant-scoped; null = no active branch. */
  private async load(
    tenantId: string,
    branchId: string | null,
  ): Promise<HoursFacts | null> {
    const branches = await this.branches.find({
      where: {
        tenant: { id: tenantId },
        is_active: true,
        ...(branchId ? { id: branchId } : {}),
      },
      select: { id: true, timezone: true },
    });
    if (branches.length === 0) return null;

    const ids = branches.map((b) => b.id);
    const [rows, holidays] = await Promise.all([
      this.hours.find({
        where: { tenant: { id: tenantId }, branch: { id: In(ids) } },
        relations: { branch: true },
        select: {
          id: true,
          day_of_week: true,
          start_time: true,
          end_time: true,
          is_closed: true,
          branch: { id: true },
        },
      }),
      this.holidays.find({
        where: { tenant: { id: tenantId } },
        relations: { branch: true },
        select: {
          id: true,
          date: true,
          is_recurring: true,
          branch: { id: true },
        },
      }),
    ]);
    return { branches, rows: rows ?? [], holidays: holidays ?? [] };
  }
}

const SAMPLE_MINUTES = 15;
const MAX_SPAN_DAYS = 7;

interface HoursFacts {
  branches: Pick<Branch, 'id' | 'timezone'>[];
  rows: WorkingHour[];
  holidays: Holiday[];
}

/**
 * The clinic is open when ANY of the branches in scope is open: inside its hours
 * and not on a holiday (clinic-wide, or that branch's own). `null` when no
 * branch in scope has hours configured.
 */
function openAt(facts: HoursFacts, at: Date): boolean | null {
  let anyConfigured = false;
  for (const b of facts.branches) {
    const own: BranchHoursRow[] = facts.rows.filter(
      (r) => r.branch?.id === b.id,
    );
    const open = isOpenAt(own, b.timezone, at);
    if (open === null) continue;
    anyConfigured = true;
    if (!open) continue;
    const ymd = zonedYmd(at, safeZone(b.timezone));
    const onHoliday = facts.holidays.some(
      (h) => (!h.branch || h.branch.id === b.id) && holidayAppliesOn(h, ymd),
    );
    if (!onHoliday) return true;
  }
  return anyConfigured ? false : null;
}
