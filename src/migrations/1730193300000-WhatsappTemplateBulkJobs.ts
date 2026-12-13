import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Background bulk submission of library templates (WhatsApp templates audit
 * 2026-12-13, R5 / M4 — docs/WHATSAPP-TEMPLATES-CENTRAL-APPROVAL-AUDIT-2026-12-13.md).
 *
 * Until now "submit 100 library templates" made up to 100 sequential Meta
 * create calls inside ONE HTTP request (ALB idle timeout 120 s): the browser
 * could time out while the server kept submitting, and the per-item result was
 * lost. A run is now a durable job processed by the outbound WhatsApp worker:
 *
 *  - `whatsapp_template_bulk_jobs`: one row per run, pinned to ONE WABA, with
 *    its status, stop reason and pacing state. A partial unique index allows at
 *    most one queued/running/waiting run per WABA.
 *  - `whatsapp_template_bulk_job_items`: one row per catalog entry, written the
 *    moment its outcome is known (never lost), `meta_called_at` being the
 *    per-WABA pacing ledger (Meta: 100 creations per hour per account).
 *
 * New tables only: no existing row is read or changed. The DDL is TypeORM's own
 * for the two entities (schema-drift-check: 0 new statements). Privileges for
 * the runtime role come from the schema owner's default privileges
 * (1730186000000-DbRuntimeRole). Rollback drops both tables (job history only;
 * the templates themselves live in `whatsapp_templates` and are untouched).
 */
export class WhatsappTemplateBulkJobs1730193300000 implements MigrationInterface {
  name = 'WhatsappTemplateBulkJobs1730193300000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE TABLE "whatsapp_template_bulk_jobs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "waba_id" character varying(100) NOT NULL, "status" character varying(20) NOT NULL DEFAULT 'queued', "options" jsonb NOT NULL DEFAULT '{}', "total" integer NOT NULL, "stopped_reason" character varying(40), "transient_retries" integer NOT NULL DEFAULT '0', "next_run_at" TIMESTAMP WITH TIME ZONE, "actor_user_id" uuid, "started_at" TIMESTAMP WITH TIME ZONE, "finished_at" TIMESTAMP WITH TIME ZONE, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "tenantId" uuid NOT NULL, "whatsapp_account_id" uuid, CONSTRAINT "PK_9997df34d32226d09f49bdc1de3" PRIMARY KEY ("id"))`,
    );
    await q.query(
      `CREATE TABLE "whatsapp_template_bulk_job_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "waba_id" character varying(100) NOT NULL, "position" integer NOT NULL, "library_key" character varying(120) NOT NULL, "template_id" uuid, "outcome" character varying(20) NOT NULL DEFAULT 'pending', "template_status" character varying(30), "error" jsonb, "meta_called_at" TIMESTAMP WITH TIME ZONE, "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "jobId" uuid NOT NULL, "tenantId" uuid NOT NULL, CONSTRAINT "PK_c8640fdbade39f5391f50cace96" PRIMARY KEY ("id"))`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_wa_tpl_bulk_jobs_active_waba" ON "whatsapp_template_bulk_jobs" ("waba_id") WHERE status IN ('queued', 'running', 'waiting')`,
    );
    await q.query(
      `CREATE INDEX "IDX_wa_tpl_bulk_jobs_tenant_created" ON "whatsapp_template_bulk_jobs" ("tenantId", "created_at")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_wa_tpl_bulk_job_items_job_key" ON "whatsapp_template_bulk_job_items" ("jobId", "library_key")`,
    );
    await q.query(
      `CREATE INDEX "IDX_wa_tpl_bulk_job_items_waba_called" ON "whatsapp_template_bulk_job_items" ("waba_id", "meta_called_at")`,
    );
    await q.query(
      `ALTER TABLE "whatsapp_template_bulk_jobs" ADD CONSTRAINT "FK_f030893a5779052f0e964b85100" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await q.query(
      `ALTER TABLE "whatsapp_template_bulk_jobs" ADD CONSTRAINT "FK_58772989ece37ce7499eb82f250" FOREIGN KEY ("whatsapp_account_id") REFERENCES "whatsapp_accounts"("id") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
    await q.query(
      `ALTER TABLE "whatsapp_template_bulk_job_items" ADD CONSTRAINT "FK_7e3c973aff17d49c5333163a83b" FOREIGN KEY ("jobId") REFERENCES "whatsapp_template_bulk_jobs"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await q.query(
      `ALTER TABLE "whatsapp_template_bulk_job_items" ADD CONSTRAINT "FK_d55396783c166afb116edc97b19" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "whatsapp_template_bulk_job_items"`);
    await q.query(`DROP TABLE IF EXISTS "whatsapp_template_bulk_jobs"`);
  }
}
