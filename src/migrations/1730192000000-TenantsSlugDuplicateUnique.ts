import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09, roadmap step P3 (finding R-02).
 * See specs/database-indexing-audit/03-redundant-and-unused-indexes.md §2.
 *
 * `tenants.slug` uniqueness was enforced twice, both declared by the `Tenant`
 * entity:
 *  - UNIQUE constraint `UQ_2310ecc5cb8be427097154b18fc` (`@Column({ unique: true })`) — kept;
 *  - unique index `IDX_2310ecc5cb8be427097154b18f` (`@Index(['slug'], { unique: true })`) — dropped here,
 *    with its decorator removed.
 *
 * The drop is guarded by definition, not by name: it happens only if another
 * valid, non-partial unique on exactly (slug) that backs a constraint exists.
 * Production's schema has not been verified since 2026-09. If the constraint
 * is missing there, this migration keeps the index rather than leaving slugs
 * unguarded.
 */
const DUPLICATE = 'IDX_2310ecc5cb8be427097154b18f';

export class TenantsSlugDuplicateUnique1730192000000 implements MigrationInterface {
  name = 'TenantsSlugDuplicateUnique1730192000000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    const [guard] = await q.query(
      `SELECT ci.relname AS name
         FROM pg_index i
         JOIN pg_class ci ON ci.oid = i.indexrelid
         JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.conrelid = i.indrelid AND con.contype = 'u'
        WHERE i.indrelid = '"tenants"'::regclass
          AND i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL
          AND i.indnkeyatts = 1
          AND i.indkey[0] = (SELECT attnum FROM pg_attribute WHERE attrelid = '"tenants"'::regclass AND attname = 'slug')
          AND ci.relname <> $1
        LIMIT 1`,
      [DUPLICATE],
    );
    if (!guard) {
      console.warn(
        `TenantsSlugDuplicateUnique: no UNIQUE constraint on tenants(slug) besides "${DUPLICATE}"; ` +
          'keeping it so slug uniqueness stays enforced.',
      );
      return;
    }
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "IDX_2310ecc5cb8be427097154b18f"`);
  }

  /** Plain CREATE: TypeORM's revert path runs `down()` in a transaction; `tenants` is tiny. */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${DUPLICATE}" ON "tenants" ("slug")`);
  }
}
