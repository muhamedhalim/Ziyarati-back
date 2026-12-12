import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Settings audit 2026-12-11 (T-02, owner decision D-1) — the optional WhatsApp
 * after-hours reply.
 *
 *  - `tenant_settings.ai_after_hours_message` — the clinic's own text, sent when
 *    the AI is limited to working hours and a patient writes while the clinic is
 *    closed. NULL (the default) = no reply, exactly today's behaviour (silence).
 *  - `conversations.ai_after_hours_replied_at` — when that reply last went out on
 *    the conversation: the claim that keeps it to once per closed period, also
 *    under job retries and concurrent messages.
 *
 * Both columns are nullable with no default, so adding them is catalog-only (no
 * table rewrite). Idempotent (`IF NOT EXISTS`). No data is read, moved or
 * deleted.
 */
export class AiAfterHoursReply1730192900000 implements MigrationInterface {
  name = 'AiAfterHoursReply1730192900000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "tenant_settings"
        ADD COLUMN IF NOT EXISTS "ai_after_hours_message" text NULL
    `);
    await q.query(`
      ALTER TABLE "conversations"
        ADD COLUMN IF NOT EXISTS "ai_after_hours_replied_at" timestamptz NULL
    `);
  }

  /**
   * Additive columns are never dropped on rollback (same policy as
   * `WhatsappAiControls1730113000000`): dropping would discard clinics' texts,
   * and the columns are inert the moment nothing reads them.
   */
  public async down(): Promise<void> {
    // Deliberately does not drop the columns — see docstring.
  }
}
