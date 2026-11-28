import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T034 — insurance coverage and the customer identity-document type (data-model C1, C2).
 * Adds one nullable, additive column `customers.national_id_type` (NATIONAL_ID, IQAMA or PASSPORT, the existing
 * IdentityDocumentType). No existing customer column changes, and no second patient master is created.
 * Creates `insurance_coverages`: the member id is stored as an `enc:v2` envelope through the existing field
 * encryption seam, with a tenant-scoped HMAC blind index for exact-match lookup. A trigger refuses a coverage
 * whose customer, subscriber or payer-side links point at another tenant's customer. The NPHIES identifier-type
 * code that national_id_type maps to is PENDING OQ-BEN-01 and is not mapped here.
 * `down()` drops the column and the table; it refuses while a coverage row exists unless
 * NPHIES_MIGRATION_FORCE_DOWN=true (the column drop is lossless only while no row carries a type).
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesInsuranceCoverage1730186700000 implements MigrationInterface {
  name = 'NphiesInsuranceCoverage1730186700000';

  private static readonly TABLES = ['insurance_coverages'] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "insurance_coverages" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "customer_id" uuid NOT NULL,
        "payer_id" uuid NOT NULL,
        "member_id_enc" text NOT NULL,
        "member_id_bidx" varchar(80),
        "policy_number" varchar(120),
        "class_code" varchar(120),
        "network" varchar(120),
        "relationship_to_subscriber" varchar(64),
        "subscriber_customer_id" uuid,
        "period_start" date,
        "period_end" date,
        "status" varchar(16) NOT NULL DEFAULT 'UNVERIFIED',
        "source" varchar(16) NOT NULL DEFAULT 'MANUAL',
        "last_eligibility_check_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_insurance_coverages" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_insurance_coverages_status" CHECK ("status" IN ('ACTIVE','INACTIVE','UNVERIFIED')),
        CONSTRAINT "CHK_insurance_coverages_source" CHECK ("source" IN ('MANUAL','ELIGIBILITY')),
        CONSTRAINT "CHK_insurance_coverages_period" CHECK ("period_end" IS NULL OR "period_start" IS NULL OR "period_end" >= "period_start"),
        CONSTRAINT "FK_insurance_coverages_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_insurance_coverages_customer" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_insurance_coverages_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_insurance_coverages_subscriber_customer" FOREIGN KEY ("subscriber_customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_insurance_coverages_id_tenant" ON "insurance_coverages" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_insurance_coverages_customer" ON "insurance_coverages" ("tenantId", "customer_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_insurance_coverages_member_bidx" ON "insurance_coverages" ("tenantId", "member_id_bidx") WHERE "member_id_bidx" IS NOT NULL`,
    );
    await q.query(
      `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "national_id_type" varchar(16) NULL`,
    );
    await q.query(`DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_customers_national_id_type') THEN
            ALTER TABLE "customers" ADD CONSTRAINT "CHK_customers_national_id_type"
              CHECK ("national_id_type" IS NULL OR "national_id_type" IN ('NATIONAL_ID','IQAMA','PASSPORT'));
          END IF;
        END $$`);
    await q.query(`CREATE OR REPLACE FUNCTION insurance_coverage_same_tenant() RETURNS trigger AS $fn$
        BEGIN
          IF (SELECT c."tenantId" FROM "customers" c WHERE c."id" = NEW."customer_id") IS DISTINCT FROM NEW."tenantId" THEN
            RAISE EXCEPTION 'insurance coverage customer belongs to another tenant' USING ERRCODE = '23514';
          END IF;
          IF NEW."subscriber_customer_id" IS NOT NULL AND
             (SELECT c."tenantId" FROM "customers" c WHERE c."id" = NEW."subscriber_customer_id") IS DISTINCT FROM NEW."tenantId" THEN
            RAISE EXCEPTION 'insurance coverage subscriber belongs to another tenant' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $fn$ LANGUAGE plpgsql`);
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_insurance_coverages_same_tenant" ON "insurance_coverages"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_insurance_coverages_same_tenant" BEFORE INSERT OR UPDATE OF "tenantId", "customer_id", "subscriber_customer_id" ON "insurance_coverages" FOR EACH ROW EXECUTE FUNCTION insurance_coverage_same_tenant()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesInsuranceCoverage1730186700000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesInsuranceCoverage: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "insurance_coverages"');
    await q.query('DROP FUNCTION IF EXISTS insurance_coverage_same_tenant()');
    await q.query(
      'ALTER TABLE "customers" DROP CONSTRAINT IF EXISTS "CHK_customers_national_id_type"',
    );
    await q.query(
      'ALTER TABLE "customers" DROP COLUMN IF EXISTS "national_id_type"',
    );
  }
}
