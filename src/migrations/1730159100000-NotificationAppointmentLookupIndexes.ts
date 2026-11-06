import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Messaging audit 2026-11-06 — indexes for the lookups the notification
 * pipeline runs on every appointment change and every delivery webhook.
 * Purely additive: no column, constraint or row is touched.
 *
 * 1. `IX_scheduled_notifications_appointment` on `("appointmentId")`
 *    `scheduled_notifications` had NO index leading with `appointmentId`, yet:
 *     - every cancel / complete / no-show / reschedule cancels the pending
 *       "before the appointment" rows of that appointment
 *       (`NotificationSchedulerService.cancelRuleRows`) and re-reads its
 *       Settings reminders (`ReminderSchedulerService.findActiveReminders`);
 *     - the appointment page lists its reminders (`listAppointmentReminders`);
 *     - the follow-up sweep's NOT EXISTS probes `n."appointmentId" = a.id`;
 *     - `GET /scheduled-notifications?appointmentId=`;
 *     - the FK is `ON DELETE CASCADE`: deleting an appointment (erasure)
 *       scanned the whole table for its rows.
 *    The first three matched `source_ref LIKE 'appointment-reminder:{id}:%'` /
 *    `'rule:%:before:{id}:%'`, which no btree can serve (a leading wildcard,
 *    and the database collation is not "C"), so each was a scan of every row of
 *    the clinic (verified with EXPLAIN ANALYZE, see the audit report §7). The
 *    queries now also filter `"appointmentId"`, which every such row carries.
 *    Single column on purpose: the cascade delete and the sweep probe carry no
 *    tenant, and an appointment id is already unique to one clinic. Partial
 *    (`IS NOT NULL`): rows with no appointment (payments, staff messages) are
 *    never looked up this way.
 *
 * 2. `IX_notification_logs_provider_ref` on `(provider_ref)`
 *    Delivery webhooks now also record receipts on the attempt's log row
 *    (MSG-11) — one UPDATE per Meta status event, matched by `provider_ref`,
 *    which had no index (only `scheduled_notifications` had one). Not UNIQUE:
 *    rows written before MSG-11 carry the same provider_ref twice.
 *
 * 3. `IX_notification_logs_scheduled_notification` on
 *    `(scheduled_notification_id)` — a notification's attempt history
 *    (`GET /notification-logs?scheduledNotificationId=`).
 *
 * PRODUCTION LOCK RISK: built `CONCURRENTLY` (no ACCESS EXCLUSIVE lock on live
 * tables), which cannot run in a transaction — hence `transaction = false`,
 * the pattern of `NotificationHotPathIndexes1730070100000`. None is unique, so
 * no data precondition can fail the build; an interrupted build leaves an
 * INVALID index, which is detected below instead of silently never used.
 */
export class NotificationAppointmentLookupIndexes1730159100000 implements MigrationInterface {
  name = 'NotificationAppointmentLookupIndexes1730159100000';
  public transaction = false;

  private static readonly INDEXES: Array<[name: string, ddl: string]> = [
    [
      'IX_scheduled_notifications_appointment',
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IX_scheduled_notifications_appointment"
         ON "scheduled_notifications" ("appointmentId") WHERE "appointmentId" IS NOT NULL`,
    ],
    [
      'IX_notification_logs_provider_ref',
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IX_notification_logs_provider_ref"
         ON "notification_logs" ("provider_ref") WHERE "provider_ref" IS NOT NULL`,
    ],
    [
      'IX_notification_logs_scheduled_notification',
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IX_notification_logs_scheduled_notification"
         ON "notification_logs" ("scheduled_notification_id") WHERE "scheduled_notification_id" IS NOT NULL`,
    ],
  ];

  public async up(q: QueryRunner): Promise<void> {
    for (const [
      ,
      ddl,
    ] of NotificationAppointmentLookupIndexes1730159100000.INDEXES) {
      await q.query(ddl);
    }
    for (const [
      name,
    ] of NotificationAppointmentLookupIndexes1730159100000.INDEXES) {
      const [row] = await q.query(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = $1::regclass`,
        [`"${name}"`],
      );
      if (!row?.indisvalid) {
        throw new Error(
          `"${name}" was created but is NOT valid — a CONCURRENTLY build was interrupted. ` +
            'Drop the invalid index and re-run this migration.',
        );
      }
    }
  }

  /** Fully reversible — pure performance indexes over no constraint. */
  public async down(q: QueryRunner): Promise<void> {
    for (const [
      name,
    ] of NotificationAppointmentLookupIndexes1730159100000.INDEXES) {
      // TypeORM's `undoLastMigration` (1.1.x) opens a transaction even for a
      // `transaction = false` migration, and CONCURRENTLY cannot run in one.
      // Inside it, a plain DROP (a brief lock, only on rollback) is used instead.
      await q.query(
        q.isTransactionActive
          ? `DROP INDEX IF EXISTS "${name}"`
          : `DROP INDEX CONCURRENTLY IF EXISTS "${name}"`,
      );
    }
  }
}
