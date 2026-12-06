import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, tasks T053/T054 (data-model.md §5) — the patient's favourite clinics and doctors, their
 * communication preferences, and an append-only log of every consent they give or withdraw.
 *
 * Patient-side data: a favourite points at a clinic (and, for a doctor, a staff profile) but holds no
 * clinic data. Preferences default to "appointment reminders on, service recalls off" when the row is
 * absent. Consent events are evidence: never updated, never deleted by the application.
 *
 * Additive, idempotent; `down()` drops the three tables.
 */
export class PatientFavoritesPrefs1730190800000 implements MigrationInterface {
  name = 'PatientFavoritesPrefs1730190800000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "patient_favorites" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "patient_id" uuid NOT NULL,
        "target_type" varchar(8) NOT NULL,
        "tenantId" uuid NOT NULL,
        "staff_profile_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_patient_favorites" PRIMARY KEY ("id"),
        CONSTRAINT "FK_patient_favorites_patient" FOREIGN KEY ("patient_id")
          REFERENCES "patients" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_patient_favorites_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_patient_favorites_staff" FOREIGN KEY ("staff_profile_id")
          REFERENCES "staff_profiles" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_patient_favorites_target" CHECK (
          ("target_type" = 'CLINIC' AND "staff_profile_id" IS NULL)
          OR ("target_type" = 'DOCTOR' AND "staff_profile_id" IS NOT NULL)
        )
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_patient_favorites_target" ON "patient_favorites"
        ("patient_id", "target_type", "tenantId", COALESCE("staff_profile_id", '00000000-0000-0000-0000-000000000000'::uuid))`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "patient_communication_preferences" (
        "patient_id" uuid NOT NULL,
        "appointment_reminders" boolean NOT NULL DEFAULT true,
        "service_recalls" boolean NOT NULL DEFAULT false,
        "channels" jsonb NOT NULL DEFAULT '["whatsapp"]'::jsonb,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_patient_communication_preferences" PRIMARY KEY ("patient_id"),
        CONSTRAINT "FK_patient_communication_preferences_patient" FOREIGN KEY ("patient_id")
          REFERENCES "patients" ("id") ON DELETE CASCADE
      )
    `);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "patient_consent_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "patient_id" uuid NOT NULL,
        "consent_type" varchar(24) NOT NULL,
        "tenantId" uuid,
        "granted" boolean NOT NULL,
        "source" varchar(16) NOT NULL,
        "wording_version" varchar(16) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_patient_consent_events" PRIMARY KEY ("id"),
        CONSTRAINT "FK_patient_consent_events_patient" FOREIGN KEY ("patient_id")
          REFERENCES "patients" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_patient_consent_events_type" CHECK (
          "consent_type" IN ('APPOINTMENT_REMINDERS', 'SERVICE_RECALLS', 'MARKETING')
        ),
        CONSTRAINT "CHK_patient_consent_events_source" CHECK (
          "source" IN ('PORTAL', 'BOOKING_FLOW', 'LINK')
        ),
        CONSTRAINT "CHK_patient_consent_events_tenant" CHECK (
          ("consent_type" = 'MARKETING') = ("tenantId" IS NOT NULL)
        )
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_consent_events_patient" ON "patient_consent_events" ("patient_id", "created_at")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "patient_consent_events"`);
    await q.query(`DROP TABLE IF EXISTS "patient_communication_preferences"`);
    await q.query(`DROP TABLE IF EXISTS "patient_favorites"`);
  }
}
