import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T020 (data-model.md §1) — repurposes the unused global `patients` table as the
 * phone-first ZiyaraBooking patient account.
 *
 *  - `email` and `password_hash` become nullable (patients sign in with phone + OTP; no passwords).
 *    The global unique index on `email` becomes a partial unique index on `lower(email)` for live
 *    rows that have one.
 *  - New: `phone_e164` (the sign-in identifier; one live account per number, partial unique),
 *    `phone_verified_at`, `date_of_birth`, `gender`, `nationality_code`, `national_id` (field-
 *    encrypted envelope), `national_id_type`, `national_id_bidx` (blind index), `preferred_locale`,
 *    `status`.
 *
 * The table had no write route since BEO-001, so it is expected to be empty. Rows that do exist
 * are kept untouched (their `phone_e164` stays NULL, so they simply cannot sign in) and counted in
 * a NOTICE; nothing is deleted or rewritten. `users` and every staff table are untouched.
 *
 * Additive and idempotent. `down()` drops what this added and restores the original unique email
 * index; it restores NOT NULL on `email` / `password_hash` only when no row would violate it.
 */
export class PatientAccountPhoneIdentity1730190200000 implements MigrationInterface {
  name = 'PatientAccountPhoneIdentity1730190200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$
      DECLARE n integer;
      BEGIN
        SELECT count(*) INTO n FROM "patients";
        IF n > 0 THEN
          RAISE NOTICE 'PatientAccountPhoneIdentity: % pre-existing patients row(s) kept as they are (no phone_e164; cannot sign in)', n;
        END IF;
      END $$;
    `);

    await q.query(`ALTER TABLE "patients" ALTER COLUMN "email" DROP NOT NULL`);
    await q.query(
      `ALTER TABLE "patients" ALTER COLUMN "password_hash" DROP NOT NULL`,
    );
    await q.query(`DROP INDEX IF EXISTS "IDX_64e2031265399f5690b0beba6a"`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_patients_email_live"
         ON "patients" (lower("email"))
         WHERE "email" IS NOT NULL AND "deleted_at" IS NULL`,
    );

    await q.query(`
      ALTER TABLE "patients"
        ADD COLUMN IF NOT EXISTS "phone_e164" varchar(16),
        ADD COLUMN IF NOT EXISTS "phone_verified_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "date_of_birth" date,
        ADD COLUMN IF NOT EXISTS "gender" varchar(16),
        ADD COLUMN IF NOT EXISTS "nationality_code" char(2),
        ADD COLUMN IF NOT EXISTS "national_id" text,
        ADD COLUMN IF NOT EXISTS "national_id_type" varchar(16),
        ADD COLUMN IF NOT EXISTS "national_id_bidx" varchar(80),
        ADD COLUMN IF NOT EXISTS "preferred_locale" varchar(8),
        ADD COLUMN IF NOT EXISTS "status" varchar(16) NOT NULL DEFAULT 'ACTIVE'
    `);

    const checks: Array<[string, string]> = [
      [
        'CHK_patients_phone_e164',
        `"phone_e164" IS NULL OR "phone_e164" ~ '^\\+[1-9][0-9]{6,14}$'`,
      ],
      ['CHK_patients_status', `"status" IN ('ACTIVE', 'DEACTIVATED')`],
      [
        'CHK_patients_national_id_type',
        `"national_id_type" IS NULL OR "national_id_type" IN ('NATIONAL_ID', 'IQAMA', 'PASSPORT')`,
      ],
      [
        'CHK_patients_nationality_code',
        `"nationality_code" IS NULL OR "nationality_code" ~ '^[A-Z]{2}$'`,
      ],
      [
        'CHK_patients_preferred_locale',
        `"preferred_locale" IS NULL OR "preferred_locale" IN ('ar', 'en')`,
      ],
    ];
    for (const [name, expr] of checks) {
      await q.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN
            ALTER TABLE "patients" ADD CONSTRAINT "${name}" CHECK (${expr});
          END IF;
        END $$;
      `);
    }

    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_patients_phone_e164_live"
         ON "patients" ("phone_e164")
         WHERE "phone_e164" IS NOT NULL AND "deleted_at" IS NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patients_national_id_bidx"
         ON "patients" ("national_id_bidx")
         WHERE "national_id_bidx" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "IDX_patients_national_id_bidx"`);
    await q.query(`DROP INDEX IF EXISTS "UQ_patients_phone_e164_live"`);
    for (const name of [
      'CHK_patients_phone_e164',
      'CHK_patients_status',
      'CHK_patients_national_id_type',
      'CHK_patients_nationality_code',
      'CHK_patients_preferred_locale',
    ]) {
      await q.query(
        `ALTER TABLE "patients" DROP CONSTRAINT IF EXISTS "${name}"`,
      );
    }
    await q.query(`
      ALTER TABLE "patients"
        DROP COLUMN IF EXISTS "status",
        DROP COLUMN IF EXISTS "preferred_locale",
        DROP COLUMN IF EXISTS "national_id_bidx",
        DROP COLUMN IF EXISTS "national_id_type",
        DROP COLUMN IF EXISTS "national_id",
        DROP COLUMN IF EXISTS "nationality_code",
        DROP COLUMN IF EXISTS "gender",
        DROP COLUMN IF EXISTS "date_of_birth",
        DROP COLUMN IF EXISTS "phone_verified_at",
        DROP COLUMN IF EXISTS "phone_e164"
    `);
    await q.query(`DROP INDEX IF EXISTS "UQ_patients_email_live"`);
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM "patients" WHERE "email" IS NULL) THEN
          ALTER TABLE "patients" ALTER COLUMN "email" SET NOT NULL;
          IF NOT EXISTS (
            SELECT 1 FROM "patients" GROUP BY "email" HAVING count(*) > 1
          ) THEN
            CREATE UNIQUE INDEX IF NOT EXISTS "IDX_64e2031265399f5690b0beba6a" ON "patients" ("email");
          END IF;
        ELSE
          RAISE NOTICE 'PatientAccountPhoneIdentity down: phone-only accounts exist; email stays nullable';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM "patients" WHERE "password_hash" IS NULL) THEN
          ALTER TABLE "patients" ALTER COLUMN "password_hash" SET NOT NULL;
        END IF;
      END $$;
    `);
  }
}
