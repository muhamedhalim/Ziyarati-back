import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T021 (data-model.md §4) — family members a patient books for. Patient-side data
 * (no tenant): a dependent becomes a clinic `customers` row only when booked at that clinic.
 * The national id is a field-encryption envelope plus a blind index; residency is derived from
 * the document type and never stored. A Saudi national must use a National ID.
 *
 * Created before `patient_customer_links`, which references it. Additive, idempotent;
 * `down()` drops the table.
 */
export class PatientDependents1730190400000 implements MigrationInterface {
  name = 'PatientDependents1730190400000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "patient_dependents" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "patient_id" uuid NOT NULL,
        "full_name" varchar(200) NOT NULL,
        "date_of_birth" date,
        "gender" varchar(16),
        "national_id" text,
        "national_id_type" varchar(16),
        "national_id_bidx" varchar(80),
        "nationality_code" char(2),
        "relationship" varchar(16) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "deleted_at" timestamptz,
        CONSTRAINT "PK_patient_dependents" PRIMARY KEY ("id"),
        CONSTRAINT "FK_patient_dependents_patient" FOREIGN KEY ("patient_id")
          REFERENCES "patients" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_patient_dependents_relationship" CHECK (
          "relationship" IN ('SON', 'DAUGHTER', 'SPOUSE', 'FATHER', 'MOTHER', 'BROTHER', 'SISTER', 'OTHER')
        ),
        CONSTRAINT "CHK_patient_dependents_id_type" CHECK (
          "national_id_type" IS NULL OR "national_id_type" IN ('NATIONAL_ID', 'IQAMA', 'PASSPORT')
        ),
        CONSTRAINT "CHK_patient_dependents_nationality" CHECK (
          "nationality_code" IS NULL OR "nationality_code" ~ '^[A-Z]{2}$'
        ),
        CONSTRAINT "CHK_patient_dependents_saudi_national_id" CHECK (
          "nationality_code" IS DISTINCT FROM 'SA' OR "national_id_type" IS NULL OR "national_id_type" = 'NATIONAL_ID'
        )
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_dependents_patient_live" ON "patient_dependents" ("patient_id") WHERE "deleted_at" IS NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "patient_dependents"`);
  }
}
