import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T032 — provider credentials (data-model B2).
 * Holds an encrypted certificate chain and private key (`enc:v1`, ENC-CRED), plus public metadata. States:
 * PENDING, ACTIVE, RETIRED, REVOKED. A partial unique index allows one ACTIVE credential per profile.
 * The credential's environment must equal its profile's environment: a trigger refuses a mismatch. A
 * REVOKED credential cannot keep key material (CHECK), because revocation wipes it at once (R-24). The
 * columns never reach an API response and never appear in a log; the services of Phase 2 enforce that.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesProviderCredential1730186500000 implements MigrationInterface {
  name = 'NphiesProviderCredential1730186500000';

  private static readonly TABLES = ['nphies_provider_credentials'] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_provider_credentials" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "environment" varchar(16) NOT NULL,
        "state" varchar(16) NOT NULL DEFAULT 'PENDING',
        "certificate_chain_enc" text,
        "private_key_enc" text,
        "subject" varchar(500),
        "issuer" varchar(500),
        "serial_number" varchar(120),
        "fingerprint_sha256" char(64),
        "not_before" timestamptz,
        "not_after" timestamptz,
        "uploaded_by_user_id" uuid,
        "activated_by_user_id" uuid,
        "activated_at" timestamptz,
        "retired_at" timestamptz,
        "revoked_by_user_id" uuid,
        "revoked_at" timestamptz,
        "revocation_reason" varchar(64),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_provider_credentials" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_provider_credentials_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_provider_credentials_state" CHECK ("state" IN ('PENDING','ACTIVE','RETIRED','REVOKED')),
        CONSTRAINT "CHK_nphies_provider_credentials_encrypted" CHECK (("private_key_enc" IS NULL OR "private_key_enc" LIKE 'enc:v1:%') AND ("certificate_chain_enc" IS NULL OR "certificate_chain_enc" LIKE 'enc:v1:%')),
        CONSTRAINT "CHK_nphies_provider_credentials_revoked_wiped" CHECK ("state" <> 'REVOKED' OR ("private_key_enc" IS NULL AND "certificate_chain_enc" IS NULL)),
        CONSTRAINT "FK_nphies_provider_credentials_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_provider_credentials_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_provider_credentials_one_active" ON "nphies_provider_credentials" ("provider_profile_id") WHERE "state" = 'ACTIVE'`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_provider_credentials_expiry" ON "nphies_provider_credentials" ("tenantId", "not_after")`,
    );
    await q.query(`CREATE OR REPLACE FUNCTION nphies_credential_env_matches_profile() RETURNS trigger AS $fn$
        BEGIN
          IF NEW."environment" IS DISTINCT FROM (
            SELECT p."environment" FROM "nphies_provider_profiles" p WHERE p."id" = NEW."provider_profile_id"
          ) THEN
            RAISE EXCEPTION 'NPHIES credential environment must equal its provider profile environment'
              USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $fn$ LANGUAGE plpgsql`);
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_provider_credentials_env" ON "nphies_provider_credentials"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_nphies_provider_credentials_env" BEFORE INSERT OR UPDATE OF "environment", "provider_profile_id" ON "nphies_provider_credentials" FOR EACH ROW EXECUTE FUNCTION nphies_credential_env_matches_profile()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesProviderCredential1730186500000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesProviderCredential: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_provider_credentials"');
    await q.query(
      'DROP FUNCTION IF EXISTS nphies_credential_env_matches_profile()',
    );
  }
}
