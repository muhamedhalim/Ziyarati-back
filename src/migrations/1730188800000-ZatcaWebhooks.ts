import { MigrationInterface, QueryRunner } from 'typeorm';

/** Spec 021, phase 9: signed deliveries from the provider, kept only to recognise repeats. */
export class ZatcaWebhooks1730188800000 implements MigrationInterface {
  name = 'ZatcaWebhooks1730188800000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "zatca_webhook_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "environment" varchar(12) NOT NULL,
        "event_id" varchar(200) NOT NULL,
        "event_type" varchar(80),
        "wafeq_document_id" varchar(100),
        "document_id" uuid,
        "outcome" varchar(20),
        "received_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_zatca_webhook_events" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_zatca_webhook_events_delivery" UNIQUE ("environment", "event_id"),
        CONSTRAINT "CHK_zatca_webhook_events_environment"
          CHECK ("environment" IN ('simulation', 'production'))
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_zatca_webhook_events_received"
         ON "zatca_webhook_events" ("received_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "zatca_webhook_events"`);
  }
}
