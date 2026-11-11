import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F-20 / R2-3: make `staff_profiles.national_id` able to hold an encrypted envelope.
 *
 * Only the column type changes: varchar(50) -> text (an `enc:v2:` envelope is longer than 50
 * characters). In PostgreSQL widening varchar(n) to text rewrites nothing and keeps every value, so
 * this is safe on a populated table and fast. No value is encrypted by this migration; encryption
 * is switched on by FIELD_ENCRYPTION_MODE=on and existing rows by
 * `field-encryption-run backfill --target staff --apply`. Idempotent.
 *
 * Rollback: `down()` REFUSES while any value is still encrypted (narrowing would truncate it).
 * Run `field-encryption-run decrypt-all --target staff --apply` first. After that it narrows back
 * only if every value fits 50 characters, otherwise the column is left as text.
 */
export class StaffNationalIdEncryption1730172000000 implements MigrationInterface {
  name = 'StaffNationalIdEncryption1730172000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "staff_profiles" ALTER COLUMN "national_id" TYPE text`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [row] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM "staff_profiles" WHERE "national_id" LIKE 'enc:v2:%'`,
    )) as [{ c: number }];
    if (Number(row?.c) > 0) {
      throw new Error(
        `${StaffNationalIdEncryption1730172000000.name}: ${row.c} staff identifier(s) are encrypted. ` +
          'Decrypt them first (field-encryption-run decrypt-all --target staff --apply) or the data would be lost. Nothing was changed.',
      );
    }
    const [long] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM "staff_profiles" WHERE char_length("national_id") > 50`,
    )) as [{ c: number }];
    if (Number(long?.c) > 0) return; // would truncate: keep text
    await q.query(
      `ALTER TABLE "staff_profiles" ALTER COLUMN "national_id" TYPE character varying(50)`,
    );
  }
}
