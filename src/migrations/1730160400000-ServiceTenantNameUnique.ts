import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A service name was unique per clinic only through an application-level
 * pre-check (`ServiceService.assertNameUnique`), so two concurrent creates /
 * imports could both pass the check and insert the same name. This adds the
 * database-level guarantee the same rule always implied: one LIVE service per
 * (clinic, name). Soft-deleted services are excluded, matching the app check
 * (TypeORM `findOne` hides soft-deleted rows), so a retired name stays reusable.
 *
 * Non-destructive: nothing is rewritten or deleted. If live duplicates already
 * exist the migration stops with an explicit message instead of silently
 * skipping the constraint or choosing a row to drop.
 */
export class ServiceTenantNameUnique1730160400000 implements MigrationInterface {
  name = 'ServiceTenantNameUnique1730160400000';

  public async up(q: QueryRunner): Promise<void> {
    const dupes: { n: string }[] = await q.query(
      `SELECT count(*)::int AS n FROM (
         SELECT 1 FROM "services" WHERE "deleted_at" IS NULL
         GROUP BY "tenantId", "name" HAVING count(*) > 1
       ) d`,
    );
    if (Number(dupes[0]?.n) > 0) {
      throw new Error(
        `Cannot add UQ_services_tenant_name: ${dupes[0].n} (tenant, name) pair(s) already have live duplicate services. Rename or soft-delete the duplicates, then re-run.`,
      );
    }
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_services_tenant_name" ON "services" ("tenantId", "name") WHERE "deleted_at" IS NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "public"."UQ_services_tenant_name"`);
  }
}
