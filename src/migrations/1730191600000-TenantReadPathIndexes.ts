import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09 — roadmap step P1-B (findings M-01..M-04).
 * See specs/database-indexing-audit/04-missing-indexes.md §M-01..M-04 and
 * 07-prioritized-optimization-roadmap.md §P1-B.
 *
 * Four user-facing reads had no usable index, so each page view scanned the
 * matching table across EVERY clinic (verified by EXPLAIN with seq scans
 * disabled, probe E11 and equivalents):
 *
 *  - M-01 `appointment_history ("appointmentId", created_at)` —
 *    `AppointmentService.getTimeline` (`WHERE appointmentId AND tenantId
 *    ORDER BY created_at`). Also covers the CASCADE FK to `appointments`,
 *    matching the sibling `IX_appt_*_appointment` audit-table indexes.
 *  - M-02 `appointment_notes ("appointmentId", created_at)` —
 *    `AppointmentService.getNotes` / `getTimeline`. Also covers the CASCADE FK.
 *  - M-03 `customer_files ("tenantId", "customerId", created_at)` —
 *    `CustomerFileService` list (ORDER BY created_at DESC) and the
 *    clinical-timeline union/count. Tenant-leading like the neighbouring
 *    `IDX_clinical_entries_timeline`.
 *  - M-04 `ai_conversations ("tenantId", created_at)` —
 *    `AiConversationService.findAll` (ORDER BY created_at DESC, paginated) and
 *    the support-AI `tenantId AND created_at >= $2` aggregate.
 *
 * Purely additive and invariant-neutral: no UNIQUE, no predicate, no existing
 * index touched. None of the key columns is ever UPDATEd, so HOT eligibility
 * of these tables is unchanged.
 *
 * `CONCURRENTLY` (`transaction = false`, mirrors `ReadPathIndexes1730086000000`)
 * so the builds never block writes on a populated table. Every index is
 * declared on its entity (`@Index`) with the same name, so `synchronize` and
 * `migration:generate` see no drift.
 */
export const TENANT_READ_PATH_INDEXES: ReadonlyArray<{
  name: string;
  table: string;
  columns: string;
}> = [
  {
    name: 'IDX_appointment_history_appointment_created',
    table: 'appointment_history',
    columns: '"appointmentId", "created_at"',
  },
  {
    name: 'IDX_appointment_notes_appointment_created',
    table: 'appointment_notes',
    columns: '"appointmentId", "created_at"',
  },
  {
    name: 'IDX_customer_files_tenant_customer_created',
    table: 'customer_files',
    columns: '"tenantId", "customerId", "created_at"',
  },
  {
    name: 'IDX_ai_conversations_tenant_created',
    table: 'ai_conversations',
    columns: '"tenantId", "created_at"',
  },
];

export class TenantReadPathIndexes1730191600000 implements MigrationInterface {
  name = 'TenantReadPathIndexes1730191600000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of TENANT_READ_PATH_INDEXES) {
      await q.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idx.name}" ON "${idx.table}" (${idx.columns})`,
      );
      await this.assertValid(q, idx.name);
    }
  }

  private async assertValid(q: QueryRunner, indexName: string): Promise<void> {
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${indexName}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `TenantReadPathIndexes: "${indexName}" was created but is NOT valid — a CONCURRENTLY build ` +
          'failed partway. Investigate, drop the invalid index, and re-run this migration.',
      );
    }
  }

  /**
   * Plain `DROP INDEX`, deliberately NOT `CONCURRENTLY` (same reasoning as
   * `AuthTokenIndexes1730057100000.down`): TypeORM's revert path wraps
   * `down()` in a transaction even when `transaction = false`, so
   * `DROP INDEX CONCURRENTLY` fails with "cannot run inside a transaction
   * block" — re-verified against a scratch database for this migration. A
   * DROP only unlinks metadata, so its brief ACCESS EXCLUSIVE lock is
   * acceptable on an exceptional rollback path.
   */
  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...TENANT_READ_PATH_INDEXES].reverse()) {
      await q.query(`DROP INDEX IF EXISTS "${idx.name}"`);
    }
  }
}
