import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, Phase 5 (claims) — tasks T118 and T128.
 *
 * `nphies_claim_items.appointment_service_id` (uuid, nullable): the appointment service a claim line covers. It lets the
 * claim service refuse a SECOND live claim for the same service (a follow-up claim carries only services no live claim
 * of the episode already covers; T128, T136). There is NO foreign key, by design (the same rule as
 * `nphies_claims.appointment_id`: the history survives an edited appointment); the service checks the tenant and the
 * appointment before it writes. The column is part of the frozen snapshot: the existing `nphies_guard_snapshot_child`
 * trigger refuses any change once the claim leaves DRAFT.
 *
 * Additive and idempotent. `down()` drops the index and the column; the claims are untouched.
 */
export class NphiesClaimServiceLink1730187600000 implements MigrationInterface {
  name = 'NphiesClaimServiceLink1730187600000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_claim_items" ADD COLUMN IF NOT EXISTS "appointment_service_id" uuid`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_claim_items_service" ON "nphies_claim_items" ("tenantId", "appointment_service_id") WHERE "appointment_service_id" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query('DROP INDEX IF EXISTS "IDX_nphies_claim_items_service"');
    await q.query(
      'ALTER TABLE "nphies_claim_items" DROP COLUMN IF EXISTS "appointment_service_id"',
    );
  }
}
