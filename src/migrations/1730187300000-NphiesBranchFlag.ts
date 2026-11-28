import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, Phase 2 close-out (decision 2) — a dedicated branch-level NPHIES switch.
 *
 * `nphies_provider_profiles.branch_enabled` is the clinic's own switch for the scope of one profile (one branch, or
 * the whole clinic when the profile has no branch). It is separate from, and never implied by, `production_enabled`
 * (platform) and the tenant entitlement and feature grant. The transmit guard re-reads all of them at send time.
 * It defaults to FALSE: a profile that exists today sends nothing until the clinic turns it on.
 *
 * Additive and idempotent. `down()` drops the column; nothing else changes.
 */
export class NphiesBranchFlag1730187300000 implements MigrationInterface {
  name = 'NphiesBranchFlag1730187300000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_provider_profiles" ADD COLUMN IF NOT EXISTS "branch_enabled" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_provider_profiles" DROP COLUMN IF EXISTS "branch_enabled"`,
    );
  }
}
