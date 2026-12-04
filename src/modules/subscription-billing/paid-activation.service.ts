import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { AppError, ErrorCode } from '../../common/errors';
import { SystemSetting } from '../../entities/System&Lookup/SystemSetting';
import { TenantApprovalStatus } from '../../entities/enums';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
} from '../platform/platform-admin-audit.service';
import { SettingKey } from '../platform/settings.registry';
import { SystemSettingService } from '../platform/system-setting.service';
import { AccessControlService } from './access-control.service';
import { BillingModeService } from './billing-mode.service';
import { FreeAccessOverrideService } from './free-access-override.service';
import {
  BILLING_MODE_SETTING_KEY,
  BillingMode,
  LOCKED_BILLING_MODE,
  isBillingModeLocked,
} from './platform-billing.constants';
import { normalizeTrialDays } from './tenant-trial.service';

/**
 * `system_settings.key` of the one-time activation stamp. Deliberately NOT a
 * {@link SettingKey}: it is not an editable setting, so the console never lists
 * it and no one can clear it by saving the settings page.
 */
export const PAID_ACTIVATED_SETTING_KEY = 'billing.paid_activated_at';

/** What the operator must type to run the activation. */
export const PAID_ACTIVATION_CONFIRMATION = 'ACTIVATE PAID';

const ACTIVATION_LOCK = 'billing.paid_activation';

export interface PaidActivationStamp {
  at: string;
  by: string | null;
  reason: string;
  trialDays: number;
  clinicsGivenWindow: number;
  previousMode: string;
}

export interface PaidActivationReadiness {
  mode: BillingMode;
  /** Set once the activation has run; the command refuses to run again. */
  activation: PaidActivationStamp | null;
  trialDays: number;
  /** Active plans a locked clinic could buy — zero means a lock with no way out. */
  activePlans: number;
  trialMessagesEnabled: boolean;
  clinics: {
    /** APPROVED and active — the only clinics enforcement can lock out. */
    approved: number;
    /** Hold a usable paid subscription: untouched. */
    withPaidAccess: number;
    /** Hold an admin free-access grant: untouched. */
    withFreeAccessGrant: number;
    /** Would be locked at once — the activation gives each a fresh window. */
    needingWindow: number;
    /** Of those, ones whose existing window is still running (it is extended, never shortened). */
    needingWindowStillRunning: number;
    /** Not approved (pending, rejected, suspended): their window starts at approval. */
    notApproved: number;
  };
  /**
   * Approved clinics that would be refused RIGHT NOW under paid enforcement: no
   * usable subscription, no grant and no running window. Must be zero after the
   * activation (acceptance criterion 9).
   */
  uncovered: number;
}

interface Classified {
  approved: string[];
  withPaidAccess: string[];
  withFreeAccessGrant: string[];
  needingWindow: string[];
  needingWindowStillRunning: string[];
  uncovered: string[];
}

export interface PaidActivationResult {
  activatedAt: string;
  mode: BillingMode;
  trialDays: number;
  clinicsGivenWindow: number;
  windowEndsAt: string;
  trialMessagesEnabled: true;
  previousWindowMessagesCleared: number;
  uncoveredAfter: number;
}

/**
 * The ONE safe way to turn the platform from FREE to PAID (subscription audit
 * 2026-11-11, SUB-01).
 *
 * Why not just flip `billing.mode`: every clinic is APPROVED with access that
 * only exists because enforcement is off. Its trial window (stamped at its first
 * approval) is long over, or it never had one, so the flip would lock every
 * existing clinic in the same second.
 *
 * The activation does everything in ONE transaction, under a lock, exactly once
 * (the `billing.paid_activated_at` stamp is written in the same transaction):
 *  1. gives each approved clinic that would otherwise be locked a fresh
 *     `[now, now + trial days]` window — owner assumption A1: every existing clinic
 *     gets a full trial from the activation day, with the same messages and
 *     expiry rules as any trial, and its earlier, free usage is not billed;
 *  2. turns on trial messaging (it runs only in paid mode);
 *  3. sets `billing.mode = paid`;
 *  4. re-checks that no approved clinic is left uncovered, and rolls everything
 *     back if one is.
 *
 * PAID-ONLY PLATFORM (2026-12-04): the platform is now locked to PAID
 * (`LOCKED_BILLING_MODE`), so outside tests this command always finds the
 * platform already paid and refuses (409) — it is kept, not deleted, because
 * the lock is the newer rule and the command's tests still document SUB-01.
 * There is no rollback to FREE any more; a clinic that needs time is given a
 * trial extension or a free-access override instead.
 */
