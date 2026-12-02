import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Free-text job title → professional grade, for the backfill. Order matters:
 * "consultant" is tested first, so "استشاري / أخصائي ..." becomes CONSULTANT.
 * The Arabic classes absorb the usual spelling variants (hamza on/under the
 * alef or missing, final ى for ي, أخصائي and اختصاصي).
 */
export const PROFESSIONAL_TITLE_CASE_SQL = `CASE
  WHEN sp."title" ~* 'consultant' OR sp."title" ~ '[اإأ]ستشار' THEN 'CONSULTANT'
  WHEN sp."title" ~* 'specialist' OR sp."title" ~ '[اإأ]خت?صا[ئص]' THEN 'SPECIALIST'
  ELSE 'PHYSICIAN'
END`;

/** Live profiles of `doctor` accounts that have not been graded yet. */
const DOCTOR_PROFILE_PREDICATE_SQL = `sp."deleted_at" IS NULL
  AND sp."tenantId" IS NOT NULL
  AND sp."is_medical_provider" = false
  AND EXISTS (
    SELECT 1 FROM "user_roles" ur
      JOIN "roles" r ON r."id" = ur."roleId"
     WHERE ur."userId" = sp."user_id" AND r."slug" = 'doctor'
  )`;

/**
 * Medical provider profile: a professional identity on `staff_profiles` that is
 * independent of the account role, and provider ↔ classification links.
 *
 *  - `is_medical_provider` + `professional_title` (CHECK: a provider has a title);
 *  - `staff_service_categories`, whose staff and category FKs are COMPOSITE on
 *    `(id, tenantId)`, so the database refuses a link across two clinics;
 *  - backfill: every live profile whose account holds the `doctor` role becomes
 *    a provider, graded from its old job title (default PHYSICIAN);
 *  - backfill: links derived from the services already assigned to those
 *    providers (explicit configuration, not a guess from the role);
 *  - the legacy free-text `staff_profiles.title` is no longer mapped by any
 *    entity but is deliberately LEFT in place (expand/contract): this migration
 *    runs before the rollout, while the previous image still selects it, and a
 *    rollback runs that image again. A later release removes the column.
 *    `down()` fills only EMPTY titles with the English grade, so a rolled-back
 *    image can label providers created since; existing wording is kept.
 *
 * New tables need no GRANT (DbRuntimeRole default privileges). Reversible.
 */
export class StaffProfessionalProfile1730188200000 implements MigrationInterface {
  name = 'StaffProfessionalProfile1730188200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "staff_professional_title_enum" AS ENUM ('PHYSICIAN', 'SPECIALIST', 'CONSULTANT');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
    await q.query(
      `ALTER TABLE "staff_profiles"
         ADD COLUMN IF NOT EXISTS "is_medical_provider" boolean NOT NULL DEFAULT false,
         ADD COLUMN IF NOT EXISTS "professional_title" "staff_professional_title_enum"`,
    );
    await this.addConstraint(
      q,
      'staff_profiles',
      'CHK_staff_profiles_provider_title',
      'CHECK (NOT "is_medical_provider" OR "professional_title" IS NOT NULL)',
    );
    await this.addConstraint(
      q,
      'staff_profiles',
      'UQ_staff_profiles_id_tenant',
      'UNIQUE ("id", "tenantId")',
    );
    await this.addConstraint(
      q,
      'service_categories',
      'UQ_service_categories_id_tenant',
      'UNIQUE ("id", "tenantId")',
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "staff_service_categories" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "staffId" uuid NOT NULL,
        "categoryId" uuid NOT NULL,
        "tenantId" uuid NOT NULL,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_staff_service_categories" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_staff_service_categories_staff_category" UNIQUE ("staffId", "categoryId"),
        CONSTRAINT "FK_staff_service_categories_staff" FOREIGN KEY ("staffId", "tenantId")
          REFERENCES "staff_profiles"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "FK_staff_service_categories_category" FOREIGN KEY ("categoryId", "tenantId")
          REFERENCES "service_categories"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "FK_staff_service_categories_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_staff_service_categories_category"
         ON "staff_service_categories" ("categoryId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_staff_service_categories_tenant_staff"
         ON "staff_service_categories" ("tenantId", "staffId")`,
    );

    await this.backfillProviders(q);
    await this.backfillClassifications(q);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE "staff_profiles" SET "title" = INITCAP("professional_title"::text)
        WHERE "professional_title" IS NOT NULL AND "title" IS NULL`,
    );
    await q.query(`DROP TABLE IF EXISTS "staff_service_categories"`);
    await q.query(
      `ALTER TABLE "service_categories" DROP CONSTRAINT IF EXISTS "UQ_service_categories_id_tenant"`,
    );
    await q.query(
      `ALTER TABLE "staff_profiles"
         DROP CONSTRAINT IF EXISTS "UQ_staff_profiles_id_tenant",
         DROP CONSTRAINT IF EXISTS "CHK_staff_profiles_provider_title",
         DROP COLUMN IF EXISTS "professional_title",
         DROP COLUMN IF EXISTS "is_medical_provider"`,
    );
    await q.query(`DROP TYPE IF EXISTS "staff_professional_title_enum"`);
  }

