import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit, completion task — tenant/parent-prefix singles subsumed by composites (R-09 a–j, R-14).
 * Evidence: specs/database-indexing-audit/19-completion-implementation-report.md and
 * 22-performance-validation-report.md (EXPLAIN (ANALYZE, BUFFERS) on the synthetic
 * multi-tenant dataset, before and without each index).
 *
 * Each retired index is the leftmost prefix of a unique or composite index on the
 * same table, which serves the same lookups (verified by EXPLAIN on the synthetic data
 * for a–e; by forced plans on the migration-built schema for f–j, whose tables the
 * synthetic set does not populate). resource_purchases (status) has no reader at all
 * (status is written, never filtered on).
 *
 * Every drop is GUARDED against an unverified production schema:
 *  - an index that backs a constraint (PK / UNIQUE / EXCLUDE) is never dropped;
 *  - when a covering index is named, it must exist and be valid first;
 *  otherwise the index is kept and a warning explains why (re-run after fixing).
 * `CONCURRENTLY` (`transaction = false`): no write blocking on populated tables.
 * `down()` re-creates each index with its exact pre-migration definition (plain
 * CREATE: TypeORM's revert path runs `down()` inside a transaction).
 */
export const RETIRED_PREFIX_INDEXES: ReadonlyArray<{
  name: string;
  coveredBy: string | null;
  drop: string;
  restore: string;
}> = [
  {
    name: 'IDX_verif_audit_tenant',
    coveredBy: 'IDX_verif_audit_tenant_created',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_verif_audit_tenant"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_verif_audit_tenant" ON "verification_audit_logs" ("tenant_id")`,
  },
  {
    name: 'IDX_tenant_specialties_tenant',
    coveredBy: 'UQ_tenant_specialties_tenant_specialty',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_tenant_specialties_tenant"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_tenant_specialties_tenant" ON "tenant_specialties" ("tenantId")`,
  },
  {
    name: 'IDX_email_suppressions_tenant',
    coveredBy: 'UQ_email_suppressions_tenant_email',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_email_suppressions_tenant"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_email_suppressions_tenant" ON "email_suppressions" ("tenant_id")`,
  },
  {
    name: 'IDX_resource_purchases_tenant',
    coveredBy: 'UQ_resource_purchases_tenant_idempotency',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_resource_purchases_tenant"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_resource_purchases_tenant" ON "resource_purchases" ("tenantId")`,
  },
  {
    name: 'IDX_resource_purchases_status',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_resource_purchases_status"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_resource_purchases_status" ON "resource_purchases" ("status")`,
  },
  {
    name: 'idx_ai_batch_jobs_tenant',
    coveredBy: 'uq_ai_batch_job_idempotency',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "idx_ai_batch_jobs_tenant"`,
    restore: `CREATE INDEX IF NOT EXISTS "idx_ai_batch_jobs_tenant" ON "ai_batch_jobs" ("tenant_id")`,
  },
  {
    name: 'IDX_b5c7cdc0af3c61459b5f83d8da',
    coveredBy: 'uq_ai_kb_source_content_hash',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_b5c7cdc0af3c61459b5f83d8da"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_b5c7cdc0af3c61459b5f83d8da" ON "ai_knowledge_bases" ("tenantId", "agentId")`,
  },
  {
    name: 'IDX_nphies_code_mappings_service',
    coveredBy: 'UQ_nphies_code_mappings_service_type_code',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_nphies_code_mappings_service"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_nphies_code_mappings_service" ON "nphies_code_mappings" ("tenantId", "service_id")`,
  },
  {
    name: 'IDX_nphies_reconciliation_allocations_reconciliation',
    coveredBy: 'UQ_nphies_reconciliation_allocations_line',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_nphies_reconciliation_allocations_reconciliation"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_nphies_reconciliation_allocations_reconciliation" ON "nphies_reconciliation_allocations" ("reconciliation_id")`,
  },
  {
    name: 'IDX_feature_deps_key',
    coveredBy: 'UQ_feature_deps_key_req',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_feature_deps_key"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_feature_deps_key" ON "feature_dependencies" ("feature_key")`,
  },
  {
    name: 'IDX_feature_plans_key',
    coveredBy: 'UQ_feature_plans_key_plan',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_feature_plans_key"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_feature_plans_key" ON "feature_plans" ("feature_key")`,
  },
];

export class RetireRedundantPrefixIndexes1730192500000 implements MigrationInterface {
  name = 'RetireRedundantPrefixIndexes1730192500000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of RETIRED_PREFIX_INDEXES) {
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
          `RetireRedundantPrefixIndexes1730192500000: "${idx.name}" backs a constraint here; kept.`,
        );
        continue;
      }
      if (idx.coveredBy && !state.cover_valid) {
        console.warn(
          `RetireRedundantPrefixIndexes1730192500000: covering index "${idx.coveredBy}" missing or invalid; "${idx.name}" kept.`,
        );
        continue;
      }
      await q.query(idx.drop);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...RETIRED_PREFIX_INDEXES].reverse()) {
      await q.query(idx.restore);
    }
  }
}
