import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09, roadmap step P2 (findings R-01 and D-03).
 * See specs/database-indexing-audit/03-redundant-and-unused-indexes.md §R-01.
 *
 * `customers` carried two identical btree indexes on ("tenantId", created_at):
 *
 *  - `idx_customers_tenant_created` (lower case): migration
 *    `AnalyticsHardening1730000400000`, re-issued on every boot by
 *    `AnalyticsSchemaBootstrap`;
 *  - `IDX_customers_tenant_created`: migration `CustomerSegments1730071000000`.
 *
 * Postgres identifiers are case-sensitive, so neither `IF NOT EXISTS` saw the
 * other. Every customers insert, and every non-HOT update, maintained both.
 * The upper-case index survives: it is now declared on the `Customer` entity,
 * and the e2e reference run shows all scans landing on it.
 *
 * D-03: the bootstrap statement for the lower-case name is removed in the same
 * change. Otherwise the next boot would silently re-create the index.
 * `bootstrap-index-ownership.spec.ts` now fails the build if any bootstrap
 * re-creates an index that a migration retires.
 *
 * The migration doesn't assume the survivor exists (production was last
 * inspected in 2026-09). It builds the survivor CONCURRENTLY if absent and
 * checks it is valid before dropping the duplicate, so this table is never
 * left without a ("tenantId", created_at) index.
 */
const SURVIVOR = 'IDX_customers_tenant_created';
const DUPLICATE = 'idx_customers_tenant_created';

export class RetireDuplicateCustomersIndex1730191700000 implements MigrationInterface {
  name = 'RetireDuplicateCustomersIndex1730191700000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_customers_tenant_created" ON "customers" ("tenantId", "created_at")`,
    );
    await this.assertValid(q, SURVIVOR);
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "idx_customers_tenant_created"`);
  }

  private async assertValid(q: QueryRunner, indexName: string): Promise<void> {
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${indexName}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `RetireDuplicateCustomersIndex: "${indexName}" is NOT valid, so the duplicate ` +
          `"${DUPLICATE}" was kept. Drop the invalid index and re-run this migration.`,
      );
    }
  }

  /**
   * Re-creates the duplicate with a plain `CREATE INDEX`. TypeORM's revert
   * path wraps `down()` in a transaction even when `transaction = false`, so
   * `CONCURRENTLY` cannot run here (see `AuthTokenIndexes1730057100000.down`).
   * The build blocks writes to `customers` while it runs, which is acceptable
   * only on an exceptional rollback. The index is an exact duplicate, so
   * nothing reads from it and rolling back gains nothing except fidelity.
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX IF NOT EXISTS "${DUPLICATE}" ON "customers" ("tenantId", "created_at")`,
    );
  }
}
