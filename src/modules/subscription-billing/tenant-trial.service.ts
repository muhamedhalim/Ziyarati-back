import { Injectable, Optional } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

import { TenantApprovalStatus } from '../../entities/enums';
import { TRIAL_MESSAGE_STAGE } from '../../entities/SaaS-Core/TrialEngagementMessage';
import { SettingKey } from '../platform/settings.registry';
import { SystemSettingService } from '../platform/system-setting.service';
import { BillingModeService } from './billing-mode.service';
import { resolveTrialEngagementConfig } from './trial-engagement.config';
import { claimWindowMessage } from './trial-window-ledger';
import { PLATFORM_ADMIN_AUDIT_ACTION } from '../platform/platform-admin-audit.service';
import { isSystemTenantSlug } from '../../common/tenancy/system-tenants';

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
    /** Optional so a caller that never claims a welcome (and its unit tests) need not provide it. */
    @Optional() private readonly billingMode?: BillingModeService,
  ) {}

  /**
   * Claims the clinic's WELCOME / "your trial has started" message on the
   * APPROVAL transaction — the ledger row and the outbox job that delivers it
   * are written atomically with the approval, so an approved clinic is never
   * left without its welcome and a rolled-back approval leaves none.
   *
   * Only while trial messaging is live (switch on AND paid mode — the same
   * `resolveTrialEngagementConfig` the sweep and the deliverer use): in FREE
   * mode a countdown to the trial's end would be misleading, and nothing here
   * changes what production does today. When messaging is off, the sweep claims
   * the welcome later if it is still fresh, or records it MISSED.
   *
   * Idempotent by the ledger's own unique index, so it is safe next to the
   * sweep: whichever claims first wins, the other is a no-op. Returns whether
   * this call wrote the message.
   */
  async claimWelcomeOnApproval(
    manager: EntityManager,
    tenantId: string,
  ): Promise<boolean> {
    if (!this.billingMode) return false;
    const cfg = await resolveTrialEngagementConfig(
      this.settings,
      this.billingMode,
    );
    if (!cfg.active) return false;

    const rows: { trial_started_at: Date; trial_ends_at: Date }[] =
      await manager.query(
        `SELECT "trial_started_at", "trial_ends_at"
           FROM "tenants"
          WHERE "id" = $1 AND "trial_started_at" IS NOT NULL`,
        [tenantId],
      );
    const window = rows[0];
    if (!window) return false;

    const id = await claimWindowMessage(manager, {
      tenantId,
      stage: TRIAL_MESSAGE_STAGE.WELCOME,
      sequence: 0,
      dueAt: new Date(window.trial_started_at),
      trialEndsAt: new Date(window.trial_ends_at),
      cancelReason: null,
    });
    return id !== null;
  }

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
        RETURNING "id", "trial_started_at", "trial_ends_at"`,
      [tenantId, days],
    );
    const written = firstResultSet(rows) as {
      trial_started_at?: Date;
      trial_ends_at?: Date;
    }[];
    if (written.length === 0) return false;

    // Audit trail (T2.7): in the SAME transaction, so a rolled-back approval
    // leaves neither a window nor a row claiming one started. Only dates and
    // the configured length are recorded — nothing about the clinic's contacts
    // or billing.
    await manager.query(
      `INSERT INTO "audit_logs" ("action", "entity_type", "entity_id", "tenantId", "new_values")
       VALUES ($1, 'tenant', $2, $2, $3::jsonb)`,
      [
        PLATFORM_ADMIN_AUDIT_ACTION.TENANT_TRIAL_STARTED,
        tenantId,
        JSON.stringify({
          days,
          trialStartedAt: written[0].trial_started_at ?? null,
          trialEndsAt: written[0].trial_ends_at ?? null,
        }),
      ],
    );
    return true;
  }

  /**
   * Records, once per clinic, that its automatic trial window has ended (T2.7).
   * Expiry itself needs no job — it is decided per request on the database
   * clock — so this is purely the audit trail, written by the daily lifecycle
   * sweep. Idempotent per window END: a clinic that already has a
   * `tenant.trial.ended` row for its current `trial_ends_at` is skipped, so
   * re-runs, overlapping runs and the first run over history settle on one row
   * per ended window — and a trial a super admin reopened (`extend`, SUB-07)
   * gets a second row when it ends again. Bounded per run; a larger backlog
   * drains over the next runs. Returns how many rows it wrote.
   */
  async recordEndedTrials(batchSize = 500, maxBatches = 20): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const rows: unknown[] = await this.dataSource.query(
        `INSERT INTO "audit_logs" ("action", "entity_type", "entity_id", "tenantId", "new_values")
         SELECT $1, 'tenant', t."id", t."id",
                jsonb_build_object(
                  'trialStartedAt', t."trial_started_at",
                  'trialEndsAt',    t."trial_ends_at")
           FROM "tenants" t
          WHERE t."deleted_at" IS NULL
            AND t."trial_started_at" IS NOT NULL
            AND t."trial_ends_at" <= clock_timestamp()
            AND NOT EXISTS (
              SELECT 1 FROM "audit_logs" a
               WHERE a."tenantId" = t."id" AND a."action" = $1 AND a."entity_id" = t."id"
                 AND (a."new_values"->>'trialEndsAt')::timestamptz = t."trial_ends_at")
          ORDER BY t."trial_ends_at" ASC
          LIMIT $2
       RETURNING "id"`,
        [PLATFORM_ADMIN_AUDIT_ACTION.TENANT_TRIAL_ENDED, batchSize],
      );
      const written = firstResultSet(rows).length;
      total += written;
      if (written < batchSize) break;
    }
    return total;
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
   *
   * `systemTenant` is present (and `true`) only for a platform-owned system
   * tenant that is not a clinic — today the Guest Discovery tenant that hosts
   * the patient-facing assistant (see `common/tenancy/system-tenants.ts`).
   */
  async getAccessState(
    tenantId: string,
    manager?: EntityManager,
  ): Promise<{
    exists: boolean;
    approvalStatus: TenantApprovalStatus | null;
    isActive: boolean;
    trial: TenantTrialWindow | null;
    systemTenant?: true;
  }> {
    const runner = manager ?? this.dataSource;
    const rows: {
      approval_status: TenantApprovalStatus;
      is_active: boolean;
      trial_started_at: Date | null;
      trial_ends_at: Date | null;
      trial_running: boolean;
      slug?: string | null;
    }[] = await runner.query(
      `SELECT "approval_status", "is_active", "trial_started_at", "trial_ends_at", "slug",
              ("trial_started_at" IS NOT NULL
               AND "trial_ends_at" > clock_timestamp()) AS "trial_running"
         FROM "tenants"
        WHERE "id" = $1 AND "deleted_at" IS NULL`,
      [tenantId],
    );
    const row = rows[0];
    if (!row) {
      return {
        exists: false,
        approvalStatus: null,
        isActive: false,
        trial: null,
      };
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
      ...(isSystemTenantSlug(row.slug) ? { systemTenant: true as const } : {}),
    };
  }

  /**
   * The clinic's trial window whether it is still running or already spent, else
   * null when it never had one. {@link getActive} answers "may it use the
   * platform"; this answers "when did / does the trial end" for the lock screen.
   */
  async getWindow(tenantId: string): Promise<TenantTrialWindow | null> {
    const rows: {
      trial_started_at: Date | null;
      trial_ends_at: Date | null;
    }[] = await this.dataSource.query(
      `SELECT "trial_started_at", "trial_ends_at"
           FROM "tenants"
          WHERE "id" = $1 AND "deleted_at" IS NULL`,
      [tenantId],
    );
    const row = rows[0];
    return row?.trial_started_at && row.trial_ends_at
      ? {
          startedAt: new Date(row.trial_started_at),
          endsAt: new Date(row.trial_ends_at),
        }
      : null;
  }

  /**
   * Ends a RUNNING trial now, inside the caller's transaction (decision A5): a
   * clinic that has just paid for a plan is on that plan, with that plan's
   * limits — the free window must not keep shadowing it (SUB-13; access rule 3b
   * lets a running trial win over any subscription). A spent or absent window is
   * left alone; the start is never touched. Returns whether a window was closed.
   */
  async closeOnActivation(
    manager: EntityManager,
    tenantId: string,
  ): Promise<boolean> {
    const rows: unknown[] = await manager.query(
      `UPDATE "tenants"
          SET "trial_ends_at" = now()
        WHERE "id" = $1
          AND "trial_started_at" IS NOT NULL
          AND "trial_ends_at" > now()
        RETURNING "id"`,
      [tenantId],
    );
    return firstResultSet(rows).length > 0;
  }

  /**
   * Super-admin extension (SUB-07), inside the caller's transaction: adds `days`
   * whole days to the window, counted from the current end while it is still
   * running and from NOW when it has already ended (a reopened trial). A clinic
   * that never had a window is given one starting now — the only other place a
   * window is ever written besides {@link startOnFirstApproval}, and only by an
   * explicit admin act. `trial_started_at` of an existing window is never moved,
   * so what the clinic already used stays inside it (decision D3).
   *
   * The row is locked first so two concurrent extensions add up instead of one
   * overwriting the other, and the previous end is read under that lock for the
   * audit record. Returns null when the clinic does not exist.
   */
  async extend(
    manager: EntityManager,
    tenantId: string,
    days: number,
  ): Promise<{
    startedAt: Date;
    endsAt: Date;
    previousEndsAt: Date | null;
    granted: boolean;
  } | null> {
    const locked: { trial_ends_at: Date | null }[] = await manager.query(
      `SELECT "trial_ends_at" FROM "tenants"
        WHERE "id" = $1 AND "deleted_at" IS NULL
        FOR UPDATE`,
      [tenantId],
    );
    if (locked.length === 0) return null;
    const previous = locked[0].trial_ends_at
      ? new Date(locked[0].trial_ends_at)
      : null;

    const rows: { trial_started_at: Date; trial_ends_at: Date }[] =
      await manager.query(
        `UPDATE "tenants"
            SET "trial_started_at" = COALESCE("trial_started_at", now()),
                "trial_ends_at" =
                  GREATEST(COALESCE("trial_ends_at", now()), now())
                  + make_interval(hours => $2::int * 24)
          WHERE "id" = $1
        RETURNING "trial_started_at", "trial_ends_at"`,
        [tenantId, days],
      );
    const row = firstResultSet(rows)[0] as
      | { trial_started_at: Date; trial_ends_at: Date }
      | undefined;
    if (!row) return null;
    return {
      startedAt: new Date(row.trial_started_at),
      endsAt: new Date(row.trial_ends_at),
      previousEndsAt: previous,
      granted: previous === null,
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
