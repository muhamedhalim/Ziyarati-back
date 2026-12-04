import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Insurance as a per-plan on/off feature.
 *
 * `subscription_plans.insurance_enabled` decides whether a plan's subscribers get
 * the NPHIES insurance module (eligibility, prior authorization, claims) — whole
 * and unlimited, or not at all. There is no quota and no usage column.
 *
 * Backward compatible: every existing plan gets `false`, which is exactly what it
 * granted before (the `nphies` capability is default-off, so no plan included
 * it). Clinics that hold NPHIES through a super-admin per-feature grant, an admin
 * free-access override or a running trial keep it — those paths do not read this
 * column.
 *
 * Additive and idempotent. `down()` drops the column.
 */
export class SubscriptionPlanInsuranceEnabled1730189900000 implements MigrationInterface {
  name = 'SubscriptionPlanInsuranceEnabled1730189900000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" ADD COLUMN IF NOT EXISTS "insurance_enabled" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_plans" DROP COLUMN IF EXISTS "insurance_enabled"`,
    );
  }
}
