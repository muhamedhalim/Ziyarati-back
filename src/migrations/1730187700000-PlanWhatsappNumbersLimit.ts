import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Plan-fit activation gate: `subscription_plans.max_whatsapp_numbers`, the cap
 * on connected WhatsApp numbers.
 *
 * NULL = unlimited, and every existing plan is left NULL, so no clinic is capped
 * until a platform admin sets a value. No backfill.
 *
 * Additive and idempotent. `down()` drops the column.
 */
export class PlanWhatsappNumbersLimit1730187700000 implements MigrationInterface {
  name = 'PlanWhatsappNumbersLimit1730187700000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" ADD COLUMN IF NOT EXISTS "max_whatsapp_numbers" integer`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" DROP COLUMN IF EXISTS "max_whatsapp_numbers"`,
    );
  }
}
