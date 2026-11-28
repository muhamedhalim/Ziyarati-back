import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T033 — tenant payers, practitioner identities and code mappings (data-model B3–B5).
 * Each row has a non-null tenant FK. Rows that point at a provider profile use the tenant-matched composite FK,
 * so a cross-tenant reference is refused by the database. A practitioner identity refers to the existing
 * StaffProfile by id only (no foreign key: staff history must survive), and a code mapping refers to a
 * service by id only for the same reason; the services of T047 and T054 validate the tenant match. Claim
 * types use internal values (PROFESSIONAL, DENTAL, VISION); the NPHIES literal is PENDING OQ-TRM-03 and is
 * mapped only when the contract is frozen.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesTenantConfig1730186600000 implements MigrationInterface {
  name = 'NphiesTenantConfig1730186600000';

  private static readonly TABLES = [
    'nphies_tenant_payers',
    'nphies_practitioner_identities',
    'nphies_code_mappings',
  ] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_tenant_payers" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "payer_id" uuid NOT NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "contract_reference" varchar(255),
        "code_mapping_validated_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_tenant_payers" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_tenant_payers_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_tenant_payers_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_tenant_payers_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_tenant_payers_profile_payer" ON "nphies_tenant_payers" ("provider_profile_id", "payer_id")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_practitioner_identities" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "staff_profile_id" uuid NOT NULL,
        "practitioner_licence_system" varchar(255),
        "practitioner_licence_value" varchar(120),
        "specialty_code_id" uuid,
        "registration_evidence_ref" varchar(255),
        "registration_reviewed_by_user_id" uuid,
        "registration_reviewed_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_practitioner_identities" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_practitioner_identities_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_practitioner_identities_specialty_code" FOREIGN KEY ("specialty_code_id") REFERENCES "nphies_codes"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_practitioner_identities_staff" ON "nphies_practitioner_identities" ("tenantId", "staff_profile_id")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_code_mappings" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "service_id" uuid NOT NULL,
        "code_id" uuid NOT NULL,
        "claim_type" varchar(16) NOT NULL,
        "internal_code" varchar(120),
        "valid_from" date,
        "valid_to" date,
        "validated_with_payer_ids" uuid[] NOT NULL DEFAULT '{}',
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_code_mappings" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_code_mappings_claim_type" CHECK ("claim_type" IN ('PROFESSIONAL','DENTAL','VISION')),
        CONSTRAINT "FK_nphies_code_mappings_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_code_mappings_code" FOREIGN KEY ("code_id") REFERENCES "nphies_codes"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_code_mappings_service_type_code" ON "nphies_code_mappings" ("tenantId", "service_id", "claim_type", "code_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_code_mappings_service" ON "nphies_code_mappings" ("tenantId", "service_id")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesTenantConfig1730186600000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesTenantConfig: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_code_mappings"');
    await q.query('DROP TABLE IF EXISTS "nphies_practitioner_identities"');
    await q.query('DROP TABLE IF EXISTS "nphies_tenant_payers"');
  }
}