  /** `ADD CONSTRAINT` has no `IF NOT EXISTS`; guard it so a re-run is a no-op. */
  private async addConstraint(
    q: QueryRunner,
    table: string,
    name: string,
    definition: string,
  ): Promise<void> {
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = '${name}' AND conrelid = '"${table}"'::regclass
        ) THEN
          ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition};
        END IF;
      END $$
    `);
  }

  /** Doctors become medical providers, graded from the old free-text title. */
  private async backfillProviders(q: QueryRunner): Promise<void> {
    await this.logTitleMapping(q);
    await q.query(`
      UPDATE "staff_profiles" sp
         SET "is_medical_provider" = true,
             "professional_title" = (${PROFESSIONAL_TITLE_CASE_SQL})::"staff_professional_title_enum"
       WHERE ${DOCTOR_PROFILE_PREDICATE_SQL}
    `);
  }

  /**
   * Per-clinic counts of what the backfill is about to do, so an operator can
   * see how many doctors were graded from their title and how many defaulted.
   * Tenant ids and counts only, no personal data.
   */
  private async logTitleMapping(q: QueryRunner): Promise<void> {
    const rows = (await q.query(`
      SELECT sp."tenantId" AS tenant_id,
             COUNT(*) FILTER (WHERE (${PROFESSIONAL_TITLE_CASE_SQL}) = 'CONSULTANT')::int AS consultants,
             COUNT(*) FILTER (WHERE (${PROFESSIONAL_TITLE_CASE_SQL}) = 'SPECIALIST')::int AS specialists,
             COUNT(*) FILTER (WHERE (${PROFESSIONAL_TITLE_CASE_SQL}) = 'PHYSICIAN')::int AS physicians_default
        FROM "staff_profiles" sp
       WHERE ${DOCTOR_PROFILE_PREDICATE_SQL}
       GROUP BY sp."tenantId"
    `)) as Array<Record<string, unknown>> | undefined;
    for (const r of rows ?? []) {
      console.log(
        `[StaffProfessionalProfile] tenant=${String(r.tenant_id)} consultant=${String(r.consultants)} ` +
          `specialist=${String(r.specialists)} physician(default)=${String(r.physicians_default)}`,
      );
    }
  }

  private async backfillClassifications(q: QueryRunner): Promise<void> {
    await q.query(`
      INSERT INTO "staff_service_categories" ("staffId", "categoryId", "tenantId")
      SELECT DISTINCT sp."id", c."id", sp."tenantId"
        FROM "staff_profiles" sp
        JOIN "staff_services" ss ON ss."staffId" = sp."id"
        JOIN "services" s ON s."id" = ss."serviceId"
                         AND s."tenantId" = sp."tenantId"
                         AND s."deleted_at" IS NULL
        JOIN "service_categories" c ON c."id" = s."categoryId"
                                   AND c."tenantId" = sp."tenantId"
                                   AND c."deleted_at" IS NULL
                                   AND c."is_active" = true
       WHERE sp."is_medical_provider" = true
         AND sp."deleted_at" IS NULL
      ON CONFLICT ("staffId", "categoryId") DO NOTHING
    `);
  }
}
