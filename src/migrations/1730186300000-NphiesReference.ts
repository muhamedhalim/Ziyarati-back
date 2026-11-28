import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T030 — platform reference data (data-model A1, A2). NO tenant column: these
 * are platform-managed lists (payer registry, versioned code systems and codes). The structure only;
 * the official content is imported by T048/T049 and T051/T052, never seeded from memory.
 * Writes are platform-only (enforced by the services that arrive in T048 and T051).
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesReference1730186300000 implements MigrationInterface {
  name = 'NphiesReference1730186300000';

  private static readonly TABLES = [
    'nphies_payers',
    'nphies_code_systems',
    'nphies_codes',
  ] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_payers" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "environment" varchar(16) NOT NULL,
        "licence_system" varchar(255) NOT NULL,
        "licence_value" varchar(120) NOT NULL,
        "name_en" varchar(255) NOT NULL,
        "name_ar" varchar(255),
        "kind" varchar(3) NOT NULL,
        "parent_payer_id" uuid,
        "is_active" boolean NOT NULL DEFAULT true,
        "source_list_version" varchar(120),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_payers" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_payers_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_payers_kind" CHECK ("kind" IN ('HIC','TPA')),
        CONSTRAINT "FK_nphies_payers_parent_payer" FOREIGN KEY ("parent_payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_payers_licence" ON "nphies_payers" ("environment", "licence_system", "licence_value")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_code_systems" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "uri" varchar(255) NOT NULL,
        "version" varchar(64) NOT NULL,
        "title" varchar(255),
        "imported_at" timestamptz NOT NULL DEFAULT now(),
        "source_hash" char(64),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_code_systems" PRIMARY KEY ("id")
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_code_systems_uri_version" ON "nphies_code_systems" ("uri", "version")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_codes" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "code_system_id" uuid NOT NULL,
        "code" varchar(120) NOT NULL,
        "display_en" text,
        "display_ar" text,
        "is_active" boolean NOT NULL DEFAULT true,
        "valid_from" date,
        "valid_to" date,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_codes" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_codes_code_system" FOREIGN KEY ("code_system_id") REFERENCES "nphies_code_systems"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_codes_system_code" ON "nphies_codes" ("code_system_id", "code")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesReference1730186300000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesReference: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_codes"');
    await q.query('DROP TABLE IF EXISTS "nphies_code_systems"');
    await q.query('DROP TABLE IF EXISTS "nphies_payers"');
  }
}
