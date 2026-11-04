import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The clinic-level free-trial window: `tenants.trial_started_at` /
 * `tenants.trial_ends_at`.
 *
 * WHY. Every clinic gets ONE automatic free trial counted from its FIRST
 * platform approval, in FREE and PAID mode alike
 * (`TenantTrialService.startOnFirstApproval`), and `AccessControlService`
 * grants free access until `trial_ends_at`. Before this, a trial was only a
 * `subscriptions` row the clinic had to start itself (refused in FREE mode),
 * so switching the platform to PAID locked out every clinic that had signed
 * up in FREE mode, however recently.
 *
 * ADDITIVE. Two nullable columns; nothing is dropped or altered.
 *
 * BACKFILL — only the window an existing clinic would have had, and only
 * while it is still running. The start is the clinic's first recorded
 * approval: the earliest `tenant_approval_events` row with action APPROVED
 * (written by every approval, `TenantService.transition`). A clinic gets
 * `first approval + billing.trial_duration_days` (the setting's current
 * value, clamped to the registry bounds 1–365, default 14) when ALL hold:
 *  - it has no window yet;
 *  - it HAS a recorded approval — no event, no reliable start, nothing
 *    invented. A clinic still awaiting approval gets its window when it is
 *    approved, by the application, like any new clinic;
 *  - it has NO subscription history at all (soft-deleted rows included — any
 *    row means a trial or a plan was already had, and paid access must stay
 *    exactly as it is);
 *  - that window has not already ended. Nothing is fresh: the window is the
 *    one its first approval would have stamped, so it can only be the
 *    remainder.
 * Every other clinic stays NULL — a legacy clinic, nothing invented for it:
 * no expired window that would silently take away its "Start free trial"
 * eligibility, no fresh window it was never owed. Its existing subscription
 * rules apply unchanged. The billing mode at approval is deliberately NOT
 * consulted: it is not recorded reliably, and the rule no longer depends on it.
 *
 * TIMEZONE. `tenant_approval_events.created_at` is `timestamp WITHOUT time
 * zone` written by `now()`, i.e. rendered in the session TimeZone.
 * `::timestamptz` re-reads it in the session TimeZone of this migration, which
 * is the same server/database default the application writes with. The new
 * columns are `timestamptz`, so every later comparison is instant-to-instant.
 * The length is added as `days × 24` HOURS — `timestamptz + 'N days'` follows
 * the session TimeZone's DST rules and would stretch or shrink a window
 * crossing a DST change by an hour (same exact length `TenantTrialService`
 * stamps).
 *
 * Idempotent: `IF NOT EXISTS`, and the backfill only fills NULL windows, so a
 * re-run never moves an existing window. `down()` drops only these columns.
 */
export class TenantTrialWindow1730146000000 implements MigrationInterface {
  name = 'TenantTrialWindow1730146000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "trial_started_at" TIMESTAMP WITH TIME ZONE NULL`,
    );
    await q.query(
      `ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "trial_ends_at" TIMESTAMP WITH TIME ZONE NULL`,
    );

    await q.query(`
      WITH duration AS (
        SELECT LEAST(365, GREATEST(1, COALESCE((
          SELECT CASE
                   WHEN jsonb_typeof(s.value) = 'number'
                     THEN round((s.value #>> '{}')::numeric)::int
                 END
            FROM "system_settings" s
           WHERE s.key = 'billing.trial_duration_days'
           LIMIT 1
        ), 14))) AS days
      ),
      first_approval AS (
        SELECT e."tenantId" AS tenant_id,
               min(e."created_at")::timestamptz AS approved_at
          FROM "tenant_approval_events" e
         WHERE e."action" = 'APPROVED'
           AND e."tenantId" IS NOT NULL
         GROUP BY e."tenantId"
      )
      UPDATE "tenants" t
         SET "trial_started_at" = fa.approved_at,
             "trial_ends_at"    = fa.approved_at
                                  + make_interval(hours => (SELECT days FROM duration) * 24)
        FROM first_approval fa
       WHERE fa.tenant_id = t."id"
         AND t."trial_started_at" IS NULL
         AND fa.approved_at
               + make_interval(hours => (SELECT days FROM duration) * 24) > now()
         AND NOT EXISTS (
               SELECT 1 FROM "subscriptions" sub WHERE sub."tenantId" = t."id"
             )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "tenants" DROP COLUMN IF EXISTS "trial_ends_at"`,
    );
    await q.query(
      `ALTER TABLE "tenants" DROP COLUMN IF EXISTS "trial_started_at"`,
    );
  }
}
