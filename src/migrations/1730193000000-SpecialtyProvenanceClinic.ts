import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Settings audit 2026-12-11 (T-04) — the clinic now picks its own marketplace
 * specialties (Settings → Profile), the readiness item `SPECIALTY` it could not
 * meet before (only a super admin could write `tenant_specialties`).
 *
 * Adds the provenance `CLINIC` — "the clinic chose this" — next to `DERIVED`
 * (backfill from services) and `ASSERTED` (platform-admin correction, which the
 * clinic cannot remove). Added to BOTH provenance types because the entities
 * share one TypeScript enum, so the schema stays identical to the entities.
 *
 * `ADD VALUE IF NOT EXISTS` is idempotent and allowed inside a transaction on
 * PostgreSQL 12+ (the value is not used in this transaction). No row changes.
 */
export class SpecialtyProvenanceClinic1730193000000 implements MigrationInterface {
  name = 'SpecialtyProvenanceClinic1730193000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TYPE "tenant_specialty_provenance_enum" ADD VALUE IF NOT EXISTS 'CLINIC'`,
    );
    await q.query(
      `ALTER TYPE "staff_specialty_provenance_enum" ADD VALUE IF NOT EXISTS 'CLINIC'`,
    );
  }

  /**
   * PostgreSQL cannot drop an enum value. Rolling back leaves `CLINIC` in place,
   * inert once nothing writes it (rows keep their value).
   */
  public async down(): Promise<void> {
    // Deliberately empty — see docstring.
  }
}
