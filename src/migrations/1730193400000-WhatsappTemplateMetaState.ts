import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Meta-side state of templates and WABAs that the mirror did not keep (audit
 * Phase 4): Meta's raw template status + its explanation, the template quality
 * rating, previous / announced recategorisation, and the WABA's restrictions,
 * violation and ban state (`account_update` webhook).
 *
 * Additive, nullable columns only: no backfill (they fill from the next sync /
 * webhook), no lock-heavy rewrite, nothing reads them on the send path.
 */
export class WhatsappTemplateMetaState1730193400000 implements MigrationInterface {
  name = 'WhatsappTemplateMetaState1730193400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts" ADD "meta_restrictions" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts" ADD "meta_violation_type" character varying(100)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts" ADD "meta_ban_state" character varying(30)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts" ADD "meta_ban_date" character varying(50)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_accounts" ADD "meta_account_event_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "meta_status" character varying(30)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "meta_status_detail" character varying(500)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "quality_score" character varying(20)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "quality_score_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "previous_category" character varying(50)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "pending_category" character varying(50)`,
    );
    await queryRunner.query(
      `ALTER TABLE "whatsapp_templates" ADD "pending_category_at" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const col of [
      'pending_category_at',
      'pending_category',
      'previous_category',
      'quality_score_at',
      'quality_score',
      'meta_status_detail',
      'meta_status',
    ]) {
      await queryRunner.query(
        `ALTER TABLE "whatsapp_templates" DROP COLUMN "${col}"`,
      );
    }
    for (const col of [
      'meta_account_event_at',
      'meta_ban_date',
      'meta_ban_state',
      'meta_violation_type',
      'meta_restrictions',
    ]) {
      await queryRunner.query(
        `ALTER TABLE "whatsapp_accounts" DROP COLUMN "${col}"`,
      );
    }
  }
}
