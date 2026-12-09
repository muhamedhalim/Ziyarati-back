import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit, completion task — scheduled_notifications / appointment_services (R-04, R-07).
 * Evidence: specs/database-indexing-audit/19-completion-implementation-report.md and
 * 22-performance-validation-report.md (EXPLAIN (ANALYZE, BUFFERS) on the synthetic
 * multi-tenant dataset, before and without each index).
 *
 * - R-04 scheduled_notifications (scheduled_at, status): the due sweep uses
 *   (status, scheduled_at); tenant lists use (tenantId, status, scheduled_at) and read FEWER
 *   buffers without it (4,955 → 1,395 on the tenant list). Removes one index from a table
 *   rewritten on every reminder status step.
 * - R-07 appointment_services ("appointmentId"): prefix of idx_appointment_services_appt
 *   ("appointmentId", "serviceId"), which also serves the appointments FK check.
 *
 * Every drop is GUARDED against an unverified production schema:
 *  - an index that backs a constraint (PK / UNIQUE / EXCLUDE) is never dropped;
 *  - when a covering index is named, it must exist and be valid first;
 *  otherwise the index is kept and a warning explains why (re-run after fixing).
 * `CONCURRENTLY` (`transaction = false`): no write blocking on populated tables.
 * `down()` re-creates each index with its exact pre-migration definition (plain
 * CREATE: TypeORM's revert path runs `down()` inside a transaction).
 */
export const RETIRED_SCHEDULING_INDEXES: ReadonlyArray<{
  name: string;
  coveredBy: string | null;
  drop: string;
  restore: string;
}> = [
  {
    name: 'IDX_4755c6497b8596b26a2f24d931',
    coveredBy: 'IX_scheduled_notifications_status_scheduled',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_4755c6497b8596b26a2f24d931"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_4755c6497b8596b26a2f24d931" ON "scheduled_notifications" ("scheduled_at", "status")`,
  },
  {
    name: 'IX_appt_services_appointment',
    coveredBy: 'idx_appointment_services_appt',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IX_appt_services_appointment"`,
    restore: `CREATE INDEX IF NOT EXISTS "IX_appt_services_appointment" ON "appointment_services" ("appointmentId")`,
  },
];

export class RetireRedundantSchedulingIndexes1730192400000 implements MigrationInterface {
  name = 'RetireRedundantSchedulingIndexes1730192400000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of RETIRED_SCHEDULING_INDEXES) {
      const [state] = await q.query(
        `SELECT
           (SELECT count(*) FROM pg_class WHERE relname = $1 AND relkind = 'i')::int AS present,
           (SELECT count(*) FROM pg_constraint WHERE conindid = (SELECT oid FROM pg_class WHERE relname = $1 AND relkind = 'i'))::int AS backs_constraint,
           (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = $2 AND i.indisvalid)::int AS cover_valid`,
        [idx.name, idx.coveredBy ?? ''],
      );
      if (!state?.present) continue;
      if (state.backs_constraint > 0) {
        console.warn(
          `RetireRedundantSchedulingIndexes1730192400000: "${idx.name}" backs a constraint here; kept.`,
        );
        continue;
      }
      if (idx.coveredBy && !state.cover_valid) {
        console.warn(
          `RetireRedundantSchedulingIndexes1730192400000: covering index "${idx.coveredBy}" missing or invalid; "${idx.name}" kept.`,
        );
        continue;
      }
      await q.query(idx.drop);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...RETIRED_SCHEDULING_INDEXES].reverse()) {
      await q.query(idx.restore);
    }
  }
}
