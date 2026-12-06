import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T072 (contracts/service-recall.md) — periodic service reminders.
 *
 * A service may ask for its patients to be reminded to come back: `recall_enabled` turns it on and
 * `recall_interval_days` (7..730) says how long after a completed visit. Off by default and null for
 * every existing service, so nothing changes until a clinic opts in. Additive and idempotent; `down()`
 * drops the columns.
 */
export class ServiceRecall1730191000000 implements MigrationInterface {
  name = 'ServiceRecall1730191000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "services"
        ADD COLUMN IF NOT EXISTS "recall_enabled" boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "recall_interval_days" integer
    `);
    await q.query(`
      DO $$ BEGIN
        ALTER TABLE "services" ADD CONSTRAINT "CK_services_recall_interval"
          CHECK ("recall_interval_days" IS NULL OR "recall_interval_days" BETWEEN 7 AND 730);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$
    `);
    await q.query(`
      DO $$ BEGIN
        ALTER TABLE "services" ADD CONSTRAINT "CK_services_recall_needs_interval"
          CHECK (NOT "recall_enabled" OR "recall_interval_days" IS NOT NULL);
      EXCEPTION WHEN duplicate_object THEN NULL; END $$
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "services" DROP CONSTRAINT IF EXISTS "CK_services_recall_needs_interval"`,
    );
    await q.query(
      `ALTER TABLE "services" DROP CONSTRAINT IF EXISTS "CK_services_recall_interval"`,
    );
    await q.query(`
      ALTER TABLE "services"
        DROP COLUMN IF EXISTS "recall_interval_days",
        DROP COLUMN IF EXISTS "recall_enabled"
    `);
  }
}
