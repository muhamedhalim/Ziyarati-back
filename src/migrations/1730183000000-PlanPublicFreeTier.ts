import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `subscription_plans.is_public_free_tier` - the explicit marker for a price-0 plan a clinic
 * may subscribe to by itself (trial-expiry audit, owner decision "lock both").
 *
 * Without it any active price-0 plan was a perpetual free subscription a clinic could pick
 * after its trial, bypassing the paid lifecycle. A price-0 plan is now self-subscribable only
 * when this flag is true; the default is false.
 *
 * ADDITIVE and idempotent: one NOT NULL boolean column with a constant default, no backfill.
 * Existing subscriptions are untouched. A price-0 plan the owner wants to keep offering must be
 * flagged by a super admin after this runs (new subscriptions to it are refused until then).
 */
export class PlanPublicFreeTier1730183000000 implements MigrationInterface {
  name = 'PlanPublicFreeTier1730183000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" ADD COLUMN IF NOT EXISTS "is_public_free_tier" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" DROP COLUMN IF EXISTS "is_public_free_tier"`,
    );
  }
}
