import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Query history (pg_stat_statements) for performance audits. The production
 * parameter group already preloads the library, but the extension itself was never
 * created, so `pg_stat_statements` did not exist (PERFORMANCE-AND-AWS-COST-AUDIT.md
 * DB-8). Creating it here means a clean, staging or restored instance gets it too.
 *
 * Observability must never block a deploy, so every failure path degrades to a
 * warning:
 *   - already installed        -> nothing to do
 *   - not available            -> skip (e.g. a laptop Postgres without contrib)
 *   - not in shared_preload_libraries -> skip: the view would exist but every
 *                                  SELECT on it would raise, which is worse than absent
 *   - role may not create it   -> the CREATE runs under a SAVEPOINT so a privilege
 *                                  error cannot poison the migration transaction
 *                                  (the same reason AiPgVector probes first)
 * Creating it needs rds_superuser on RDS; the one-off ops statement
 * (infra/runbooks/sql/enable-pg-stat-statements.sql) covers the case where the
 * migration role lacks it. `down` is a no-op: dropping the extension would discard
 * the statistics and nothing depends on it.
 */
export class PgStatStatements1730142000000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    const installed: unknown[] = await q.query(
      `SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`,
    );
    if (installed.length > 0) return;

    const available: unknown[] = await q.query(
      `SELECT 1 FROM pg_available_extensions WHERE name = 'pg_stat_statements'`,
    );
    if (available.length === 0) {
      console.warn(
        '[PgStatStatements] extension is not available on this Postgres server — skipping (no query history).',
      );
      return;
    }

    const preload: Array<{ libs: string | null }> = await q.query(
      `SELECT current_setting('shared_preload_libraries', true) AS libs`,
    );
    if (!String(preload[0]?.libs ?? '').includes('pg_stat_statements')) {
      console.warn(
        '[PgStatStatements] not listed in shared_preload_libraries — skipping (the view would be unusable until the server is restarted with it).',
      );
      return;
    }

    // A failed statement aborts the whole transaction, so isolate it.
    const inTx = q.isTransactionActive;
    if (inTx) await q.query('SAVEPOINT pg_stat_statements_create');
    try {
      await q.query(`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
      if (inTx) await q.query('RELEASE SAVEPOINT pg_stat_statements_create');
    } catch (err) {
      if (inTx) {
        await q.query('ROLLBACK TO SAVEPOINT pg_stat_statements_create');
      }
      console.warn(
        `[PgStatStatements] could not create the extension (${
          (err as Error).message
        }) — create it once with infra/runbooks/sql/enable-pg-stat-statements.sql as the database admin.`,
      );
    }
  }

  public async down(): Promise<void> {
    // Intentionally empty — see the class comment.
  }
}
