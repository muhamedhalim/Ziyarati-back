import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `subscription_plans.deleted_at` - the "archived" marker behind the super admin's
 * "Permanently delete plan" action.
 *
 * A plan that nothing ever referenced is removed with a real `DELETE`. A plan that
 * was once subscribed to (cancelled / soft-deleted subscriptions, usage rows, trial
 * messages) can NOT be physically removed: `subscriptions."planId"` is a
 * `NO ACTION` foreign key and every revenue / usage report joins through it, so
 * deleting the row would either fail or erase the label of historical revenue.
 * Such a plan is archived instead: `deleted_at` is stamped and `is_active` forced
 * to false, and the admin catalogue stops listing it.
 *
 * Deliberately a PLAIN nullable column, not TypeORM's `@DeleteDateColumn`:
 * a `@DeleteDateColumn` makes every relation join (`subscription.plan`) silently
 * drop the plan of an old subscription, turning historical rows into nulls.
 *
 * ADDITIVE and idempotent: one nullable column, no backfill, nothing rewritten.
 */
export class SubscriptionPlanSoftDelete1730178000000 implements MigrationInterface {
  name = 'SubscriptionPlanSoftDelete1730178000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" ADD COLUMN IF NOT EXISTS "deleted_at" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" DROP COLUMN IF EXISTS "deleted_at"`,
    );
  }
}
