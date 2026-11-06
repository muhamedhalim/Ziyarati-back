import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Per-staff appointment / revenue goals (daily, weekly or monthly).
 * Additive only: one new table, no existing table is touched. `down` drops it
 * (it holds nothing but goals, which are reproducible by the owner).
 */
export class StaffTargets1730160200000 implements MigrationInterface {
  name = 'StaffTargets1730160200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "staff_targets" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenant_id" uuid NOT NULL,
        "staff_id" uuid NOT NULL,
        "period_type" character varying(8) NOT NULL,
        "period_start" date NOT NULL,
        "period_end" date NOT NULL,
        "appointment_target" integer NULL,
        "revenue_target" numeric(14,2) NULL,
        "created_by" uuid NULL,
        "updated_by" uuid NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_staff_targets" PRIMARY KEY ("id"),
        CONSTRAINT "FK_staff_targets_tenant" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_staff_targets_staff" FOREIGN KEY ("staff_id") REFERENCES "staff_profiles"("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_staff_targets_type" CHECK ("period_type" IN ('DAILY','WEEKLY','MONTHLY')),
        CONSTRAINT "CHK_staff_targets_period" CHECK ("period_end" >= "period_start"),
        CONSTRAINT "CHK_staff_targets_values" CHECK (("appointment_target" IS NULL OR "appointment_target" >= 0) AND ("revenue_target" IS NULL OR "revenue_target" >= 0)),
        CONSTRAINT "CHK_staff_targets_any" CHECK ("appointment_target" IS NOT NULL OR "revenue_target" IS NOT NULL)
      )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_staff_targets_period"
      ON "staff_targets" ("tenant_id","staff_id","period_type","period_start")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_staff_targets_tenant_period"
      ON "staff_targets" ("tenant_id","period_type","period_start")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "staff_targets"`);
  }
}
