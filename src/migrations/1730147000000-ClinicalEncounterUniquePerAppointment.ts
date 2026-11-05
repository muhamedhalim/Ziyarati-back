import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One clinical encounter per appointment.
 *
 * WHY. The queue's clinical popup saves a visit through
 * `ClinicalRecordService.saveVisit`, which finds-or-creates the appointment's
 * encounter. That is only race-free if the database refuses a second
 * encounter for the same appointment, so a double click or two devices saving
 * at once converge on one row instead of producing two.
 *
 * ADDITIVE and PARTIAL: encounters with no appointment (patient-level visits
 * created from the CRM page) are not constrained.
 *
 * SAFETY. Existing data is never deleted. If a clinic already has two
 * encounters for one appointment (the old `POST .../encounters` route had no
 * such guard), the later ones are DETACHED from the appointment
 * (`appointmentId` set to NULL) - they stay on the patient's timeline with all
 * their entries - and only then is the index built. The earliest encounter
 * keeps the link.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` drops only the index.
 */
export class ClinicalEncounterUniquePerAppointment1730147000000 implements MigrationInterface {
  name = 'ClinicalEncounterUniquePerAppointment1730147000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      UPDATE "clinical_encounters" ce
         SET "appointmentId" = NULL
        FROM (
          SELECT "id",
                 ROW_NUMBER() OVER (
                   PARTITION BY "tenantId", "appointmentId"
                   ORDER BY "created_at", "id"
                 ) AS rn
            FROM "clinical_encounters"
           WHERE "appointmentId" IS NOT NULL
        ) d
       WHERE ce."id" = d."id" AND d.rn > 1
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_clinical_encounters_appointment"
          ON "clinical_encounters" ("tenantId", "appointmentId")
       WHERE "appointmentId" IS NOT NULL
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "UQ_clinical_encounters_appointment"`);
  }
}
