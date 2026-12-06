import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T060 (data-model.md §7) — verified reviews.
 *
 * `customer_reviews` gains a doctor rating, the doctor and branch of the visit, the ZiyaraBooking
 * patient who wrote it, a publication status with its moderation trail, a report counter and the
 * automated content-check flags. `review_reports` records one report per clinic staff member.
 *
 * Existing rows were never public (the public pages showed no ratings), so they become `HIDDEN`:
 * the `status` column is added with that default, which only the existing rows take, and the
 * default then becomes `PUBLISHED` for new ones. Their doctor and branch are copied from the
 * appointment.
 *
 * Additive and idempotent; `down()` drops `review_reports` and the new columns.
 */
export class ReviewsVerification1730190900000 implements MigrationInterface {
  name = 'ReviewsVerification1730190900000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "customer_reviews"
        ADD COLUMN IF NOT EXISTS "doctor_rating" smallint,
        ADD COLUMN IF NOT EXISTS "staffId" uuid,
        ADD COLUMN IF NOT EXISTS "branchId" uuid,
        ADD COLUMN IF NOT EXISTS "patient_id" uuid,
        ADD COLUMN IF NOT EXISTS "status" varchar(20) NOT NULL DEFAULT 'HIDDEN',
        ADD COLUMN IF NOT EXISTS "published_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "moderated_by" uuid,
        ADD COLUMN IF NOT EXISTS "moderation_reason" text,
        ADD COLUMN IF NOT EXISTS "report_count" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "check_flags" jsonb,
        ADD COLUMN IF NOT EXISTS "updated_at" timestamptz NOT NULL DEFAULT now()
    `);
    await q.query(
      `ALTER TABLE "customer_reviews" ALTER COLUMN "status" SET DEFAULT 'PUBLISHED'`,
    );

    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_customer_reviews_status') THEN
          ALTER TABLE "customer_reviews" ADD CONSTRAINT "CHK_customer_reviews_status"
            CHECK ("status" IN ('PUBLISHED', 'PENDING_CHECK', 'HIDDEN', 'REMOVED_BY_PATIENT'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_customer_reviews_doctor_rating') THEN
          ALTER TABLE "customer_reviews" ADD CONSTRAINT "CHK_customer_reviews_doctor_rating"
            CHECK ("doctor_rating" IS NULL OR "doctor_rating" BETWEEN 1 AND 5);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_customer_reviews_staff') THEN
          ALTER TABLE "customer_reviews" ADD CONSTRAINT "FK_customer_reviews_staff"
            FOREIGN KEY ("staffId") REFERENCES "staff_profiles" ("id") ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_customer_reviews_branch') THEN
          ALTER TABLE "customer_reviews" ADD CONSTRAINT "FK_customer_reviews_branch"
            FOREIGN KEY ("branchId") REFERENCES "branches" ("id") ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_customer_reviews_patient') THEN
          ALTER TABLE "customer_reviews" ADD CONSTRAINT "FK_customer_reviews_patient"
            FOREIGN KEY ("patient_id") REFERENCES "patients" ("id") ON DELETE SET NULL;
        END IF;
      END $$
    `);

    // The doctor and branch of each existing review's visit.
    await q.query(`
      UPDATE "customer_reviews" r
         SET "staffId" = a."staffId", "branchId" = a."branchId"
        FROM "appointments" a
       WHERE a."id" = r."appointment_id" AND r."staffId" IS NULL AND r."branchId" IS NULL
    `);

    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_customer_reviews_tenant_status" ON "customer_reviews" ("tenantId", "status", "created_at" DESC)`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_customer_reviews_staff_status" ON "customer_reviews" ("staffId", "status")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_customer_reviews_patient" ON "customer_reviews" ("patient_id", "created_at" DESC) WHERE "patient_id" IS NOT NULL`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "review_reports" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "review_id" uuid NOT NULL,
        "tenantId" uuid NOT NULL,
        "reported_by" uuid NOT NULL,
        "reason" varchar(32) NOT NULL,
        "note" text,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_review_reports" PRIMARY KEY ("id"),
        CONSTRAINT "FK_review_reports_review" FOREIGN KEY ("review_id")
          REFERENCES "customer_reviews" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_review_reports_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_review_reports_user" FOREIGN KEY ("reported_by")
          REFERENCES "users" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_review_reports_reason"
          CHECK ("reason" IN ('FAKE', 'OFFENSIVE', 'PRIVACY', 'OTHER')),
        CONSTRAINT "UQ_review_reports_review_user" UNIQUE ("review_id", "reported_by")
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "review_reports"`);
    await q.query(`DROP INDEX IF EXISTS "IDX_customer_reviews_patient"`);
    await q.query(`DROP INDEX IF EXISTS "IDX_customer_reviews_staff_status"`);
    await q.query(`DROP INDEX IF EXISTS "IDX_customer_reviews_tenant_status"`);
    await q.query(`
      ALTER TABLE "customer_reviews"
        DROP CONSTRAINT IF EXISTS "FK_customer_reviews_patient",
        DROP CONSTRAINT IF EXISTS "FK_customer_reviews_branch",
        DROP CONSTRAINT IF EXISTS "FK_customer_reviews_staff",
        DROP CONSTRAINT IF EXISTS "CHK_customer_reviews_doctor_rating",
        DROP CONSTRAINT IF EXISTS "CHK_customer_reviews_status",
        DROP COLUMN IF EXISTS "updated_at",
        DROP COLUMN IF EXISTS "check_flags",
        DROP COLUMN IF EXISTS "report_count",
        DROP COLUMN IF EXISTS "moderation_reason",
        DROP COLUMN IF EXISTS "moderated_by",
        DROP COLUMN IF EXISTS "published_at",
        DROP COLUMN IF EXISTS "status",
        DROP COLUMN IF EXISTS "patient_id",
        DROP COLUMN IF EXISTS "branchId",
        DROP COLUMN IF EXISTS "staffId",
        DROP COLUMN IF EXISTS "doctor_rating"
    `);
  }
}
