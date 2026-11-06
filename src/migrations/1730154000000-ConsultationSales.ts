import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `consultation_sales` — the operational Sales ledger.
 *
 * WHY. The Sales Trend (analytics + dashboard) is the value of consultations
 * that have STARTED, independent of payment. It needs a durable, dated row per
 * started consultation; `appointments` only carries the current status, and
 * `payments` is the wrong clock.
 *
 * ADDITIVE ONLY. Creates one new table and its indexes. No existing table is
 * touched, nothing is backfilled here (the historical backfill is the separate,
 * dry-run-first `scripts/backfill-consultation-sales.ts`), and no payment data
 * is read or written.
 *
 * INTEGRITY.
 *  - UNIQUE ("tenantId","appointmentId"): a consultation is recognised at most
 *    once, even under concurrent Start clicks (the writer uses ON CONFLICT DO
 *    NOTHING against this index).
 *  - CHECK amount >= 0.
 *  - FKs RESTRICT: a ledger row is never silently cascaded away.
 *
 * Idempotent (IF NOT EXISTS / guarded constraints). `down()` drops only this
 * table, which holds nothing that cannot be rebuilt from
 * `appointment_status_log` via the backfill script.
 */
export class ConsultationSales1730154000000 implements MigrationInterface {
  name = 'ConsultationSales1730154000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "consultation_sales" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid NOT NULL,
        "appointmentId" uuid NOT NULL,
        "staff_id" uuid NULL,
        "service_id" uuid NULL,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "source_channel" varchar(20) NOT NULL,
        "recognized_at" timestamptz NOT NULL,
        "recognized_by_user_id" uuid NULL,
        "source" varchar(32) NOT NULL DEFAULT 'CONSULTATION_STARTED',
        "backfilled" boolean NOT NULL DEFAULT false,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_consultation_sales" PRIMARY KEY ("id"),
        CONSTRAINT "consultation_sales_amount_nonneg" CHECK ("amount" >= 0)
      )
    `);

    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_consultation_sales_appointment"
          ON "consultation_sales" ("tenantId", "appointmentId")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_consultation_sales_tenant_recognized"
          ON "consultation_sales" ("tenantId", "recognized_at")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_consultation_sales_branch_recognized"
          ON "consultation_sales" ("tenantId", "branchId", "recognized_at")
    `);

    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_consultation_sales_tenant') THEN
          ALTER TABLE "consultation_sales"
            ADD CONSTRAINT "FK_consultation_sales_tenant"
            FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_consultation_sales_branch') THEN
          ALTER TABLE "consultation_sales"
            ADD CONSTRAINT "FK_consultation_sales_branch"
            FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_consultation_sales_appointment') THEN
          ALTER TABLE "consultation_sales"
            ADD CONSTRAINT "FK_consultation_sales_appointment"
            FOREIGN KEY ("appointmentId") REFERENCES "appointments"("id") ON DELETE RESTRICT;
        END IF;
      END $$;
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "consultation_sales"`);
  }
}
