import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F-20 / F-204: schema for encrypting patient identifiers.
 *
 *  - `data_encryption_keys`: the wrapped DEKs (one ACTIVE per purpose).
 *  - `customers.national_id` widens from varchar(50) to text (an envelope is longer).
 *  - `customers.national_id_bidx`: HMAC blind index for exact-match lookup and uniqueness.
 *  - a new partial unique index on (tenant, blind index) replaces the plaintext one, which is DROPPED
 *    in a later migration once the backfill has run (random ciphertext makes it useless on its own,
 *    and it keeps guarding not-yet-encrypted rows meanwhile).
 *
 * Additive and idempotent. Encryption stays OFF until FIELD_ENCRYPTION_MODE=on, so applying this
 * migration changes no stored value.
 */
export class FieldEncryption1730170200000 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "data_encryption_keys" (
        "id" uuid NOT NULL,
        "purpose" varchar(40) NOT NULL,
        "wrapped_key" text NOT NULL,
        "kek_id" varchar(255) NOT NULL,
        "status" varchar(12) NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "retired_at" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_data_encryption_keys" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_data_encryption_keys_status" CHECK ("status" IN ('ACTIVE', 'RETIRED'))
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_data_encryption_keys_active" ON "data_encryption_keys" ("purpose") WHERE "status" = 'ACTIVE'`,
    );
    await q.query(
      `ALTER TABLE "customers" ALTER COLUMN "national_id" TYPE text`,
    );
    await q.query(
      `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "national_id_bidx" varchar(80)`,
    );
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_customers_tenant_national_id_bidx"
        ON "customers" ("tenantId", "national_id_bidx")
        WHERE "national_id_bidx" IS NOT NULL AND "deleted_at" IS NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    const [row] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM "customers" WHERE "national_id" LIKE 'enc:v2:%'`,
    )) as [{ c: number }];
    if (Number(row?.c) > 0) {
      throw new Error(
        `${FieldEncryption1730170200000.name}: ${row.c} customer identifier(s) are encrypted. ` +
          'Decrypt them first (field-encryption-run decrypt-all) or the data would be lost. Nothing was changed.',
      );
    }
    await q.query(
      `DROP INDEX IF EXISTS "UQ_customers_tenant_national_id_bidx"`,
    );
    await q.query(
      `ALTER TABLE "customers" DROP COLUMN IF EXISTS "national_id_bidx"`,
    );
    await q.query(`DROP TABLE IF EXISTS "data_encryption_keys"`);
    // national_id stays text: narrowing it back could truncate data.
  }
}
