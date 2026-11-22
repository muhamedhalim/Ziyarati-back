import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { fromCents } from '../../common/utils/money.util';
import { BranchScopeService } from '../../core/branch-scope/branch-scope.service';
import { PERMISSION } from '../../rbac/rbac.constants';
import { ActivityAuditService } from '../activity-log/activity-audit.service';
import { todayInZone } from '../analytics/analytics.constants';
import {
  asMonthSnapshot,
  mergeSnapshotBreakdowns,
  type MonthSnapshot,
} from '../analytics/closed-month-snapshot';
import { FinancialAnalyticsService } from '../analytics/financial-analytics.service';
import { queryReportingTimezone } from '../analytics/reporting-timezone.sql';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { postPeriodTerms } from '../staff/compensation/compensation-period-terms';
import { readClinicCurrency } from '../staff/compensation/compensation-core';
import { readClosedSnapshot } from './closed-snapshot';
import { scheduleFinanceCacheBust } from './finance-cache-bust';
import { readFinanceSettings } from './finance-settings';
import { recordTransition } from './finance-transitions';
import { lockPeriodExclusive, nextPeriod } from './period-lock';
import { PERIOD_PATTERN } from './dto/finance-periods.dto';

export type PeriodStatus = 'CLOSED' | 'OPEN' | 'CURRENT';

/** Why a month cannot be closed right now (null = it can). */
export type CloseBlock =
  | 'MONTH_NOT_ENDED'
  | 'EARLIER_MONTH_OPEN'
  | 'OPENING_PENDING'
  | 'ALREADY_CLOSED';

export interface PeriodRow {
  period: string;
  status: PeriodStatus;
  version: number | null;
  closedAt: string | null;
  reopenedAt: string | null;
  reopenReason: string | null;
  /** The month may be closed now. */
  canClose: boolean;
  closeBlockedBy: CloseBlock | null;
  /** The month is the latest closed month, so it may be reopened. */
  canReopen: boolean;
}

export interface PeriodsList {
  timezone: string;
  currentPeriod: string;
  /** The first tracked month; closing starts here. */
  firstPeriod: string;
  /** Newest first. */
  periods: PeriodRow[];
}

export interface ClosedPeriod {
  period: string;
  status: 'CLOSED';
  version: number;
  closedAt: string;
  periodic: number;
  minimumTopUp: number;
  /** Σ of the PERIODIC and MINIMUM_TOPUP entries this close posted, in the clinic currency. */
  postedAmount: number;
}

type PeriodDbRow = {
  id: string;
  period: string;
  status: 'CLOSED' | 'REOPENED';
  version: number;
  closed_at: Date | null;
  reopened_at: Date | null;
  reopen_reason: string | null;
};

const MAX_LISTED_MONTHS = 60;

const monthIndex = (period: string): number =>
  Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1;

function assertPeriod(period: string): void {
  if (!PERIOD_PATTERN.test(period)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, {
      message: 'period must be YYYY-MM',
    });
  }
}

/**
 * Month close and reopen (spec 018, R12, tasks T111/T115) — THE orchestrator. It is
 * the only code that depends on analytics (to build the snapshot) and on
 * compensation (to post the period terms); the leaf files never import it.
 *
 * A close runs in ONE transaction under the EXCLUSIVE advisory lock of (tenant,
 * month): every guarded write to that month waits for it (and gets a retryable
 * 409 `PERIOD_CLOSING` after 5 s). Inside it: validate, post the prorated periodic
 * and minimum entries, build the clinic-wide snapshot, store it, write the audit
 * transition. The cache bust is scheduled for AFTER the commit.
 */
