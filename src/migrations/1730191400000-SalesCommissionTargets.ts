import { MigrationInterface, QueryRunner } from 'typeorm';

/** Must equal `SALES_TARGET_BONUS_SHAPE_CHECK` in `entities/Sales/SalesTarget.ts` (frozen copy). */
const BONUS_SHAPE_CHECK =
  `("bonus_type" = 'none' AND "bonus_amount" IS NULL AND "bonus_percent" IS NULL AND "commission_base_pct" IS NULL AND "commission_bonus_pct" IS NULL)` +
  ` OR ("bonus_type" = 'fixed_on_threshold' AND "bonus_amount" IS NOT NULL AND "bonus_percent" IS NULL AND "bonus_threshold_pct" IS NOT NULL AND "commission_base_pct" IS NULL AND "commission_bonus_pct" IS NULL)` +
  ` OR ("bonus_type" = 'percent_of_achieved' AND "bonus_percent" IS NOT NULL AND "bonus_amount" IS NULL AND "metric" = 'subscription_revenue' AND "commission_base_pct" IS NULL AND "commission_bonus_pct" IS NULL)` +
  ` OR ("bonus_type" = 'commission' AND "metric" = 'new_clinics' AND "target_value" >= 1 AND "commission_base_pct" IS NOT NULL AND "commission_bonus_pct" IS NOT NULL AND "bonus_currency" IS NOT NULL AND "bonus_threshold_pct" IS NULL AND "bonus_amount" IS NULL AND "bonus_percent" IS NULL)`;

/**
 * Sales targets → incentive commission.
 *
 * A target is now a number of CLINICS for a month, with two percentages the admin
 * sets per employee and per target:
 *  - `commission_base_pct`  — % of the month's collected subscription revenue paid
 *    once the clinic target is reached;
 *  - `commission_bonus_pct` — extra % added to the base once the target is exceeded.
 * The minimum-threshold setting is no longer written for new rules.
 *
 * Additive and data-preserving:
 *  - two NULLable columns are added; no existing row changes;
 *  - `bonus_type` accepts `commission` in addition to the old values, and the shape
 *    CHECK gains a `commission` branch (every existing row satisfies the new CHECK
 *    because its commission columns are NULL);
 *  - legacy rules (`fixed_on_threshold`, `percent_of_achieved`) and every approved
 *    bonus record keep their exact meaning — approved amounts are frozen snapshots.
 *
 * Idempotent. `down()` refuses while a `commission` target exists (dropping the
 * columns would destroy the rule of a target that may already be approved).
 */
export class SalesCommissionTargets1730191400000 implements MigrationInterface {
  name = 'SalesCommissionTargets1730191400000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "commission_base_pct" numeric(5,2)`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" ADD COLUMN IF NOT EXISTS "commission_bonus_pct" numeric(5,2)`,
    );

    await q.query(
      `ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "CHK_sales_targets_bonus_type"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" ADD CONSTRAINT "CHK_sales_targets_bonus_type"
         CHECK ("bonus_type" IN ('none','fixed_on_threshold','percent_of_achieved','commission'))`,
    );

    await q.query(
      `ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "CHK_sales_targets_bonus_shape"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" ADD CONSTRAINT "CHK_sales_targets_bonus_shape"
         CHECK (${BONUS_SHAPE_CHECK})`,
    );

    await q.query(
      `ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "CHK_sales_targets_commission_pct"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" ADD CONSTRAINT "CHK_sales_targets_commission_pct"
         CHECK ("commission_base_pct" IS NULL OR ("commission_base_pct" > 0 AND "commission_bonus_pct" >= 0 AND "commission_base_pct" + "commission_bonus_pct" <= 100))`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [row] = (await q.query(
      `SELECT COUNT(*)::int AS n FROM "sales_targets" WHERE "bonus_type" = 'commission'`,
    )) as Array<{ n: number }>;
    if ((row?.n ?? 0) > 0) {
      throw new Error(
        `SalesCommissionTargets down() refused: ${row.n} commission target(s) exist. ` +
          'Reverting would drop their commission rates.',
      );
    }

    await q.query(
      `ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "CHK_sales_targets_commission_pct"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "CHK_sales_targets_bonus_shape"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" ADD CONSTRAINT "CHK_sales_targets_bonus_shape" CHECK (
          ("bonus_type" = 'none' AND "bonus_amount" IS NULL AND "bonus_percent" IS NULL)
          OR ("bonus_type" = 'fixed_on_threshold' AND "bonus_amount" IS NOT NULL AND "bonus_percent" IS NULL AND "bonus_threshold_pct" IS NOT NULL)
          OR ("bonus_type" = 'percent_of_achieved' AND "bonus_percent" IS NOT NULL AND "bonus_amount" IS NULL AND "metric" = 'subscription_revenue')
        )`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" DROP CONSTRAINT IF EXISTS "CHK_sales_targets_bonus_type"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" ADD CONSTRAINT "CHK_sales_targets_bonus_type"
         CHECK ("bonus_type" IN ('none','fixed_on_threshold','percent_of_achieved'))`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "commission_bonus_pct"`,
    );
    await q.query(
      `ALTER TABLE "sales_targets" DROP COLUMN IF EXISTS "commission_base_pct"`,
    );
  }
}
