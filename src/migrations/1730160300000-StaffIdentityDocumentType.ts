import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Staff identity documents were a single free-text `national_id` (varchar 50),
 * so a passport and a Saudi ID could not be told apart and neither was
 * validated. This adds the document TYPE next to the number.
 *
 * Backward compatible and non-destructive:
 *  - `national_id_type` is NULLABLE and every existing row stays NULL: a NULL
 *    type means "legacy, unclassified" and its number is left exactly as stored.
 *    Nothing is inferred, rewritten or deleted.
 *  - The CHECK only constrains rows that HAVE a type, and no row has one yet, so
 *    it cannot fail on existing data (it is added VALID, not NOT VALID).
 *  - Rows with a number but no type are reported (not changed) so an operator
 *    can review them: see the NOTICE below.
 *
 * Rules mirror `common/validators/identity-document.ts`:
 *   NATIONAL_ID ^1\d{9}$   IQAMA ^2\d{9}$   PASSPORT ^[A-Z0-9]{5,20}$
 */
export class StaffIdentityDocumentType1730160300000 implements MigrationInterface {
  name = 'StaffIdentityDocumentType1730160300000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "national_id_type" varchar(20) NULL`,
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
    const [{ n }] = await q.query(
      `SELECT count(*)::int AS n FROM "staff_profiles"
        WHERE "national_id" IS NOT NULL AND "national_id" !~ '^[12][0-9]{9}$'`,
    );
    if (n > 0) {
      // Informational only — these rows keep working; they are simply unclassified.
      console.warn(
        `[StaffIdentityDocumentType] ${n} staff_profiles row(s) hold a national_id that is not a 10-digit Saudi ID/iqama. They are left unchanged with a NULL type (legacy).`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "staff_profiles" DROP CONSTRAINT IF EXISTS "CHK_staff_profiles_identity_document"`,
    );
    await q.query(`ALTER TABLE "staff_profiles" DROP COLUMN IF EXISTS "national_id_type"`);
  }
}
