import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Service ↔ branch links. `service_prices` already decides where a service is
 * offered (`services/branch-catalog.ts`), but a row had to carry a price, so a
 * service could not be limited to a branch without also freezing its price there
 * and losing its offers. A NULL price now means "offered here at the service's
 * own price".
 *
 * Additive: no row changes, and a service without rows stays offered everywhere.
 * `down()` gives NULL rows the service's current price, so links keep restricting.
 */
export class ServiceBranchLinks1730194800000 implements MigrationInterface {
  name = 'ServiceBranchLinks1730194800000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "service_prices" ALTER COLUMN "price" DROP NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE "service_prices" sp SET "price" = COALESCE(s."base_price", 0)
         FROM "services" s
        WHERE s."id" = sp."serviceId" AND sp."price" IS NULL`,
    );
    await q.query(
      `ALTER TABLE "service_prices" ALTER COLUMN "price" SET NOT NULL`,
    );
  }
}
