import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Per-kind ordering clocks for Meta webhooks (production-readiness review,
 * item 5). Until now ONE clock per row ordered every kind of event — the
 * template's `last_synced_at` (status, category, component texts) and the
 * account's `meta_account_event_at` (restriction, violation, ban) — so a late
 * but valid event of one kind was dropped as "stale" because a newer event of
 * ANOTHER kind had arrived first.
 *
 * Additive, nullable columns. The backfill copies the old single clock into
 * every new one, so each row keeps exactly the guard it had (no event that
 * was refused before becomes accepted on a row already written); the tables
 * are small (templates: ~100 per clinic; accounts: a few per clinic).
 */
export class WhatsappMetaEventClocks1730193500000 implements MigrationInterface {
  name = 'WhatsappMetaEventClocks1730193500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates"
         ADD COLUMN IF NOT EXISTS "status_event_at" TIMESTAMP WITH TIME ZONE,
         ADD COLUMN IF NOT EXISTS "category_event_at" TIMESTAMP WITH TIME ZONE,
         ADD COLUMN IF NOT EXISTS "components_event_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `UPDATE "whatsapp_templates"
          SET "status_event_at" = "last_synced_at",
              "category_event_at" = "last_synced_at",
              "components_event_at" = "last_synced_at"
        WHERE "last_synced_at" IS NOT NULL
          AND "status_event_at" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts"
         ADD COLUMN IF NOT EXISTS "meta_restriction_event_at" TIMESTAMP WITH TIME ZONE,
         ADD COLUMN IF NOT EXISTS "meta_violation_event_at" TIMESTAMP WITH TIME ZONE,
         ADD COLUMN IF NOT EXISTS "meta_ban_event_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `UPDATE "whatsapp_accounts"
          SET "meta_restriction_event_at" = "meta_account_event_at",
              "meta_violation_event_at" = "meta_account_event_at",
              "meta_ban_event_at" = "meta_account_event_at"
        WHERE "meta_account_event_at" IS NOT NULL
          AND "meta_restriction_event_at" IS NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts"
         DROP COLUMN IF EXISTS "meta_ban_event_at",
         DROP COLUMN IF EXISTS "meta_violation_event_at",
         DROP COLUMN IF EXISTS "meta_restriction_event_at"`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates"
         DROP COLUMN IF EXISTS "components_event_at",
         DROP COLUMN IF EXISTS "category_event_at",
         DROP COLUMN IF EXISTS "status_event_at"`,
    );
  }
}
