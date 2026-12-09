import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit, completion task: OPTIMIZE customers birthday index
 * (INVESTIGATE item IDX_customers_tenant_birthday, reclassified OPTIMIZE).
 *
 * `IDX_customers_tenant_birthday ("tenantId", DATE_PART('doy', date_of_birth))`
 * (CustomerSegments1730071000000) matches no query:
 *  - BirthdayGreetingSweepService filters `EXTRACT(MONTH FROM date_of_birth) = $2
 *    AND EXTRACT(DAY FROM date_of_birth) = $3` — a different expression;
 *  - the segment builder wraps DATE_PART('doy', …) in modular arithmetic, which no
 *    btree can range-scan.
 * The planner only used it as a "tenant + has a birthday" partial scan, reading every
 * dated customer of the tenant (417 buffers, 1.33 ms on the synthetic set). An index
 * on the sweep's own expressions answers it in 4 buffers (0.075 ms). Same index count,
 * same predicate, so the segment builder keeps its tenant-prefix partial scan.
 *
 * Order: build the replacement CONCURRENTLY and validate it, then drop the old one.
 */
const NEW_INDEX = 'IDX_customers_tenant_birth_month_day';
const OLD_INDEX = 'IDX_customers_tenant_birthday';

export class CustomersBirthdayIndexOptimize1730192800000 implements MigrationInterface {
  name = 'CustomersBirthdayIndexOptimize1730192800000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_customers_tenant_birth_month_day" ON "customers" ` +
        `("tenantId", (EXTRACT(MONTH FROM "date_of_birth")), (EXTRACT(DAY FROM "date_of_birth"))) ` +
        `WHERE "date_of_birth" IS NOT NULL`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${NEW_INDEX}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `CustomersBirthdayIndexOptimize: "${NEW_INDEX}" is NOT valid, so "${OLD_INDEX}" was kept. ` +
          'Drop the invalid index and re-run this migration.',
      );
    }
    await q.query(
      `DROP INDEX CONCURRENTLY IF EXISTS "IDX_customers_tenant_birthday"`,
    );
  }

  /** Plain CREATE/DROP: TypeORM's revert path runs `down()` in a transaction. */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX IF NOT EXISTS "${OLD_INDEX}" ON "customers" ("tenantId", (DATE_PART('doy', "date_of_birth"::date))) WHERE "date_of_birth" IS NOT NULL`,
    );
    await q.query(`DROP INDEX IF EXISTS "${NEW_INDEX}"`);
  }
}
