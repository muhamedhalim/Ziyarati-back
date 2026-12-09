import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09, roadmap step P2 (findings M-05, M-06 and
 * M-08). See specs/database-indexing-audit/04-missing-indexes.md.
 *
 *  - M-05 `staff_time_off ("staffId", start_date)`:
 *    `StaffTimeOffService.findOverlappingRange` runs for every availability
 *    range, and once per candidate doctor in any-staff mode. `list` orders by
 *    start_date. Also covers the unindexed CASCADE FK `staffId → staff_profiles`.
 *    PK-only table before this (EXPLAIN E7: seq scan).
 *  - M-06 `blocked_slots ("tenantId", end_time)`:
 *    `BlockedSlotService.findOverlapping` (`tenant AND start_time < :end AND
 *    end_time > :start`) runs on availability and inside the booking
 *    transaction's `assertBookable`. `end_time > :start` excludes every past
 *    block. Branch and staff stay residual filters because their predicates
 *    allow NULL. PK-only table before this (EXPLAIN E8).
 *  - M-08 `appointments (slot_id) WHERE slot_id IS NOT NULL`:
 *    `CalendarSlotService.remove` hard-deletes a slot, and the FK trigger then
 *    checks `appointments WHERE slot_id = $1`, which was a seq scan of the
 *    whole table (EXPLAIN E3). The index is partial because most appointments
 *    carry no slot.
 *
 * Additive and invariant-neutral: no UNIQUE, no existing index touched. Every
 * index is declared on its entity under the same name. `CONCURRENTLY` keeps
 * the `appointments` build from blocking bookings.
 */
export const AVAILABILITY_PATH_INDEXES: ReadonlyArray<{ name: string; ddl: string }> = [
  {
    name: 'IDX_staff_time_off_staff_start',
    ddl: `ON "staff_time_off" ("staffId", "start_date")`,
  },
  {
    name: 'IDX_blocked_slots_tenant_end',
    ddl: `ON "blocked_slots" ("tenantId", "end_time")`,
  },
  {
    name: 'IDX_appointments_slot',
    ddl: `ON "appointments" ("slot_id") WHERE "slot_id" IS NOT NULL`,
  },
];

export class AvailabilityPathIndexes1730191800000 implements MigrationInterface {
  name = 'AvailabilityPathIndexes1730191800000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of AVAILABILITY_PATH_INDEXES) {
      await q.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idx.name}" ${idx.ddl}`);
      await this.assertValid(q, idx.name);
    }
  }

  private async assertValid(q: QueryRunner, indexName: string): Promise<void> {
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${indexName}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `AvailabilityPathIndexes: "${indexName}" was created but is NOT valid — a CONCURRENTLY build ` +
          'failed partway. Investigate, drop the invalid index, and re-run this migration.',
      );
    }
  }

  /** Plain `DROP INDEX`: TypeORM's revert path runs `down()` in a transaction. */
  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...AVAILABILITY_PATH_INDEXES].reverse()) {
      await q.query(`DROP INDEX IF EXISTS "${idx.name}"`);
    }
  }
}
