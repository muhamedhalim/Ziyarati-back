import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Pending queue visits (2026-12-02).
 *
 *  - `queue_pending_resolutions`: the clinic owner's decision about a visit
 *    whose branch-local day ended without the consultation being started and
 *    completed — DISMISSED ("ignore and hide", the appointment is untouched)
 *    or CANCELLED (through the existing cancellation workflow). ONE row per
 *    appointment at most (`UQ_queue_pending_resolutions_appointment`): the
 *    unique index, not an application check, decides concurrent resolutions.
 *  - `IDX_queue_entries_appointment_arrived`: the pending rule asks "did this
 *    appointment ever arrive in the queue?" for entries of ANY state (the
 *    day-close sweep closes them to CANCELLED, which the existing partial
 *    unique index excludes). `queue_entries` is a small, append-mostly table,
 *    so the plain CREATE INDEX lock is immaterial.
 *
 * Purely additive: no existing row is read, changed or deleted. Idempotent
 * (`IF NOT EXISTS`). New tables need no GRANT (DbRuntimeRole default
 * privileges). `down()` drops only what `up()` created — any resolution rows
 * are lost with the table, which only restores the pre-feature behaviour.
 */
export class QueuePendingResolutions1730188300000 implements MigrationInterface {
  name = 'QueuePendingResolutions1730188300000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "queue_pending_resolutions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "appointmentId" uuid NOT NULL,
        "resolution" varchar(16) NOT NULL,
        "previous_status" varchar(30) NOT NULL,
        "resolved_by_id" uuid,
        "resolved_at" timestamptz NOT NULL DEFAULT now(),
        "note" varchar(500),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_queue_pending_resolutions" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_queue_pending_resolutions_kind"
          CHECK ("resolution" IN ('DISMISSED', 'CANCELLED')),
        CONSTRAINT "FK_queue_pending_resolutions_tenant"
          FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_queue_pending_resolutions_appointment"
          FOREIGN KEY ("appointmentId") REFERENCES "appointments"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_queue_pending_resolutions_resolved_by"
          FOREIGN KEY ("resolved_by_id") REFERENCES "users"("id") ON DELETE SET NULL
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_queue_pending_resolutions_appointment"
         ON "queue_pending_resolutions" ("tenantId", "appointmentId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_queue_entries_appointment_arrived"
         ON "queue_entries" ("tenantId", "appointmentId")
       WHERE "arrived_at" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP INDEX IF EXISTS "IDX_queue_entries_appointment_arrived"`,
    );
    await q.query(`DROP TABLE IF EXISTS "queue_pending_resolutions"`);
  }
}
