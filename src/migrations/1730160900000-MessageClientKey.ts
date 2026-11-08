import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IDM-08 - an optional client `Idempotency-Key` on a conversation message, so a
 * staff WhatsApp reply that is double-submitted (or retried after a lost
 * response) is stored and sent ONCE.
 *
 * `messages.client_key` is nullable (every existing row and every non-keyed
 * writer leaves it NULL). The unique index is partial and tenant-scoped, built
 * CONCURRENTLY (no write lock on the live table) - hence `transaction = false`,
 * the pattern of NotificationAppointmentLookupIndexes1730159100000. The column
 * is all-NULL when the index is built, so no data precondition can fail it; an
 * interrupted build leaves an INVALID index, which is detected and dropped.
 */
export class MessageClientKey1730160900000 implements MigrationInterface {
  name = 'MessageClientKey1730160900000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "client_key" varchar(128)`,
    );
    await q.query(
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_messages_tenant_client_key"
         ON "messages" ("tenantId", "client_key") WHERE "client_key" IS NOT NULL`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = $1::regclass`,
      [`"UQ_messages_tenant_client_key"`],
    );
    if (row && row.indisvalid === false) {
      await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "UQ_messages_tenant_client_key"`);
      throw new Error(
        'UQ_messages_tenant_client_key was left INVALID by an interrupted build; dropped - re-run the migration',
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    // TypeORM's `undoLastMigration` can open a transaction even for a
    // `transaction = false` migration, and CONCURRENTLY cannot run in one. Inside
    // it, a plain DROP (a brief lock, only on rollback) is used instead - the same
    // rule as NotificationAppointmentLookupIndexes1730159100000.
    await q.query(
      q.isTransactionActive
        ? `DROP INDEX IF EXISTS "UQ_messages_tenant_client_key"`
        : `DROP INDEX CONCURRENTLY IF EXISTS "UQ_messages_tenant_client_key"`,
    );
    await q.query(`ALTER TABLE "messages" DROP COLUMN IF EXISTS "client_key"`);
  }
}
