import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T031 — the provider profile (data-model B1).
 * One row per tenant, environment and (optionally) branch. `production_enabled` defaults to false and is
 * set only by an audited platform action. The licence fields support a tenant-level or a branch-level
 * licence: which one NPHIES requires is OQ-PRV-01, and the schema does not depend on the answer. The
 * unique (id, tenantId) key lets child tables reference a profile with a tenant-matched composite FK, so a
 * row can never point at another tenant's profile.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesProviderProfile1730186400000 implements MigrationInterface {
  name = 'NphiesProviderProfile1730186400000';

  private static readonly TABLES = ['nphies_provider_profiles'] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_provider_profiles" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid,
        "environment" varchar(16) NOT NULL,
        "licence_system" varchar(255) NOT NULL,
        "licence_value" varchar(120) NOT NULL,
        "provider_type" varchar(64),
        "display_name" varchar(255) NOT NULL,
        "claim_identifier_system" varchar(255),
        "episode_identifier_system" varchar(255),
        "invoice_identifier_system" varchar(255),
        "status" varchar(24) NOT NULL DEFAULT 'DRAFT',
        "production_enabled" boolean NOT NULL DEFAULT false,
        "activation_evidence" jsonb NOT NULL DEFAULT '{}',
        "licence_issuing_authority" varchar(255),
        "licence_facility_name" varchar(255),
        "licence_valid_from" date,
        "licence_valid_until" date,
        "licence_verified_at" timestamptz,
        "licence_verified_by_user_id" uuid,
        "licence_verification_ref" varchar(255),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_provider_profiles" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_provider_profiles_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_provider_profiles_status" CHECK ("status" IN ('DRAFT','REGISTERED','OBA_CERTIFIED','ACTIVATION_PENDING','ACTIVE','SUSPENDED')),
        CONSTRAINT "FK_nphies_provider_profiles_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_provider_profiles_branch" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_provider_profiles_id_tenant" ON "nphies_provider_profiles" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_provider_profiles_tenant_env" ON "nphies_provider_profiles" ("tenantId", "environment") WHERE "branchId" IS NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_provider_profiles_tenant_env_branch" ON "nphies_provider_profiles" ("tenantId", "environment", "branchId") WHERE "branchId" IS NOT NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_provider_profiles_licence" ON "nphies_provider_profiles" ("environment", "licence_system", "licence_value")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesProviderProfile1730186400000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesProviderProfile: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_provider_profiles"');
  }
}
