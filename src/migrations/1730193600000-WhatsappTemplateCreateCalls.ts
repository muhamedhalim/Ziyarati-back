import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One ledger of Meta template-create calls per WABA (production-readiness
 * review, item 4). Until now only library bulk runs counted their calls
 * (`whatsapp_template_bulk_job_items.meta_called_at`); a single submit was not
 * counted, so a bulk run plus manual submits could exceed Meta's per-WABA
 * hourly creation cap.
 *
 * The backfill carries the bulk calls of the last hour over, so a run already
 * pacing itself when this is deployed keeps its budget.
 */
export class WhatsappTemplateCreateCalls1730193600000 implements MigrationInterface {
  name = 'WhatsappTemplateCreateCalls1730193600000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE TABLE IF NOT EXISTS "whatsapp_template_create_calls" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "waba_id" character varying(100) NOT NULL, "source" character varying(20) NOT NULL, "template_id" uuid, "called_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "tenantId" uuid NOT NULL, CONSTRAINT "PK_wa_tpl_create_calls" PRIMARY KEY ("id"))`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_wa_tpl_create_calls_waba_called" ON "whatsapp_template_create_calls" ("waba_id", "called_at")`,
    );
    await q.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_57986a3977c14f315914418a78d') THEN
           ALTER TABLE "whatsapp_template_create_calls" ADD CONSTRAINT "FK_57986a3977c14f315914418a78d" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
         END IF;
       END $$`,
    );
    await q.query(
      `INSERT INTO "whatsapp_template_create_calls" ("waba_id", "source", "template_id", "called_at", "tenantId")
       SELECT i."waba_id", 'bulk', i."template_id", i."meta_called_at", i."tenantId"
         FROM "whatsapp_template_bulk_job_items" i
        WHERE i."meta_called_at" > now() - interval '1 hour'
          AND NOT EXISTS (SELECT 1 FROM "whatsapp_template_create_calls")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "whatsapp_template_create_calls"`);
  }
}
