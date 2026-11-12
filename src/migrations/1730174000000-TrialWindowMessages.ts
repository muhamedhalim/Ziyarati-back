import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Lets the free-trial message ledger describe the AUTOMATIC clinic trial
 * (`tenants.trial_started_at` / `trial_ends_at`), not only a plan trial
 * (`subscriptions.status = 'TRIAL'`) — subscription audit 2026-11-11, SUB-02/11.
 *
 * Until now a ledger row always pointed at a subscription, so a clinic on the
 * automatic trial (every clinic since 1730146000000) got no message at all.
 * The same table now holds both kinds:
 *   - a SUBSCRIPTION row:  `subscription_id` set — unchanged;
 *   - a CLINIC-TRIAL row:  `subscription_id` NULL; the clinic's window is its
 *     identity. A clinic's window is written exactly once, ever, so
 *     `(tenant_id, stage, sequence)` is the identity of a clinic-trial message
 *     (partial unique index below) — no timestamp in the key, which would have
 *     been compared across a microsecond → millisecond round trip.
 *
 * ADDITIVE + one relaxation:
 *   - `subscription_id` loses NOT NULL (every existing row keeps its value);
 *   - 4 new nullable columns: `sent_at`, `provider_message_id` (the provider's
 *     real answer, copied from `email_logs` once the email job has run — what
 *     "SENT" on the ledger never meant), `cancel_reason` (why a message was NOT
 *     sent: a message that is dropped is recorded, never silently skipped);
 *   - the stage CHECK gains DAY_7, DAY_10, DAY_13 and ENDED;
 *   - one partial unique index for clinic-trial rows.
 * `email_status` (varchar 24) already fits the new provider outcomes
 * (SENT, FAILED, BOUNCED, COMPLAINED). Nothing is rewritten or backfilled.
 *
 * `down()` removes the clinic-trial rows (they cannot satisfy NOT NULL) and
 * restores the previous shape.
 */
export class TrialWindowMessages1730174000000 implements MigrationInterface {
  name = 'TrialWindowMessages1730174000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "trial_engagement_messages" ALTER COLUMN "subscription_id" DROP NOT NULL`,
    );
    await q.query(`
      ALTER TABLE "trial_engagement_messages"
        ADD COLUMN IF NOT EXISTS "sent_at" TIMESTAMP WITH TIME ZONE NULL,
        ADD COLUMN IF NOT EXISTS "provider_message_id" character varying(255) NULL,
        ADD COLUMN IF NOT EXISTS "cancel_reason" character varying(32) NULL
    `);
    await q.query(
      `ALTER TABLE "trial_engagement_messages" DROP CONSTRAINT IF EXISTS "CHK_trial_engagement_messages_stage"`,
    );
    await q.query(`
      ALTER TABLE "trial_engagement_messages"
        ADD CONSTRAINT "CHK_trial_engagement_messages_stage"
        CHECK ("stage" IN ('WELCOME','FOLLOW_UP','FINAL','DAY_7','DAY_10','DAY_13','ENDED'))
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_trial_engagement_messages_clinic_trial"
        ON "trial_engagement_messages" ("tenant_id", "stage", "sequence")
        WHERE "subscription_id" IS NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP INDEX IF EXISTS "UQ_trial_engagement_messages_clinic_trial"`,
    );
    await q.query(
      `DELETE FROM "trial_engagement_messages" WHERE "subscription_id" IS NULL`,
    );
    await q.query(
      `ALTER TABLE "trial_engagement_messages" DROP CONSTRAINT IF EXISTS "CHK_trial_engagement_messages_stage"`,
    );
    await q.query(`
      ALTER TABLE "trial_engagement_messages"
        ADD CONSTRAINT "CHK_trial_engagement_messages_stage"
        CHECK ("stage" IN ('WELCOME','FOLLOW_UP','FINAL'))
    `);
    await q.query(`
      ALTER TABLE "trial_engagement_messages"
        DROP COLUMN IF EXISTS "cancel_reason",
        DROP COLUMN IF EXISTS "provider_message_id",
        DROP COLUMN IF EXISTS "sent_at"
    `);
    await q.query(
      `ALTER TABLE "trial_engagement_messages" ALTER COLUMN "subscription_id" SET NOT NULL`,
    );
  }
}
