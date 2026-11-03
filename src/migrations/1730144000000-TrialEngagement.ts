import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Schema for the free-trial welcome / follow-up messaging
 * (`trial_engagement_messages`, `trial_feedback`) plus the partial index the
 * sweep scans.
 *
 * ADDITIVE ONLY. Two new tables and one new index; no column of an existing
 * table is added, altered or backfilled, and nothing is dropped. The feature
 * itself ships disabled (`billing.trial_messages_enabled`), so applying this
 * migration changes no behaviour.
 *
 * `trial_engagement_messages` is the ledger: one row per logical message,
 * identified by `(subscription_id, stage, sequence)`. That UNIQUE index is the
 * duplicate guard for cron re-runs and concurrent workers — it does not
 * depend on any lock held in a process. Channel-level idempotency is the job
 * of `email_logs.idempotency_key` and `in_app_notifications
 * (recipient_user_id, dedupe_key)`, which already exist.
 *
 * `trial_feedback` is one 1–5 answer (+ optional comment) per trial: UNIQUE on
 * `subscription_id` turns a repeat submission into an update.
 *
 * Statuses are varchar + CHECK rather than a Postgres enum, so a new value
 * never needs `ALTER TYPE`. Constraint, index and FK names match the entity
 * decorators exactly, so a dev `synchronize` box and a migrations-first
 * database converge on the same schema.
 *
 * `idx_subscriptions_trial_live` is a plain (not CONCURRENTLY) build: the
 * `subscriptions` table holds one live row per clinic, so the lock is
 * momentary — unlike the large tables the CONCURRENTLY migrations target.
 * Its predicate has no `now()`, which is what makes it indexable.
 *
 * `IF NOT EXISTS` / `IF EXISTS` throughout, so a re-run is a no-op.
 * `down()` removes only what `up()` created.
 */
export class TrialEngagement1730144000000 implements MigrationInterface {
  name = 'TrialEngagement1730144000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "trial_engagement_messages" (
        "id"              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "tenant_id"       uuid NOT NULL,
        "subscription_id" uuid NOT NULL,
        "stage"           character varying(16) NOT NULL,
        "sequence"        smallint NOT NULL,
        "due_at"          TIMESTAMP WITH TIME ZONE NOT NULL,
        "trial_ends_at"   TIMESTAMP WITH TIME ZONE NOT NULL,
        "status"          character varying(16) NOT NULL DEFAULT 'PENDING',
        "in_app_status"   character varying(16) NOT NULL DEFAULT 'PENDING',
        "email_status"    character varying(24) NOT NULL DEFAULT 'PENDING',
        "attempts"        smallint NOT NULL DEFAULT 0,
        "last_error"      character varying(500) NULL,
        "created_at"      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "processed_at"    TIMESTAMP WITH TIME ZONE NULL,
        CONSTRAINT "FK_trial_engagement_messages_tenant"
          FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_trial_engagement_messages_subscription"
          FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_trial_engagement_messages_stage"
          CHECK ("stage" IN ('WELCOME','FOLLOW_UP','FINAL')),
        CONSTRAINT "CHK_trial_engagement_messages_status"
          CHECK ("status" IN ('PENDING','PROCESSING','SENT','FAILED','CANCELLED')),
        CONSTRAINT "CHK_trial_engagement_messages_sequence"
          CHECK ("sequence" >= 0)
      )
    `);

    // The message's identity — see the class docstring.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_trial_engagement_messages_identity"
        ON "trial_engagement_messages" ("subscription_id", "stage", "sequence")
    `);

    // Admin "Trials" view: newest messages per clinic.
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_trial_engagement_messages_tenant_created"
        ON "trial_engagement_messages" ("tenant_id", "created_at")
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "trial_feedback" (
        "id"                   uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "tenant_id"            uuid NOT NULL,
        "subscription_id"      uuid NOT NULL,
        "submitted_by_user_id" uuid NULL,
        "rating"               smallint NOT NULL,
        "comment"              character varying(1000) NULL,
        "source_message_id"    uuid NULL,
        "created_at"           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at"           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "FK_trial_feedback_tenant"
          FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_trial_feedback_subscription"
          FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_trial_feedback_user"
          FOREIGN KEY ("submitted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL,
        CONSTRAINT "FK_trial_feedback_source_message"
          FOREIGN KEY ("source_message_id") REFERENCES "trial_engagement_messages"("id") ON DELETE SET NULL,
        CONSTRAINT "CHK_trial_feedback_rating"
          CHECK ("rating" BETWEEN 1 AND 5)
      )
    `);

    // One answer per trial: a repeat submission is an update.
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_trial_feedback_subscription"
        ON "trial_feedback" ("subscription_id")
    `);

    // Platform admin list: newest answers first.
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_trial_feedback_created"
        ON "trial_feedback" ("created_at")
    `);

    // The sweep's candidate scan: live trials by end date.
    await q.query(`
      CREATE INDEX IF NOT EXISTS "idx_subscriptions_trial_live"
        ON "subscriptions" ("ends_at")
        WHERE "status" = 'TRIAL' AND "deleted_at" IS NULL
    `);
  }

  /**
   * `trial_feedback` first: it references `trial_engagement_messages`. Indexes
   * and constraints of the two tables go with them.
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "idx_subscriptions_trial_live"`);
    await q.query(`DROP TABLE IF EXISTS "trial_feedback"`);
    await q.query(`DROP TABLE IF EXISTS "trial_engagement_messages"`);
  }
}