@Injectable()
export class FinancePeriodsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly analytics: FinancialAnalyticsService,
    private readonly branchScope: BranchScopeService,
    private readonly activity: ActivityAuditService,
  ) {}

  // ─────────────────────────────── list ─────────────────────────────────── //

  async list(tenantId: string): Promise<PeriodsList> {
    const m = this.dataSource.manager;
    const [timezone, settings] = await Promise.all([
      queryReportingTimezone(m, tenantId),
      readFinanceSettings(m, tenantId),
    ]);
    const currentPeriod = todayInZone(timezone, new Date()).slice(0, 7);
    const firstPeriod = await this.firstTrackedPeriod(
      m,
      tenantId,
      timezone,
      settings,
      currentPeriod,
    );

    const rows = (await m.query(
      `SELECT "id", "period", "status", "version", "closed_at", "reopened_at", "reopen_reason"
         FROM "financial_periods" WHERE "tenantId" = $1`,
      [tenantId],
    )) as PeriodDbRow[];
    const byPeriod = new Map(rows.map((r) => [r.period.trim(), r]));
    const openingPending = await this.hasPendingOpening(m, tenantId);

    const periods: PeriodRow[] = [];
    let earlierAllClosed = true;
    let latestClosed: string | null = null;
    for (const r of rows) {
      if (r.status === 'CLOSED' && (latestClosed === null || r.period > latestClosed)) {
        latestClosed = r.period.trim();
      }
    }
    let period = firstPeriod;
    for (let i = 0; i < 600 && period <= currentPeriod; i++) {
      const row = byPeriod.get(period);
      const closed = row?.status === 'CLOSED';
      const isCurrent = period === currentPeriod;
      let blocked: CloseBlock | null = null;
      if (closed) blocked = 'ALREADY_CLOSED';
      else if (isCurrent || period > currentPeriod) blocked = 'MONTH_NOT_ENDED';
      else if (!earlierAllClosed) blocked = 'EARLIER_MONTH_OPEN';
      else if (openingPending) blocked = 'OPENING_PENDING';
      periods.push({
        period,
        status: closed ? 'CLOSED' : isCurrent ? 'CURRENT' : 'OPEN',
        version: row?.version ?? null,
        closedAt: row?.closed_at ? row.closed_at.toISOString() : null,
        reopenedAt: row?.reopened_at ? row.reopened_at.toISOString() : null,
        reopenReason: row?.reopen_reason ?? null,
        canClose: blocked === null,
        closeBlockedBy: blocked,
        canReopen: closed && period === latestClosed,
      });
      if (!closed) earlierAllClosed = false;
      period = nextPeriod(period);
    }
    return {
      timezone,
      currentPeriod,
      firstPeriod,
      periods: periods.reverse().slice(0, MAX_LISTED_MONTHS),
    };
  }

  // ─────────────────────────────── close ────────────────────────────────── //

  async close(
    tenantId: string,
    period: string,
    actorId: string | null,
  ): Promise<ClosedPeriod> {
    assertPeriod(period);
    const outcome = await this.dataSource.transaction(async (m) => {
      await lockPeriodExclusive(m, tenantId, period);

      // Everything below is read AFTER the lock is held, so a concurrent close
      // that committed while we waited is seen (→ ALREADY_CLOSED).
      const existing = await this.lockRow(m, tenantId, period);
      if (existing?.status === 'CLOSED') {
        throw new AppError(ErrorCode.ALREADY_CLOSED, {
          publicContext: { period },
        });
      }
      const timezone = await queryReportingTimezone(m, tenantId);
      const settings = await readFinanceSettings(m, tenantId);
      const currentPeriod = todayInZone(timezone, new Date()).slice(0, 7);
      if (period >= currentPeriod) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The month has not ended yet',
          publicContext: { period, reason: 'MONTH_NOT_ENDED' },
        });
      }
      const firstPeriod = await this.firstTrackedPeriod(
        m,
        tenantId,
        timezone,
        settings,
        currentPeriod,
      );
      if (period < firstPeriod) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The month is before financial tracking started',
          publicContext: { period, reason: 'BEFORE_TRACKING' },
        });
      }
      await this.assertEarlierMonthsClosed(m, tenantId, firstPeriod, period);
      if (await this.hasPendingOpening(m, tenantId)) {
        throw new AppError(ErrorCode.OPENING_PENDING, {
          publicContext: { period },
        });
      }

      const currency = await readClinicCurrency(m, tenantId);
      const terms = await postPeriodTerms(m, {
        tenantId,
        period,
        currency,
        timezone,
        trackingStartedAt: settings.compensationTrackingStartedAt,
        actorId,
      });
      const snapshot = await this.analytics.buildMonthSnapshot(
        tenantId,
        period,
        m,
      );

      const closedAt = new Date();
      let id: string;
      let version: number;
      if (existing) {
        // A reopened month closing again: the snapshot is replaced, the version moves on.
        version = existing.version + 1;
        await m.query(
          `UPDATE "financial_periods"
              SET "status" = 'CLOSED', "closed_at" = $3, "closed_by_user_id" = $4,
                  "snapshot" = $5::jsonb, "version" = $6, "updated_at" = now()
            WHERE "tenantId" = $1 AND "period" = $2`,
          [tenantId, period, closedAt, actorId, JSON.stringify(snapshot), version],
        );
        id = existing.id;
      } else {
        version = 1;
        const [row] = (await m.query(
          `INSERT INTO "financial_periods"
             ("tenantId", "period", "status", "closed_at", "closed_by_user_id", "snapshot", "version")
           VALUES ($1, $2, 'CLOSED', $3, $4, $5::jsonb, 1)
           RETURNING "id"`,
          [tenantId, period, closedAt, actorId, JSON.stringify(snapshot)],
        )) as Array<{ id: string }>;
        id = row.id;
      }

      const metrics = snapshot.summary.metrics;
      await recordTransition(m, tenantId, {
        entityType: 'financial_period',
        entityId: id,
        fromStatus: existing ? 'REOPENED' : null,
        toStatus: 'CLOSED',
        actorId,
        // The previous snapshot cannot live in the (size-bounded) audit metadata: its
        // headline figures and version are kept, the full document is replaced.
        metadata: {
          period,
          version,
          netSales: metrics.netSales,
          collectedRevenue: metrics.collectedRevenue,
          operatingExpenses: metrics.operatingExpenses,
          doctorCompensation: metrics.doctorCompensation,
          periodicPosted: terms.periodic,
          minimumTopUpPosted: terms.minimumTopUp,
        },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return {
        id,
        version,
        closedAt,
        terms,
        currency,
        previousVersion: existing?.version ?? null,
      };
    });

    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      branchId: null,
      action: 'finance.period.closed',
      entityType: 'financial_period',
      entityId: outcome.id,
      entityLabel: period,
      after: {
        period,
        status: 'CLOSED',
        version: outcome.version,
        currency: outcome.currency,
        periodicPosted: outcome.terms.periodic,
        minimumTopUpPosted: outcome.terms.minimumTopUp,
      },
    });
    return {
      period,
      status: 'CLOSED',
      version: outcome.version,
      closedAt: outcome.closedAt.toISOString(),
      periodic: outcome.terms.periodic,
      minimumTopUp: outcome.terms.minimumTopUp,
      postedAmount: fromCents(outcome.terms.totalCents),
    };
  }

  // ─────────────────────────────── reopen ───────────────────────────────── //

  async reopen(
    tenantId: string,
    period: string,
    reason: string,
    actorId: string | null,
  ): Promise<{ period: string; status: 'REOPENED'; version: number }> {
    assertPeriod(period);
    const trimmed = reason.trim();
    if (trimmed.length < 3) {
      throw new AppError(ErrorCode.REASON_REQUIRED);
    }
    const outcome = await this.dataSource.transaction(async (m) => {
      await lockPeriodExclusive(m, tenantId, period);
      const existing = await this.lockRow(m, tenantId, period);
      if (!existing || existing.status !== 'CLOSED') {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'The month is not closed',
          publicContext: { period, reason: 'NOT_CLOSED' },
        });
      }
      const [latest] = (await m.query(
        `SELECT MAX("period") AS period FROM "financial_periods"
          WHERE "tenantId" = $1 AND "status" = 'CLOSED'`,
        [tenantId],
      )) as Array<{ period: string | null }>;
      if (latest?.period?.trim() !== period) {
        throw new AppError(ErrorCode.INVALID_STATE, {
          message: 'Only the latest closed month can be reopened',
          publicContext: { period, reason: 'NOT_LATEST', latest: latest?.period ?? null },
        });
      }
      const version = existing.version + 1;
      await m.query(
        `UPDATE "financial_periods"
            SET "status" = 'REOPENED', "reopened_at" = now(), "reopened_by_user_id" = $3,
                "reopen_reason" = $4, "version" = $5, "updated_at" = now()
          WHERE "tenantId" = $1 AND "period" = $2`,
        [tenantId, period, actorId, trimmed, version],
      );
      await recordTransition(m, tenantId, {
        entityType: 'financial_period',
        entityId: existing.id,
        fromStatus: 'CLOSED',
        toStatus: 'REOPENED',
        actorId,
        reason: trimmed,
        metadata: { period, version },
      });
      scheduleFinanceCacheBust(m, tenantId);
      return { id: existing.id, version };
    });

    void this.activity.record({
      tenantId,
      actorUserId: actorId,
      branchId: null,
      action: 'finance.period.reopened',
      entityType: 'financial_period',
      entityId: outcome.id,
      entityLabel: period,
      after: { period, status: 'REOPENED', version: outcome.version },
    });
    return { period, status: 'REOPENED', version: outcome.version };
  }

  // ───────────────────────────── snapshot ───────────────────────────────── //

  /**
   * The stored snapshot of a closed month. It is CLINIC-WIDE, so a branch-restricted
   * caller is refused; the per-doctor compensation column needs `compensation.read` (OD-13).
   */
  async snapshot(
    tenantId: string,
    period: string,
    user: AuthenticatedUser,
  ): Promise<{ period: string; version: number; closedAt: string | null; snapshot: MonthSnapshot }> {
    assertPeriod(period);
    const scope = await this.branchScope.resolve(tenantId, user);
    if (scope.branchIds !== null) {
      throw new AppError(ErrorCode.PERMISSION_DENIED, {
        message: 'The month snapshot covers the whole clinic',
      });
    }
    const stored = await readClosedSnapshot(
      this.dataSource.manager,
      tenantId,
      period,
    );
    const snapshot = stored ? asMonthSnapshot(stored.snapshot, period) : null;
    if (!stored || !snapshot) {
      throw new AppError(ErrorCode.NOT_FOUND, {
        message: 'This month has no closed snapshot',
      });
    }
    if (!user.permissions.includes(PERMISSION.COMPENSATION_READ)) {
      snapshot.breakdowns.doctor = mergeSnapshotBreakdowns(
        [snapshot.breakdowns.doctor],
        true,
      );
    }
    return {
      period,
      version: stored.version,
      closedAt: stored.closedAt ? stored.closedAt.toISOString() : null,
      snapshot,
    };
  }

  // ─────────────────────────────── helpers ──────────────────────────────── //

  /** The period's row, locked, or null. */
  private async lockRow(
    m: EntityManager,
    tenantId: string,
    period: string,
  ): Promise<PeriodDbRow | null> {
    const rows = (await m.query(
      `SELECT "id", "period", "status", "version", "closed_at", "reopened_at", "reopen_reason"
         FROM "financial_periods"
        WHERE "tenantId" = $1 AND "period" = $2 FOR UPDATE`,
      [tenantId, period],
    )) as PeriodDbRow[];
    return rows[0] ?? null;
  }

  /** The earliest month finance is tracked from: the earliest go-live, else the tenant's creation month. */
  private async firstTrackedPeriod(
    m: Pick<EntityManager, 'query'>,
    tenantId: string,
    timezone: string,
    settings: Awaited<ReturnType<typeof readFinanceSettings>>,
    currentPeriod: string,
  ): Promise<string> {
    const starts = [
      settings.treasuryTrackingStartedAt,
      settings.compensationTrackingStartedAt,
    ].filter((d): d is Date => d !== null);
    let start: Date | null = starts.length
      ? new Date(Math.min(...starts.map((d) => d.getTime())))
      : null;
    if (!start) {
      const [row] = (await m.query(
        `SELECT "created_at" FROM "tenants" WHERE "id" = $1`,
        [tenantId],
      )) as Array<{ created_at: Date }>;
      start = row?.created_at ?? null;
    }
    const period = start ? todayInZone(timezone, start).slice(0, 7) : currentPeriod;
    return period > currentPeriod ? currentPeriod : period;
  }

  /** Every month from `first` up to the one before `period` must be closed. */
  private async assertEarlierMonthsClosed(
    m: Pick<EntityManager, 'query'>,
    tenantId: string,
    first: string,
    period: string,
  ): Promise<void> {
    const needed = monthIndex(period) - monthIndex(first);
    if (needed <= 0) return;
    const [row] = (await m.query(
      `SELECT COUNT(*)::int AS closed FROM "financial_periods"
        WHERE "tenantId" = $1 AND "status" = 'CLOSED' AND "period" >= $2 AND "period" < $3`,
      [tenantId, first, period],
    )) as Array<{ closed: number }>;
    if (row.closed < needed) {
      throw new AppError(ErrorCode.INVALID_STATE, {
        message: 'An earlier month is still open',
        publicContext: { period, reason: 'EARLIER_MONTH_OPEN' },
      });
    }
  }

  /** A calculated gateway-clearing opening still waiting for the Owner's decision blocks the first close (OD-11). */
  private async hasPendingOpening(
    m: Pick<EntityManager, 'query'>,
    tenantId: string,
  ): Promise<boolean> {
    const rows = (await m.query(
      `SELECT 1 FROM "treasury_adjustments"
        WHERE "tenantId" = $1 AND "source" = 'CLEARING_OPENING' AND "status" = 'PROPOSED'
        LIMIT 1`,
      [tenantId],
    )) as unknown[];
    return rows.length > 0;
  }
}

