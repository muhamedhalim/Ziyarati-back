import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit, completion task — indexes with no reader (R-10, R-11, R-12, R-13).
 * Evidence: specs/database-indexing-audit/19-completion-implementation-report.md and
 * 22-performance-validation-report.md (EXPLAIN (ANALYZE, BUFFERS) on the synthetic
 * multi-tenant dataset, before and without each index).
 *
 * - R-10 ai_execution_metrics (model), (channel), (processing_mode): no query filters on
 *   them; the only readers are whole-table GROUP BYs (sequential either way) and tenant
 *   analytics (tenant-leading indexes). −41 % index-maintenance buffers per insert batch on a
 *   per-AI-turn append-only table (with IDX_aiexec_conv, which is KEPT — see report).
 * - R-11 audit_logs action trigram (GIN): no plan uses it — the activity search filters
 *   `action = ANY(...)` first and the platform search ORs action with an unindexed column.
 * - R-12 permissions: four single-column indexes on a ~150-row static catalog (always seq-scanned).
 * - R-13 support_tickets (category), (priority), (status): the admin list sorts by the
 *   indexed created_at and the planner never chose these on the low-volume table.
 *
 * Every drop is GUARDED against an unverified production schema:
 *  - an index that backs a constraint (PK / UNIQUE / EXCLUDE) is never dropped;
 *  - when a covering index is named, it must exist and be valid first;
 *  otherwise the index is kept and a warning explains why (re-run after fixing).
 * `CONCURRENTLY` (`transaction = false`): no write blocking on populated tables.
 * `down()` re-creates each index with its exact pre-migration definition (plain
 * CREATE: TypeORM's revert path runs `down()` inside a transaction).
 */
export const RETIRED_UNUSED_INDEXES: ReadonlyArray<{
  name: string;
  coveredBy: string | null;
  drop: string;
  restore: string;
}> = [
  {
    name: 'IDX_aiexec_model',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_aiexec_model"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_aiexec_model" ON "ai_execution_metrics" ("model")`,
  },
  {
    name: 'IDX_aiexec_channel',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_aiexec_channel"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_aiexec_channel" ON "ai_execution_metrics" ("channel")`,
  },
  {
    name: 'IDX_ai_execution_metrics_processing_mode',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_ai_execution_metrics_processing_mode"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_ai_execution_metrics_processing_mode" ON "ai_execution_metrics" ("processing_mode")`,
  },
  {
    name: 'IDX_audit_logs_action_trgm',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_audit_logs_action_trgm"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_audit_logs_action_trgm" ON "audit_logs" USING gin ("action" gin_trgm_ops)`,
  },
  {
    name: 'IDX_permissions_is_deprecated',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_permissions_is_deprecated"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_permissions_is_deprecated" ON "permissions" ("is_deprecated")`,
  },
  {
    name: 'IDX_permissions_module',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_permissions_module"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_permissions_module" ON "permissions" ("module")`,
  },
  {
    name: 'IDX_permissions_risk_level',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_permissions_risk_level"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_permissions_risk_level" ON "permissions" ("risk_level")`,
  },
  {
    name: 'IDX_permissions_scope',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_permissions_scope"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_permissions_scope" ON "permissions" ("scope")`,
  },
  {
    name: 'IDX_support_tickets_category',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_support_tickets_category"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_support_tickets_category" ON "support_tickets" ("category")`,
  },
  {
    name: 'IDX_support_tickets_priority',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_support_tickets_priority"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_support_tickets_priority" ON "support_tickets" ("priority")`,
  },
  {
    name: 'IDX_support_tickets_status',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_support_tickets_status"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_support_tickets_status" ON "support_tickets" ("status")`,
  },
];

export class RetireUnusedIndexes1730192600000 implements MigrationInterface {
  name = 'RetireUnusedIndexes1730192600000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of RETIRED_UNUSED_INDEXES) {
      const [state] = await q.query(
        `SELECT
           (SELECT count(*) FROM pg_class WHERE relname = $1 AND relkind = 'i')::int AS present,
           (SELECT count(*) FROM pg_constraint WHERE conindid = (SELECT oid FROM pg_class WHERE relname = $1 AND relkind = 'i'))::int AS backs_constraint,
           (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = $2 AND i.indisvalid)::int AS cover_valid`,
        [idx.name, idx.coveredBy ?? ''],
      );
      if (!state?.present) continue;
      if (state.backs_constraint > 0) {
        console.warn(
          `RetireUnusedIndexes1730192600000: "${idx.name}" backs a constraint here; kept.`,
        );
        continue;
      }
      if (idx.coveredBy && !state.cover_valid) {
        console.warn(
          `RetireUnusedIndexes1730192600000: covering index "${idx.coveredBy}" missing or invalid; "${idx.name}" kept.`,
        );
        continue;
      }
      await q.query(idx.drop);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...RETIRED_UNUSED_INDEXES].reverse()) {
      await q.query(idx.restore);
    }
  }
}
