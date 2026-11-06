import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Messaging audit 2026-11-06, MSG-11 — one `notification_logs` row per
 * delivery attempt, with its history kept.
 *
 * Before: a WhatsApp notification wrote TWO rows for one attempt (the send
 * seam's row with the WhatsApp template, recipient and Meta message id, and the
 * dispatcher's row with the clinic's message template), so the Logs tab, the
 * log statistics and the WhatsApp analytics counted every message twice, and
 * neither row could say which notification it was for. Provider receipts
 * (delivered / read / async failure) were never written to the log at all,
 * so an ad-hoc template send had no delivery record anywhere.
 *
 * Adds, all NULLABLE with no default (a catalog-only change in PostgreSQL: no
 * table rewrite, no long lock, no backfill):
 *  - `scheduled_notification_id` — the notification an attempt belongs to, so
 *    retries / a WhatsApp try and its email fallback read as one history. Kept
 *    as a plain uuid like `recipient_id` (no FK): a log must outlive the
 *    retention purge of the row it describes, and must never block one.
 *  - `notification_template_id` — the clinic's message template; `template_id`
 *    keeps meaning "the template actually sent".
 *  - `delivery_status`, `delivered_at`, `read_at`, `delivery_error` — the
 *    attempt's receipts, forward-only, each with its own time; `status` and
 *    `error_message` stay the send outcome, so a receipt never erases it.
 *
 * Existing rows are NOT rewritten or deleted: rows written before this change
 * keep their duplicate, and the new columns stay NULL on them.
 */
export class NotificationLogAttemptHistory1730159000000 implements MigrationInterface {
  name = 'NotificationLogAttemptHistory1730159000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "notification_logs"
        ADD COLUMN IF NOT EXISTS "scheduled_notification_id" uuid NULL,
        ADD COLUMN IF NOT EXISTS "notification_template_id" character varying(100) NULL,
        ADD COLUMN IF NOT EXISTS "delivery_status" character varying(20) NULL,
        ADD COLUMN IF NOT EXISTS "delivered_at" TIMESTAMP WITH TIME ZONE NULL,
        ADD COLUMN IF NOT EXISTS "read_at" TIMESTAMP WITH TIME ZONE NULL,
        ADD COLUMN IF NOT EXISTS "delivery_error" text NULL
    `);
  }

  /** Drops only what `up` added; the columns hold history written after it. */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "notification_logs"
        DROP COLUMN IF EXISTS "delivery_error",
        DROP COLUMN IF EXISTS "read_at",
        DROP COLUMN IF EXISTS "delivered_at",
        DROP COLUMN IF EXISTS "delivery_status",
        DROP COLUMN IF EXISTS "notification_template_id",
        DROP COLUMN IF EXISTS "scheduled_notification_id"
    `);
  }
}
