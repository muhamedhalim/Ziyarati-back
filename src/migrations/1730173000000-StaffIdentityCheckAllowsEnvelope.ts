import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * F-20 / R2-3 follow-up (found 2026-11-11 when the staff backfill hit it in production).
 *
 * `CHK_staff_profiles_identity_document` (1730160300000) validates the PLAINTEXT format of
 * `national_id` per `national_id_type`. Once FIELD_ENCRYPTION_MODE=on the column holds an
 * `enc:v2:` envelope, which that CHECK rejects, so encrypting or writing a typed staff
 * identifier failed with 23514.
 *
 * The same format rules are enforced before encryption by `common/validators/identity-document.ts`
 * (DTO layer), the only place the plaintext exists. This migration keeps the original rules for
 * plaintext and additionally accepts an envelope. It only widens the constraint: every row that
 * satisfied the old one satisfies the new one, so it is added VALID and cannot fail on existing data.
 *
 * Rollback: refuses while any envelope is stored (the old CHECK would reject it).
 */
export class StaffIdentityCheckAllowsEnvelope1730173000000 implements MigrationInterface {
  name = 'StaffIdentityCheckAllowsEnvelope1730173000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "staff_profiles" DROP CONSTRAINT IF EXISTS "CHK_staff_profiles_identity_document"`,
    );
    await q.query(
      `ALTER TABLE "staff_profiles" ADD CONSTRAINT "CHK_staff_profiles_identity_document"
         CHECK (
           "national_id_type" IS NULL
           OR (
             "national_id" IS NOT NULL AND (
               "national_id" LIKE 'enc:v2:%'
               OR ("national_id_type" = 'NATIONAL_ID' AND "national_id" ~ '^1[0-9]{9}$')
               OR ("national_id_type" = 'IQAMA' AND "national_id" ~ '^2[0-9]{9}$')
               OR ("national_id_type" = 'PASSPORT' AND "national_id" ~ '^[A-Z0-9]{5,20}$')
             )
           )
         )`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [row] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM "staff_profiles" WHERE "national_id" LIKE 'enc:v2:%'`,
    )) as [{ c: number }];
    if (Number(row?.c) > 0) {
      throw new Error(
        `${StaffIdentityCheckAllowsEnvelope1730173000000.name}: ${row.c} staff identifier(s) are encrypted. ` +
          'Decrypt them first (field-encryption-run decrypt-all --target staff --apply). Nothing was changed.',
      );
    }
    await q.query(
      `ALTER TABLE "staff_profiles" DROP CONSTRAINT IF EXISTS "CHK_staff_profiles_identity_document"`,
    );
    await q.query(
      `ALTER TABLE "staff_profiles" ADD CONSTRAINT "CHK_staff_profiles_identity_document"
         CHECK (
           "national_id_type" IS NULL
           OR (
             "national_id" IS NOT NULL AND (
               ("national_id_type" = 'NATIONAL_ID' AND "national_id" ~ '^1[0-9]{9}$')
               OR ("national_id_type" = 'IQAMA' AND "national_id" ~ '^2[0-9]{9}$')
               OR ("national_id_type" = 'PASSPORT' AND "national_id" ~ '^[A-Z0-9]{5,20}$')
             )
           )
         )`,
    );
  }
}
