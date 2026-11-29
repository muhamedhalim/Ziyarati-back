import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Plan-fit activation gate: invoices become a monthly meter.
 *
 * `subscription_usage.invoices_used` counts the invoices issued in a month; the
 * limit stays in the existing `subscription_plans.max_invoices` (NULL =
 * unlimited). The column starts at 0 for every row: invoices issued before this
 * migration are not counted.
 *
 * A per-clinic limit override keyed with the old capacity name (`invoices`) is
 * re-keyed to the meter (`INVOICES`) so it keeps applying.
 *
 * Additive and idempotent. `down()` drops the column and restores the key.
 */
export class InvoicesMonthlyMeter1730187800000 implements MigrationInterface {
  name = 'InvoicesMonthlyMeter1730187800000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_usage" ADD COLUMN IF NOT EXISTS "invoices_used" integer NOT NULL DEFAULT 0`,
    );
    await q.query(
      `UPDATE "tenant_usage_limit_overrides" SET "metric" = 'INVOICES' WHERE "metric" = 'invoices'`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE "tenant_usage_limit_overrides" SET "metric" = 'invoices' WHERE "metric" = 'INVOICES'`,
    );
    await q.query(
      `ALTER TABLE "subscription_usage" DROP COLUMN IF EXISTS "invoices_used"`,
    );
  }
}