@Injectable()
export class PaidActivationService {
  private readonly logger = new Logger(PaidActivationService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly mode: BillingModeService,
    private readonly access: AccessControlService,
    private readonly overrides: FreeAccessOverrideService,
    private readonly settings: SystemSettingService,
    private readonly audit: PlatformAdminAuditService,
  ) {}

  /** The stamp, or null while the platform has never been activated. */
  async getStamp(manager?: EntityManager): Promise<PaidActivationStamp | null> {
    const runner = manager ?? this.dataSource;
    const rows: { value: PaidActivationStamp }[] = await runner.query(
      `SELECT "value" FROM "system_settings" WHERE "key" = $1`,
      [PAID_ACTIVATED_SETTING_KEY],
    );
    return rows[0]?.value ?? null;
  }

  /** Read-only: what the activation would do, and whether it is safe to run. */
  async readiness(): Promise<PaidActivationReadiness> {
    return this.dataSource.transaction('REPEATABLE READ', (manager) =>
      this.buildReadiness(manager),
    );
  }

  /**
   * Run the activation. `expectedClinics` is the `needingWindow` count the
   * operator saw in the readiness report: if the figure moved since, nothing is
   * done and the operator re-reads it (no activation on a stale picture).
   */
  async activate(
    input: { reason: string; expectedClinics: number },
    actorId: string | undefined,
  ): Promise<PaidActivationResult> {
    const result = await this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        ACTIVATION_LOCK,
      ]);

      if (await this.getStamp(manager)) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: 'The platform was already activated and runs in paid mode.',
        });
      }
      const previousMode = await this.readMode(manager);
      if (previousMode === BillingMode.PAID) {
        throw new AppError(ErrorCode.CONFLICT, {
          message:
            'The platform is already in paid mode; there is nothing to activate.',
        });
      }

      const report = await this.buildReadiness(manager);
      if (report.activePlans === 0) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'No active subscription plan exists: locked clinics would have nothing to buy. Activate a plan first.',
        });
      }
      // GAP-10: with no plan→feature rows every plan includes every feature
      // (`AccessControlService.planIncludes`), so the paid tiers would be
      // indistinguishable and a clinic could buy the cheapest and get it all.
      // Entering paid mode without a matrix is therefore refused, not warned about.
      const [{ n: matrixRows }] = (await manager.query(
        `SELECT count(*)::int AS n FROM "feature_plans"`,
      )) as Array<{ n: number }>;
      if (matrixRows === 0) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message:
            'No plan/feature matrix is configured: every plan would include every feature. Assign features to plans before activating paid mode.',
        });
      }
      if (report.clinics.needingWindow !== input.expectedClinics) {
        throw new AppError(ErrorCode.CONFLICT, {
          message: `The number of clinics that need a trial window changed from ${input.expectedClinics} to ${report.clinics.needingWindow}. Re-read the readiness report and confirm again.`,
        });
      }

      const classified = await this.classify(manager, true);
      const trialDays = report.trialDays;

      const windowRows: { id: string; trial_ends_at: Date }[] =
        classified.needingWindow.length === 0
          ? []
          : this.rows(
              await manager.query(
                `UPDATE "tenants"
                    SET "trial_started_at" = now(),
                        "trial_ends_at" = GREATEST(
                          CASE WHEN "trial_ends_at" > now() THEN "trial_ends_at" END,
                          now() + make_interval(hours => $2::int * 24))
                  WHERE "id" = ANY($1::uuid[])
                RETURNING "id", "trial_ends_at"`,
                [classified.needingWindow, trialDays],
              ),
            );

      // The ledger identity is (clinic, stage, sequence) with no window in it, so
      // a row left over from an earlier window would silently swallow the new
      // window's welcome and reminders. Clear them; the sent mails stay in the
      // email log and the in-app inbox.
      const cleared =
        classified.needingWindow.length === 0
          ? []
          : this.rows<{ id: string }>(
              await manager.query(
                `DELETE FROM "trial_engagement_messages"
                  WHERE "tenant_id" = ANY($1::uuid[]) AND "subscription_id" IS NULL
                RETURNING "id"`,
                [classified.needingWindow],
              ),
            );

      await this.writeSetting(manager, SettingKey.TRIAL_MESSAGES_ENABLED, true);
      await this.writeSetting(manager, BILLING_MODE_SETTING_KEY, {
        mode: BillingMode.PAID,
      });

      const activatedAt: Date = (await manager.query(`SELECT now() AS "at"`))[0]
        .at;
      const stamp: PaidActivationStamp = {
        at: new Date(activatedAt).toISOString(),
        by: actorId ?? null,
        reason: input.reason,
        trialDays,
        clinicsGivenWindow: windowRows.length,
        previousMode,
      };
      const stampRowId = await this.writeSetting(
        manager,
        PAID_ACTIVATED_SETTING_KEY,
        stamp,
      );

      // The safety net: under the new mode, would ANY approved clinic still be
      // refused? If so the activation is wrong — undo all of it.
      const after = await this.classify(manager, false);
      if (after.uncovered.length > 0) {
        throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
          message: `Activation aborted and rolled back: ${after.uncovered.length} approved clinic(s) would still be locked.`,
        });
      }

      await this.audit.record(
        {
          action: PLATFORM_ADMIN_AUDIT_ACTION.PAID_ACTIVATE,
          userId: actorId,
          entityType: 'billing_mode',
          entityId: stampRowId,
          before: { mode: previousMode, activePlans: report.activePlans },
          after: {
            mode: BillingMode.PAID,
            reason: input.reason,
            trialDays,
            clinicsGivenWindow: windowRows.length,
            previousWindowMessagesCleared: cleared.length,
            clinics: report.clinics,
          },
        },
        manager,
      );

      const endsAt = windowRows.reduce<Date | null>(
        (max, r) =>
          !max || new Date(r.trial_ends_at) > max
            ? new Date(r.trial_ends_at)
            : max,
        null,
      );
      return {
        activatedAt: stamp.at,
        mode: BillingMode.PAID,
        trialDays,
        clinicsGivenWindow: windowRows.length,
        windowEndsAt: (endsAt ?? new Date(activatedAt)).toISOString(),
        trialMessagesEnabled: true as const,
        previousWindowMessagesCleared: cleared.length,
        uncoveredAfter: after.uncovered.length,
      };
    });

    // Only after the commit: a rolled-back activation must change nothing here.
    this.settings.forget(SettingKey.TRIAL_MESSAGES_ENABLED);
    this.mode.adoptCommitted(BillingMode.PAID);
    this.logger.warn(
      `PAID mode ACTIVATED by ${actorId ?? 'unknown'}: ${result.clinicsGivenWindow} clinic(s) given a ${result.trialDays}-day window`,
    );
    return result;
  }

  // ───────────────────────────────── helpers ───────────────────────────────── //

  private async buildReadiness(
    manager: EntityManager,
  ): Promise<PaidActivationReadiness> {
    const [mode, activation, trialDays, plans, messages, notApproved, c] =
      await Promise.all([
        this.readMode(manager),
        this.getStamp(manager),
        this.readSetting<number>(manager, SettingKey.TRIAL_DURATION_DAYS),
        manager.query(
          `SELECT count(*)::int AS n FROM "subscription_plans" WHERE "is_active" = true`,
        ),
        this.readSetting<boolean>(manager, SettingKey.TRIAL_MESSAGES_ENABLED),
        manager.query(
          `SELECT count(*)::int AS n FROM "tenants"
            WHERE "deleted_at" IS NULL
              AND NOT ("approval_status"::text = 'APPROVED' AND "is_active" = true)`,
        ),
        this.classify(manager, false),
      ]);
    return {
      mode,
      activation,
      trialDays: normalizeTrialDays(trialDays),
      activePlans: plans[0].n,
      trialMessagesEnabled: messages === true,
      clinics: {
        approved: c.approved.length,
        withPaidAccess: c.withPaidAccess.length,
        withFreeAccessGrant: c.withFreeAccessGrant.length,
        needingWindow: c.needingWindow.length,
        needingWindowStillRunning: c.needingWindowStillRunning.length,
        notApproved: notApproved[0].n,
      },
      uncovered: c.uncovered.length,
    };
  }

  /**
   * Sorts every approved, active clinic by how it would fare under paid
   * enforcement. `lock` takes a row lock on them so none changes mid-activation.
   */
  private async classify(
    manager: EntityManager,
    lock: boolean,
  ): Promise<Classified> {
    const tenants: { id: string; running: boolean }[] = await manager.query(
      `SELECT "id",
              ("trial_started_at" IS NOT NULL
               AND "trial_ends_at" > clock_timestamp()) AS "running"
         FROM "tenants"
        WHERE "deleted_at" IS NULL
          AND "approval_status"::text = $1
          AND "is_active" = true
        ORDER BY "id"
        ${lock ? 'FOR UPDATE' : ''}`,
      [TenantApprovalStatus.APPROVED],
    );

    const out: Classified = {
      approved: [],
      withPaidAccess: [],
      withFreeAccessGrant: [],
      needingWindow: [],
      needingWindowStillRunning: [],
      uncovered: [],
    };
    for (const t of tenants) {
      out.approved.push(t.id);
      if (await this.access.holdsUsableSubscription(t.id, manager)) {
        out.withPaidAccess.push(t.id);
      } else if (await this.overrides.getActive(t.id, manager)) {
        out.withFreeAccessGrant.push(t.id);
      } else {
        out.needingWindow.push(t.id);
        if (t.running) out.needingWindowStillRunning.push(t.id);
        else out.uncovered.push(t.id);
      }
    }
    return out;
  }

  /**
   * Straight from the row, not the 15 s cache: this decides whether to switch.
   * Under the PAID lock the row is irrelevant: the platform IS paid.
   */
  private async readMode(manager: EntityManager): Promise<BillingMode> {
    if (isBillingModeLocked()) return LOCKED_BILLING_MODE;
    const rows: { value: { mode?: string } }[] = await manager.query(
      `SELECT "value" FROM "system_settings" WHERE "key" = $1`,
      [BILLING_MODE_SETTING_KEY],
    );
    return rows[0]?.value?.mode === BillingMode.PAID
      ? BillingMode.PAID
      : BillingMode.FREE;
  }

  private async readSetting<T>(
    manager: EntityManager,
    key: SettingKey,
  ): Promise<T | undefined> {
    const rows: { value: T }[] = await manager.query(
      `SELECT "value" FROM "system_settings" WHERE "key" = $1`,
      [key],
    );
    if (rows[0]) return rows[0].value;
    return (await this.settings.getTyped<T>(key)) as T;
  }

  private async writeSetting(
    manager: EntityManager,
    key: string,
    value: unknown,
  ): Promise<string> {
    await manager
      .getRepository(SystemSetting)
      .upsert({ key, value: value as SystemSetting['value'] }, ['key']);
    const rows: { id: string }[] = await manager.query(
      `SELECT "id" FROM "system_settings" WHERE "key" = $1`,
      [key],
    );
    return rows[0].id;
  }

  /** `manager.query` of an UPDATE/DELETE … RETURNING is `[rows, affected]` on postgres. */
  private rows<T = any>(result: unknown): T[] {
    const r = result as unknown[];
    return (Array.isArray(r[0]) ? r[0] : r) as T[];
  }
}
