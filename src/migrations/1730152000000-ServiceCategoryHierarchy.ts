import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Two-level service categories: `service_categories.parentId` + `sort_order`.
 *
 * WHY. The Categories tab on /app/services was a flat per-clinic list. The
 * clinic specialty directory (20 main categories, 230 subcategories) needs a
 * main -> sub relationship, which a flat table cannot store.
 *
 * ADDITIVE and NON-DESTRUCTIVE. Every existing row keeps its values and gets
 * `parentId = NULL` (a main category) and `sort_order = 0`, so nothing about an
 * existing category, its services or its public slug changes. Nothing is
 * dropped, renamed or backfilled here; the directory rows themselves are
 * imported by `scripts/import-service-category-directory.ts` (and, for new
 * clinics, at sign-up), never by DDL.
 *
 * INTEGRITY.
 *  - `parentId` is a self-FK with ON DELETE RESTRICT: a hard delete of a parent
 *    that still has rows is refused by the database (the app only soft-deletes).
 *  - CHECK `parentId <> id` stops a row being its own parent. "Parent is a main
 *    category, same clinic" needs a lookup, so the service layer owns that rule.
 *  - Index on ("tenantId", "parentId") serves the tree listing.
 *
 * Idempotent: IF NOT EXISTS / guarded constraints. `down()` removes only what
 * this migration added (subcategory rows would be left as top-level rows, so
 * `down()` refuses while any exist).
 */
export class ServiceCategoryHierarchy1730152000000 implements MigrationInterface {
  name = 'ServiceCategoryHierarchy1730152000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "service_categories" ADD COLUMN IF NOT EXISTS "parentId" uuid NULL`,
    );
    await q.query(
      `ALTER TABLE "service_categories" ADD COLUMN IF NOT EXISTS "sort_order" integer NOT NULL DEFAULT 0`,
    );

    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = 'FK_service_categories_parent'
             AND conrelid = 'service_categories'::regclass
        ) THEN
          ALTER TABLE "service_categories"
            ADD CONSTRAINT "FK_service_categories_parent"
            FOREIGN KEY ("parentId") REFERENCES "service_categories"("id")
            ON DELETE RESTRICT ON UPDATE NO ACTION;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = 'CHK_service_categories_not_own_parent'
             AND conrelid = 'service_categories'::regclass
        ) THEN
          ALTER TABLE "service_categories"
            ADD CONSTRAINT "CHK_service_categories_not_own_parent"
            CHECK ("parentId" IS NULL OR "parentId" <> "id");
        END IF;
      END
      $$
    `);

    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_service_categories_tenant_parent" ON "service_categories" ("tenantId", "parentId")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [{ n }] = (await q.query(
      `SELECT COUNT(*)::int AS n FROM "service_categories" WHERE "parentId" IS NOT NULL`,
    )) as { n: number }[];
    if (n > 0) {
      throw new Error(
        `Refusing to drop service_categories.parentId: ${n} subcategory row(s) would lose their parent. Delete or flatten them first.`,
      );
    }
    await q.query(
      `DROP INDEX IF EXISTS "IDX_service_categories_tenant_parent"`,
    );
    await q.query(
      `ALTER TABLE "service_categories" DROP CONSTRAINT IF EXISTS "CHK_service_categories_not_own_parent"`,
    );
    await q.query(
      `ALTER TABLE "service_categories" DROP CONSTRAINT IF EXISTS "FK_service_categories_parent"`,
    );
    await q.query(
      `ALTER TABLE "service_categories" DROP COLUMN IF EXISTS "sort_order"`,
    );
    await q.query(
      `ALTER TABLE "service_categories" DROP COLUMN IF EXISTS "parentId"`,
    );
  }
}
