import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09, roadmap step P3 (finding R-08).
 * See specs/database-indexing-audit/03-redundant-and-unused-indexes.md §4.
 *
 * `IDX_clinical_encounters_appointment ("tenantId", "appointmentId")` has the
 * same key as `UQ_clinical_encounters_appointment ("tenantId", "appointmentId")
 * WHERE "appointmentId" IS NOT NULL` (ClinicalEncounterUniquePerAppointment
 * 1730147000000). Every reader filters `appointmentId = $n`. PostgreSQL proves
 * that this implies `appointmentId IS NOT NULL`, even for generic plans, so the
 * partial unique serves every such lookup. Re-verified on a clone with forced
 * generic plans. Tenant-only reads keep `IDX_clinical_encounters_timeline
 * ("tenantId", "customerId")`.
 * Neither index can serve the `appointmentId` FK check: both lead with tenantId.
 *
 * The drop is guarded: it happens only if the unique survivor exists and is
 * valid. Production's schema has not been verified since 2026-09.
 */
const REDUNDANT = 'IDX_clinical_encounters_appointment';
const SURVIVOR = 'UQ_clinical_encounters_appointment';

export class ClinicalEncountersRedundantIndex1730192100000 implements MigrationInterface {
  name = 'ClinicalEncountersRedundantIndex1730192100000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    const [row] = await q.query(
      `SELECT i.indisvalid AND i.indisunique AS ok
         FROM pg_index i JOIN pg_class ci ON ci.oid = i.indexrelid
        WHERE ci.relname = $1 AND i.indrelid = '"clinical_encounters"'::regclass`,
      [SURVIVOR],
    );
    if (!row?.ok) {
      console.warn(
        `ClinicalEncountersRedundantIndex: "${SURVIVOR}" is missing or invalid; keeping "${REDUNDANT}".`,
      );
      return;
    }
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "IDX_clinical_encounters_appointment"`);
  }

  /** Plain CREATE: TypeORM's revert path runs `down()` in a transaction. */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX IF NOT EXISTS "${REDUNDANT}" ON "clinical_encounters" ("tenantId", "appointmentId")`,
    );
  }
}
