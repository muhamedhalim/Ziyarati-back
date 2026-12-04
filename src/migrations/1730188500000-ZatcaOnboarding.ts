import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 021 (ZATCA e-invoicing), phase 4 — onboarding a clinic at the provider: one Wafeq Connected
 * Account per environment, and the ZATCA devices registered under it (one live device per branch,
 * plus an optional clinic-wide default).
 *
 * The composite foreign keys make "this clinic's device, on this clinic's account, in the same
 * environment" a database fact. No OTP, key or provider response body has a column.
 *
 * Permissions (`zatca.read` / `zatca.manage`) were seeded by `TaxInvoicing`.
 */
export class ZatcaOnboarding1730188500000 implements MigrationInterface {
  name = 'ZatcaOnboarding1730188500000';

  public async up(q: QueryRunner): Promise<void> {
    // Which Wafeq environment a clinic may use. Only an operator changes it.
    await q.query(`
      ALTER TABLE "tenant_tax_profiles"
        ADD "zatca_stage" character varying(12) NOT NULL DEFAULT 'OFF',
        ADD "zatca_stage_changed_at" TIMESTAMP WITH TIME ZONE`);
    await q.query(`
      ALTER TABLE "tenant_tax_profiles" ADD CONSTRAINT "CK_tax_profiles_zatca_stage"
        CHECK ("zatca_stage" IN ('OFF', 'SIMULATION', 'PRODUCTION'))`);

    // The target of the devices' (branch, tenant) foreign key.
    await q.query(
      `ALTER TABLE "branches" ADD CONSTRAINT "UQ_branches_id_tenant" UNIQUE ("id", "tenantId")`,
    );

    await q.query(`
      CREATE TABLE "zatca_connected_accounts" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "environment" character varying(10) NOT NULL,
        "status" character varying(16) NOT NULL,
        "vat_number" character varying(15) NOT NULL,
        "wafeq_account_id" character varying(80),
        "failure_code" character varying(64),
        "attempt_started_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "reporting_started_at" TIMESTAMP WITH TIME ZONE,
        "last_synced_at" TIMESTAMP WITH TIME ZONE,
        "created_by_user_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_zatca_connected_accounts" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_zatca_accounts_id_tenant_env" UNIQUE ("id", "tenantId", "environment"),
        CONSTRAINT "FK_zatca_accounts_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "CK_zatca_accounts_environment"
          CHECK ("environment" IN ('simulation', 'production')),
        CONSTRAINT "CK_zatca_accounts_status"
          CHECK ("status" IN ('CREATING', 'ACTIVE', 'FAILED', 'ARCHIVED', 'NEEDS_REVIEW')),
        CONSTRAINT "CK_zatca_accounts_active_has_id"
          CHECK ("status" <> 'ACTIVE' OR "wafeq_account_id" IS NOT NULL)
      )`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_zatca_accounts_current" ON "zatca_connected_accounts" ("tenantId", "environment") WHERE "status" <> 'ARCHIVED'`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_zatca_accounts_provider_id" ON "zatca_connected_accounts" ("environment", "wafeq_account_id") WHERE "status" <> 'ARCHIVED'`,
    );

    await q.query(`
      CREATE TABLE "zatca_devices" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "connected_account_id" uuid NOT NULL,
        "environment" character varying(10) NOT NULL,
        "branch_id" uuid,
        "branch_label" character varying(64),
        "common_name" character varying(64) NOT NULL,
        "wafeq_device_id" character varying(80),
        "status" character varying(16) NOT NULL,
        "failure_code" character varying(64),
        "attempt_started_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "registered_at" TIMESTAMP WITH TIME ZONE,
        "renewed_at" TIMESTAMP WITH TIME ZONE,
        "revoked_at" TIMESTAMP WITH TIME ZONE,
        "revoked_by" uuid,
        "revoke_reason" character varying(255),
        "created_by_user_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_zatca_devices" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_zatca_devices_id_tenant" UNIQUE ("id", "tenantId"),
        CONSTRAINT "UQ_zatca_devices_common_name" UNIQUE ("environment", "common_name"),
        CONSTRAINT "FK_zatca_devices_account"
          FOREIGN KEY ("connected_account_id", "tenantId", "environment")
          REFERENCES "zatca_connected_accounts"("id", "tenantId", "environment") ON DELETE CASCADE,
        CONSTRAINT "FK_zatca_devices_branch" FOREIGN KEY ("branch_id", "tenantId")
          REFERENCES "branches"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "CK_zatca_devices_status"
          CHECK ("status" IN ('REGISTERING', 'ACTIVE', 'FAILED', 'UNKNOWN', 'REVOKED')),
        CONSTRAINT "CK_zatca_devices_active_has_id"
          CHECK ("status" <> 'ACTIVE' OR "wafeq_device_id" IS NOT NULL)
      )`);
    // One live device per branch (and one live default) per environment.
    await q.query(`
      CREATE UNIQUE INDEX "UQ_zatca_devices_live" ON "zatca_devices"
        ("tenantId", "environment", COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid))
        WHERE "status" IN ('REGISTERING', 'ACTIVE', 'UNKNOWN')`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_zatca_devices_provider_id" ON "zatca_devices" ("environment", "wafeq_device_id") WHERE "wafeq_device_id" IS NOT NULL`,
    );
    await q.query(
      `CREATE INDEX "IDX_zatca_devices_tenant" ON "zatca_devices" ("tenantId", "created_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "zatca_devices"`);
    await q.query(`DROP TABLE "zatca_connected_accounts"`);
    await q.query(
      `ALTER TABLE "branches" DROP CONSTRAINT "UQ_branches_id_tenant"`,
    );
    await q.query(`
      ALTER TABLE "tenant_tax_profiles"
        DROP CONSTRAINT "CK_tax_profiles_zatca_stage",
        DROP COLUMN "zatca_stage",
        DROP COLUMN "zatca_stage_changed_at"`);
  }
}
