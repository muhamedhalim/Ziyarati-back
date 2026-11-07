import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IDM-01/02 — durable "a provider send was started" marker on a campaign
 * recipient, so a retry, stall-redelivery or restart can never call the provider
 * a second time for a send whose outcome is unknown.
 *
 *  - send_attempted     set atomically BEFORE the provider call; cleared only when
 *                       the provider definitively refused (safe to retry).
 *  - dispatch_started_at when the guard was taken (stale-attempt sweep input).
 *  - outcome_uncertain  the provider call timed out / reset after connecting: Meta
 *                       may have delivered. Parked for a human, never auto-resent.
 *
 * Additive, nullable/defaulted, idempotent. Existing DISPATCHING rows keep
 * send_attempted=false (they have not been proven to have reached the provider).
 */
export class CampaignRecipientSendAttempt1730160700000
  implements MigrationInterface
{
  name = 'CampaignRecipientSendAttempt1730160700000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "campaign_recipients" ADD COLUMN IF NOT EXISTS "send_attempted" boolean NOT NULL DEFAULT false`,
    );
    await q.query(
      `ALTER TABLE "campaign_recipients" ADD COLUMN IF NOT EXISTS "dispatch_started_at" timestamptz`,
    );
    await q.query(
      `ALTER TABLE "campaign_recipients" ADD COLUMN IF NOT EXISTS "outcome_uncertain" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "campaign_recipients" DROP COLUMN IF EXISTS "outcome_uncertain"`,
    );
    await q.query(
      `ALTER TABLE "campaign_recipients" DROP COLUMN IF EXISTS "dispatch_started_at"`,
    );
    await q.query(
      `ALTER TABLE "campaign_recipients" DROP COLUMN IF EXISTS "send_attempted"`,
    );
  }
}
