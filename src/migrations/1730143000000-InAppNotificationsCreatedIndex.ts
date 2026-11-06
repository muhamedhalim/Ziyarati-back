import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Index for the in-app notification retention purge (perf/cost audit P1-5).
 *
 * `InternalNotificationReadService.purge` runs every sweep and selects the oldest rows across ALL
 * tenants (`ORDER BY created_at ASC LIMIT n`). The only `created_at` indexes lead with the
 * recipient or the tenant, so each run was a sequential scan: pg_stat_user_tables showed 70,868
 * seq scans on a 12-row table. Harmless today, linear in the table later.
 *
 * The other sweep tables were checked against the live database and need nothing: scheduled
 * notifications and AI batch jobs already have a status/time (partial) index and use it (106,858
 * index scans vs 12 sequential), and notification_logs has an index on created_at.
 *
 * Plain CREATE INDEX (not CONCURRENTLY, which cannot run inside the migration transaction): the
 * table holds a few rows today. IF NOT EXISTS keeps it idempotent next to the entity's @Index.
 */
export class InAppNotificationsCreatedIndex1730143000000
  implements MigrationInterface
{
  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IX_in_app_notifications_created"
         ON "in_app_notifications" ("created_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "IX_in_app_notifications_created"`);
  }
}
