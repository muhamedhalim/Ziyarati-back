import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T021 (data-model.md §3) — links a patient account to the clinic-owned `customers`
 * rows that are theirs. Clinics keep owning their customers; the account only references them.
 *
 *  - SELF: the patient's own record at that clinic.
 *  - DEPENDENT: a family member's record, created by a portal booking (`dependent_id` required).
 *  - SAME_PHONE_UNCLAIMED: another record on the same (household) number; appointment metadata
 *    only, never clinical data.
 *
 * `"tenantId"` is always copied from the customer row, never taken from input. One live link per
 * (patient, customer). Tenant offboarding deletes these rows with the clinic's customers.
 * Additive, idempotent; `down()` drops the table.
 */
export class PatientCustomerLinks1730190500000 implements MigrationInterface {
  name = 'PatientCustomerLinks1730190500000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "patient_customer_links" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "patient_id" uuid NOT NULL,
        "tenantId" uuid NOT NULL,
        "customerId" uuid NOT NULL,
        "dependent_id" uuid,
        "relationship" varchar(24) NOT NULL,
        "link_source" varchar(24) NOT NULL,
        "verified_at" timestamptz NOT NULL DEFAULT now(),
        "revoked_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_patient_customer_links" PRIMARY KEY ("id"),
        CONSTRAINT "FK_patient_customer_links_patient" FOREIGN KEY ("patient_id")
          REFERENCES "patients" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_patient_customer_links_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_patient_customer_links_customer" FOREIGN KEY ("customerId")
          REFERENCES "customers" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_patient_customer_links_dependent" FOREIGN KEY ("dependent_id")
          REFERENCES "patient_dependents" ("id") ON DELETE SET NULL,
        CONSTRAINT "CHK_patient_customer_links_relationship" CHECK (
          "relationship" IN ('SELF', 'DEPENDENT', 'SAME_PHONE_UNCLAIMED')
        ),
        CONSTRAINT "CHK_patient_customer_links_source" CHECK (
          "link_source" IN ('OTP_PHONE_MATCH', 'PORTAL_BOOKING', 'PATIENT_CLAIM')
        ),
        CONSTRAINT "CHK_patient_customer_links_dependent" CHECK (
          "relationship" <> 'DEPENDENT' OR "dependent_id" IS NOT NULL OR "revoked_at" IS NOT NULL
        )
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_patient_customer_links_live"
         ON "patient_customer_links" ("patient_id", "customerId") WHERE "revoked_at" IS NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_customer_links_customer" ON "patient_customer_links" ("customerId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_customer_links_patient_rel" ON "patient_customer_links" ("patient_id", "relationship")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_customer_links_tenant" ON "patient_customer_links" ("tenantId")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "patient_customer_links"`);
  }
}
