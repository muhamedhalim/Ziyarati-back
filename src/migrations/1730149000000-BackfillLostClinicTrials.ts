import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Gives back the automatic trial that an abandoned checkout used to forfeit
 * (billing audit BAO-04, decision D-4).
 *
 * WHY. A clinic that was still pending approval could open a paid checkout. The
 * row stayed PENDING_PAYMENT and the expiry job later CANCELLED it unpaid — but
 * `TenantTrialService.startOnFirstApproval` skipped any clinic with ANY
 * subscription row, so on the day it was approved the clinic had no trial and no
 * plan: DENIED, for having paid for nothing. The application now ignores such a
 * row (`noTrialForfeitingSubscriptionSql`) and refuses new pre-approval
 * purchases; this migration repairs the clinics already hit.
 *
 * WHO. The same rule `1730146000000-TenantTrialWindow` used to backfill, with
 * its one exception:
 *  - the clinic has no window yet (`trial_started_at IS NULL`) — an existing
 *    trial is never duplicated, moved or extended;
 *  - it HAS a recorded first approval (`tenant_approval_events`, APPROVED);
 *  - the window that approval would have stamped (first approval + the current
 *    `billing.trial_duration_days`, clamped 1–365, default 14, added as
 *    days × 24 HOURS so DST cannot stretch it) has not ended — so only the
 *    REMAINDER of a still-running window is restored, never a fresh trial;
 *  - every subscription it holds is one that never became a trial or paid
 *    access (PENDING_PAYMENT, or CANCELLED with no PAID / REFUNDED invoice) AND
 *    was created before that first approval — i.e. the abandoned pre-approval
 *    checkout itself. A clinic that cancelled something AFTER being approved, or
 *    that ever paid, is untouched.
 * A clinic with no subscription at all is not touched either: the earlier
 * backfill already covered it.
 *
 * TIMEZONE. `tenant_approval_events.created_at` is `timestamp WITHOUT time
 * zone`; `::timestamptz` reads it in the session TimeZone, the same default the
 * application wrote it with (see 1730146000000-TenantTrialWindow).
 *
 * Idempotent: it only fills NULL windows, so a re-run changes nothing.
 * `down()` is a no-op: the restored windows are indistinguishable from windows
 * stamped at approval, and removing them would take access away.
 */
export class BackfillLostClinicTrials1730149000000
  implements MigrationInterface
{
  name = 'BackfillLostClinicTrials1730149000000';

  public async up(q: QueryRunner): Promise<void> {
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
         AND t."deleted_at" IS NULL
         AND t."trial_started_at" IS NULL
         AND fa.approved_at
               + make_interval(hours => (SELECT days FROM duration) * 24) > now()
         AND EXISTS (
               SELECT 1 FROM "subscriptions" sub WHERE sub."tenantId" = t."id"
             )
         AND NOT EXISTS (
               SELECT 1 FROM "subscriptions" sub
                WHERE sub."tenantId" = t."id"
                  AND NOT (
                        sub."status" IN ('PENDING_PAYMENT', 'CANCELLED')
                    AND sub."created_at" <= fa.approved_at
                    AND NOT EXISTS (
                          SELECT 1 FROM "subscription_invoices" i
                           WHERE i."subscription_id" = sub."id"::text
                             AND i."status" IN ('PAID', 'REFUNDED')
                        )
                      )
             )
    `);
  }

  public async down(): Promise<void> {
    // Intentionally empty — see the class comment.
  }
}
