import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { TenantApprovalStatus } from '../../entities/enums';
import { SettingKey } from '../platform/settings.registry';
import { SystemSettingService } from '../platform/system-setting.service';

/** A clinic's own free-trial window (`tenants.trial_started_at` / `trial_ends_at`). */
export interface TenantTrialWindow {
  startedAt: Date;
  endsAt: Date;
}

/**
 * The approval states a clinic can only be in BEFORE its first approval: the
 * state machine (`TenantService.transition`) reaches REJECTED only from a
 * pending state, and APPROVED again only from SUSPENDED. Leaving one of these
 * for APPROVED is therefore the clinic's FIRST approval.
 */
const NEVER_APPROVED: ReadonlySet<TenantApprovalStatus> = new Set([
  TenantApprovalStatus.PENDING_VERIFICATION,
  TenantApprovalStatus.PENDING_APPROVAL,
  TenantApprovalStatus.REJECTED,
]);

/**
 * `manager.query` of an UPDATE … RETURNING resolves to `[rows, affected]` on
 * the postgres driver; a plain row array elsewhere (and in unit tests).
 */
function firstResultSet(result: unknown[]): unknown[] {
  return Array.isArray(result[0]) ? (result[0] as unknown[]) : result;
}

/**
 * SQL: "this clinic holds no subscription that should cost it its automatic
 * trial". Written once so `startOnFirstApproval` and the backfill migration
 * (`1730149000000-BackfillLostClinicTrials`) cannot disagree.
 *
 * Any subscription row — soft-deleted included — means the clinic already had a
 * plan trial or paid access, EXCEPT one that never became either: still
 * PENDING_PAYMENT, or CANCELLED with no money ever captured on it
 * (an INITIAL checkout abandoned while the clinic was still pending approval,
 * which the pending-payment expiry later cancelled). Such a row used to
 * forfeit the trial (BAO-04) although the clinic had paid for and used nothing.
 * A cancelled row that DID capture money (PAID / REFUNDED invoice) still counts.
 *
 * @param tenantRef SQL expression for the clinic id (a bind parameter or column)
 */
export function noTrialForfeitingSubscriptionSql(tenantRef: string): string {
  return `NOT EXISTS (
                SELECT 1 FROM "subscriptions" s
                 WHERE s."tenantId" = ${tenantRef}
                   AND NOT (
                         s."status" IN ('PENDING_PAYMENT', 'CANCELLED')
                     AND NOT EXISTS (
                           SELECT 1 FROM "subscription_invoices" i
                            WHERE i."subscription_id" = s."id"::text
                              AND i."status" IN ('PAID', 'REFUNDED')
                         )
                       )
              )`;
}

/** The registry bounds of `billing.trial_duration_days` (settings.registry.ts). */
const MIN_TRIAL_DAYS = 1;
const MAX_TRIAL_DAYS = 365;
const DEFAULT_TRIAL_DAYS = 14;

/**
 * A stored setting is validated on write, but seeds and old rows never were —
 * so a non-number, a fraction or an out-of-range value is normalised here
 * rather than producing an empty or century-long trial.
 */
export function normalizeTrialDays(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : NaN;
  if (Number.isNaN(n)) return DEFAULT_TRIAL_DAYS;
  return Math.min(MAX_TRIAL_DAYS, Math.max(MIN_TRIAL_DAYS, Math.round(n)));
}

/**
 * The clinic-level free trial: the ONE reader and writer of
 * `tenants.trial_started_at` / `trial_ends_at`.
 *
 * Every clinic gets ONE automatic free trial, counted from its FIRST approval
 * by the platform (every creation path — self-registration, platform
 * creation, the Excel import — starts PENDING_VERIFICATION, and a clinic
 * cannot use the product before it is approved, so its trial must not run
 * down while it waits), whatever the platform's billing mode is: in PAID mode
 * it is the clinic's free access until `trial_ends_at` (no plan, no "Start
 * free trial" click); in FREE mode it is what keeps the clinic in when the
 * super admin later switches the platform to PAID. A re-approval after a
 * suspension never starts another one.
 * `AccessControlService` is the only consumer of {@link getActive} for access
 * decisions; it never re-derives the window.
 *
 * Invariants:
 *  - written ONCE per clinic: every write is `WHERE trial_started_at IS NULL`,
 *    so nothing — a mode switch, a re-run, a later change to
 *    `billing.trial_duration_days` — can reset, extend or shorten a window;
 *  - one database clock: the window is stamped with `now()` and compared with
 *    `clock_timestamp()`, both on the database, both `timestamptz`, so the
 *    expiry instant is exact and independent of any process or clinic timezone;
 *  - exactly `days × 24h`, the same length `SubscriptionService` gives a plan
 *    trial. Added as HOURS, never as `days`: `timestamptz + '14 days'` follows
 *    the session TimeZone's DST rules and would make a window that crosses a
 *    DST change an hour longer or shorter;
 *  - one trial per clinic: a clinic with a window (running or spent) can never
 *    start a second, plan trial (`SubscriptionService.trialBlockReason`).
 *    Only legacy clinics without a window keep the old "Start free trial" flow.
 */
