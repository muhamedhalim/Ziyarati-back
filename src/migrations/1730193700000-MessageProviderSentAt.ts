import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `messages.provider_sent_at` (production-readiness review, item 3): the
 * provider's own send time of a channel message. Meta's 24 h customer-service
 * window runs from when the patient SENT the message, but `created_at` is when
 * the row was written — later for a delayed or redelivered webhook (Meta
 * retries for up to 7 days; a Coexistence backlog arrives days late). Reading
 * `created_at` alone could open the window for a patient whose real window had
 * already closed (Meta then refuses free text with 131047).
 *
 * Nullable, no default, no backfill: a metadata-only ALTER on PostgreSQL 11+
 * (no table rewrite, a brief ACCESS EXCLUSIVE lock only). Old rows keep using
 * `created_at`.
 */
export class MessageProviderSentAt1730193700000 implements MigrationInterface {
  name = 'MessageProviderSentAt1730193700000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`SET LOCAL lock_timeout = '5s'`);
    await q.query(
      `ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "provider_sent_at" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "messages" DROP COLUMN IF EXISTS "provider_sent_at"`,
    );
  }
}
