import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit, completion task: M-07 and M-11 (additive).
 * Evidence: specs/database-indexing-audit/22-performance-validation-report.md.
 *
 * - M-11: FK-leading indexes on the large children whose RI check runs once per
 *   deleted parent row during tenant offboarding (and the demo reset). PG17 cannot
 *   use a tenant-leading composite for `WHERE fk = $1`, so each check was a
 *   sequential scan of the child table across every tenant. Measured on the
 *   synthetic set, per deleted parent row:
 *     invoices."appointmentId"           33 ms → 0.05 ms
 *     clinical_encounters."appointmentId" 8 ms → 0.06 ms
 *     payments."customerId"               44 ms → 0.07 ms
 *   The cost grows with tenant rows × platform rows, so offboarding a large
 *   tenant was impractical. Partial (`IS NOT NULL`): `fk = $1` implies it, and
 *   rows without the reference cost nothing.
 * - M-07: holidays ("tenantId") for HolidayService.findCandidates on every
 *   availability computation (public booking path). holidays is rarely written.
 *
 * `CONCURRENTLY` + validity check, the repo's established pattern.
 */
export const OFFBOARDING_AVAILABILITY_INDEXES: ReadonlyArray<{
  name: string;
  ddl: string;
}> = [
  {
    name: 'IDX_invoices_appointment_fk',
    ddl: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_invoices_appointment_fk" ON "invoices" ("appointmentId") WHERE "appointmentId" IS NOT NULL`,
  },
  {
    name: 'IDX_clinical_encounters_appointment_fk',
    ddl: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_clinical_encounters_appointment_fk" ON "clinical_encounters" ("appointmentId") WHERE "appointmentId" IS NOT NULL`,
  },
  {
    name: 'IDX_payments_customer_fk',
    ddl: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_payments_customer_fk" ON "payments" ("customerId") WHERE "customerId" IS NOT NULL`,
  },
  {
    name: 'IDX_holidays_tenant',
    ddl: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_holidays_tenant" ON "holidays" ("tenantId")`,
  },
];

export class OffboardingAndAvailabilityIndexes1730192700000 implements MigrationInterface {
  name = 'OffboardingAndAvailabilityIndexes1730192700000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of OFFBOARDING_AVAILABILITY_INDEXES) {
      await q.query(idx.ddl);
      const [row] = await q.query(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${idx.name}"'::regclass`,
      );
      if (!row?.indisvalid) {
        throw new Error(
          `OffboardingAndAvailabilityIndexes: "${idx.name}" was created but is NOT valid — a CONCURRENTLY build ` +
            'failed partway. Drop the invalid index and re-run this migration.',
        );
      }
    }
  }

  /** Plain DROP: TypeORM's revert path runs `down()` in a transaction. */
  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...OFFBOARDING_AVAILABILITY_INDEXES].reverse()) {
      await q.query(`DROP INDEX IF EXISTS "${idx.name}"`);
    }
  }
}
