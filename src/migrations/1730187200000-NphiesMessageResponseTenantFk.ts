import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, Phase 1 close-out — tenant-matched self reference on the message ledger.
 *
 * `nphies_messages.response_to_message_id` was a single-column FK, so the database could not itself refuse a
 * response that points at another tenant's request. It becomes a composite FK
 * `(response_to_message_id, "tenantId") -> nphies_messages (id, "tenantId")`, which uses the parent's existing
 * `UQ_nphies_messages_id_tenant`. The constraint name is unchanged. A NULL link is not checked (MATCH SIMPLE).
 *
 * Idempotent. Reversible: `down()` restores the single-column FK. No row is read, changed or deleted. If an
 * existing row already violates the stricter rule, `up()` fails and rolls back, rather than hiding it.
 */
export class NphiesMessageResponseTenantFk1730187200000 implements MigrationInterface {
  name = 'NphiesMessageResponseTenantFk1730187200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_messages" DROP CONSTRAINT IF EXISTS "FK_nphies_messages_response_to_message"`,
    );
    await q.query(
      `ALTER TABLE "nphies_messages" ADD CONSTRAINT "FK_nphies_messages_response_to_message" FOREIGN KEY ("response_to_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_messages" DROP CONSTRAINT IF EXISTS "FK_nphies_messages_response_to_message"`,
    );
    await q.query(
      `ALTER TABLE "nphies_messages" ADD CONSTRAINT "FK_nphies_messages_response_to_message" FOREIGN KEY ("response_to_message_id") REFERENCES "nphies_messages"("id") ON DELETE RESTRICT`,
    );
  }
}
