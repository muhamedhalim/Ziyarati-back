import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * GAP-25 (gap audit 2026-11-16) — `outbox_jobs` was never purged, so every job the platform has ever
 * published stayed in the table. The nightly retention job now deletes PUBLISHED rows older than
 * OUTBOX_PUBLISHED_RETENTION_DAYS, oldest first, in batches. This partial index lets each batch find
 * those rows without scanning the whole table, and costs nothing for the hot PENDING path because it
 * only contains PUBLISHED rows.
 *
 * Purely additive, built CONCURRENTLY (no write lock) so it runs outside a transaction; a failed
 * concurrent build leaves an INVALID index, which is verified and dropped so a re-run can rebuild it.
 */
const NAME = 'ix_outbox_published_at';

export class OutboxPublishedPurgeIndex1730182000000 implements MigrationInterface {
  name = 'OutboxPublishedPurgeIndex1730182000000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${NAME}" ON "outbox_jobs" ("published_at") WHERE "status" = 'PUBLISHED'`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)`,
      [`public."${NAME}"`],
    );
    if (!row?.indisvalid) {
      await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "${NAME}"`);
      throw new Error(
        `GAP-25: "${NAME}" was not built validly (a CONCURRENTLY build failed partway). It was dropped; re-run the migration.`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    // TypeORM's `undoLastMigration` opens a transaction even for a `transaction = false` migration, and
    // CONCURRENTLY cannot run in one. Inside it, a plain DROP (a brief lock, only on rollback) is used
    // instead - the same rule as NotificationAppointmentLookupIndexes1730159100000.
    await q.query(
      q.isTransactionActive
        ? `DROP INDEX IF EXISTS "${NAME}"`
        : `DROP INDEX CONCURRENTLY IF EXISTS "${NAME}"`,
    );
  }
}