@Injectable()
export class TenantTrialService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly settings: SystemSettingService,
  ) {}

  /**
   * Start the clinic's trial on the APPROVAL transaction (so a rolled-back
   * approval leaves no window), in FREE and PAID mode alike — but only when
   * this is its FIRST approval (`previousStatus` is a never-approved state)
   * and it has no subscription history (soft-deleted rows count: a plan trial
   * or a purchase made while pending already was its trial / is paid access) —
   * except a subscription that never became either: an unpaid, abandoned
   * checkout (see {@link noTrialForfeitingSubscriptionSql}).
   *
   * Written once: the conditional UPDATE takes the row lock, so a concurrent
   * second call re-checks `IS NULL` after the first commits and writes nothing.
   * Returns whether a window was written.
   */
  async startOnFirstApproval(
    manager: EntityManager,
    tenantId: string,
    previousStatus: TenantApprovalStatus,
  ): Promise<boolean> {
    if (!NEVER_APPROVED.has(previousStatus)) return false;
    const days = normalizeTrialDays(
      await this.settings.getTyped<number>(SettingKey.TRIAL_DURATION_DAYS),
    );
    const rows: unknown[] = await manager.query(
      `UPDATE "tenants"
          SET "trial_started_at" = now(),
              "trial_ends_at"    = now() + make_interval(hours => $2::int * 24)
        WHERE "id" = $1
          AND "trial_started_at" IS NULL
          AND ${noTrialForfeitingSubscriptionSql('$1')}
        RETURNING "id"`,
      [tenantId, days],
    );
    return firstResultSet(rows).length > 0;
  }

  /**
   * True while the clinic's automatic trial is still to come: it has never
   * been approved and has no window. A plan trial started now would run down
   * while the clinic cannot use the product, and would cost it the automatic
   * one — `SubscriptionService.trialBlockReason` refuses it (AWAITING_APPROVAL).
   */
  async awaitsFirstApproval(tenantId: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM "tenants"
        WHERE "id" = $1
          AND "trial_started_at" IS NULL
          AND "approval_status" = ANY($2::"tenants_approval_status_enum"[])`,
      [tenantId, [...NEVER_APPROVED]],
    );
    return rows.length > 0;
  }

  /**
   * The clinic's trial window while it is still running, else null. The
   * boundary is exclusive: at `trial_ends_at` itself the trial is over.
   *
   * Pass the caller's `manager` when inside a transaction (FND-047, same rule
   * as `FreeAccessOverrideService.getActive`), so this read reuses that
   * connection instead of borrowing a second one from the pool.
   */
  async getActive(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<TenantTrialWindow | null> {
    const runner = manager ?? this.dataSource;
    const rows: { trial_started_at: Date; trial_ends_at: Date }[] =
      await runner.query(
        `SELECT "trial_started_at", "trial_ends_at"
           FROM "tenants"
          WHERE "id" = $1
            AND "deleted_at" IS NULL
            AND "trial_started_at" IS NOT NULL
            AND "trial_ends_at" > clock_timestamp()`,
        [tenantId],
      );
    const row = rows[0];
    return row
      ? {
          startedAt: new Date(row.trial_started_at),
          endsAt: new Date(row.trial_ends_at),
        }
      : null;
  }

  /**
   * The clinic's standing AND its trial window from ONE read of its `tenants`
   * row — what `AccessControlService.resolveBase` needs first, in every
   * billing mode: a clinic that is not APPROVED and active has no access path
   * at all, whatever else it holds. A missing or soft-deleted row is reported
   * as `exists: false` so the caller fails closed.
   *
   * `trial` follows {@link getActive}'s rule exactly (exclusive end, database
   * clock), so the two can never disagree about whether a window is running.
   */
  async getAccessState(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<{
    exists: boolean;
    approvalStatus: TenantApprovalStatus | null;
    isActive: boolean;
    trial: TenantTrialWindow | null;
  }> {
    const runner = manager ?? this.dataSource;
    const rows: {
      approval_status: TenantApprovalStatus;
      is_active: boolean;
      trial_started_at: Date | null;
      trial_ends_at: Date | null;
      trial_running: boolean;
    }[] = await runner.query(
      `SELECT "approval_status", "is_active", "trial_started_at", "trial_ends_at",
              ("trial_started_at" IS NOT NULL
               AND "trial_ends_at" > clock_timestamp()) AS "trial_running"
         FROM "tenants"
        WHERE "id" = $1 AND "deleted_at" IS NULL`,
      [tenantId],
    );
    const row = rows[0];
    if (!row) {
      return { exists: false, approvalStatus: null, isActive: false, trial: null };
    }
    return {
      exists: true,
      approvalStatus: row.approval_status,
      isActive: row.is_active === true,
      trial:
        row.trial_running && row.trial_started_at && row.trial_ends_at
          ? {
              startedAt: new Date(row.trial_started_at),
              endsAt: new Date(row.trial_ends_at),
            }
          : null,
    };
  }

  /** Whether this clinic has ever been given a clinic-level trial (running or spent). */
  async hasHadTrial(tenantId: string): Promise<boolean> {
    const rows: unknown[] = await this.dataSource.query(
      `SELECT 1 FROM "tenants" WHERE "id" = $1 AND "trial_started_at" IS NOT NULL`,
      [tenantId],
    );
    return rows.length > 0;
  }
}
