import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cloud API number registration state on `whatsapp_accounts`.
 *
 * Existing rows stay NULL ("never checked") and keep sending as before; an
 * owner confirms or registers each one from Settings. No backfill: only Meta
 * knows whether a number is registered.
 *
 * Additive and idempotent. `down()` drops the columns, and with them the stored
 * two-step PINs — export nothing, but expect to reset them in WhatsApp Manager.
 */
export class WhatsappPhoneRegistration1730188100000 implements MigrationInterface {
  name = 'WhatsappPhoneRegistration1730188100000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "whatsapp_accounts"
         ADD COLUMN IF NOT EXISTS "registration_status" character varying(20),
         ADD COLUMN IF NOT EXISTS "registration_error" character varying(30),
         ADD COLUMN IF NOT EXISTS "registered_at" TIMESTAMP WITH TIME ZONE,
         ADD COLUMN IF NOT EXISTS "registration_pin" text`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "whatsapp_accounts"
         DROP COLUMN IF EXISTS "registration_status",
         DROP COLUMN IF EXISTS "registration_error",
         DROP COLUMN IF EXISTS "registered_at",
         DROP COLUMN IF EXISTS "registration_pin"`,
    );
  }
}
