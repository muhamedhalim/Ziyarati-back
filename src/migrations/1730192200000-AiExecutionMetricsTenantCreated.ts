import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09, roadmap step P3 (findings M-09 / R-09k, OPTIMIZE).
 * See specs/database-indexing-audit/04-missing-indexes.md §M-09.
 *
 * `AiMetricsService.scope()` filters every tenant AI-analytics query by
 * `"tenantId" = $1 AND created_at >= $2 AND created_at < $3`. The only
 * tenant-leading indexes were `IDX_aiexec_tenant ("tenantId")`, which can't
 * bound the date range, and `idx_ai_metrics_attribution ("tenantId", feature,
 * channel, created_at)`, which can't bound it without feature/channel
 * (EXPLAIN E6/E6b).
 *
 * This REPLACES `IDX_aiexec_tenant` with `("tenantId", created_at)`, a strict
 * superset with the same leading column. Every lookup the old index served,
 * the tenantId FK check included, is still served, so the index count on this
 * append-only table stays the same.
 *
 * Order: build the new index CONCURRENTLY and check it is valid, then drop the
 * old one.
 */
const NEW_INDEX = 'IDX_ai_execution_metrics_tenant_created';
const OLD_INDEX = 'IDX_aiexec_tenant';

export class AiExecutionMetricsTenantCreated1730192200000 implements MigrationInterface {
  name = 'AiExecutionMetricsTenantCreated1730192200000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_ai_execution_metrics_tenant_created" ON "ai_execution_metrics" ("tenantId", "created_at")`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${NEW_INDEX}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `AiExecutionMetricsTenantCreated: "${NEW_INDEX}" is NOT valid, so "${OLD_INDEX}" was kept. ` +
          'Drop the invalid index and re-run this migration.',
      );
    }
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "IDX_aiexec_tenant"`);
  }

  /**
   * Plain CREATE (TypeORM's revert path runs `down()` in a transaction). It
   * blocks writes to `ai_execution_metrics` while it builds. Metric writes are
   * best-effort, after the AI turn, and never fail it, so this is acceptable
   * on an exceptional rollback.
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`CREATE INDEX IF NOT EXISTS "${OLD_INDEX}" ON "ai_execution_metrics" ("tenantId")`);
    await q.query(`DROP INDEX IF EXISTS "${NEW_INDEX}"`);
  }
}
