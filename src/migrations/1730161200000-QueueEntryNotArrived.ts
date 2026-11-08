import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Skip before arrival. A patient who has NOT arrived can now be skipped: that
 * stores a `NOT_ARRIVED` queue entry (state is a varchar, so no enum change)
 * whose `moved_to_back_at` persists and keeps them behind everyone else once
 * they arrive. Such an entry has no arrival instant, so `arrived_at` becomes
 * nullable — but ONLY a row that never arrived may be NULL (the CHECK below):
 * a NOT_ARRIVED row, or one of the two states it can be closed to without ever
 * arriving — CANCELLED (day-close sweep, cancellation, reschedule) and NO_SHOW.
 * A COMPLETED / WAITING / CALLED / IN_CONSULTATION row always has an arrival.
 *
 * Non-destructive: every existing row has a non-null `arrived_at` and a state
 * that satisfies the CHECK. `down()` restores NOT NULL only when no NOT_ARRIVED
 * row exists; it never invents an arrival time.
 */
export class QueueEntryNotArrived1730161200000 implements MigrationInterface {
  name = 'QueueEntryNotArrived1730161200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "queue_entries" ALTER COLUMN "arrived_at" DROP NOT NULL`,
    );
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_queue_entries_arrived_at') THEN
          ALTER TABLE "queue_entries" ADD CONSTRAINT "CHK_queue_entries_arrived_at"
            CHECK ("state" IN ('NOT_ARRIVED', 'CANCELLED', 'NO_SHOW') OR "arrived_at" IS NOT NULL) NOT VALID;
        END IF;
      END $$;
    `);
    await q.query(
      `ALTER TABLE "queue_entries" VALIDATE CONSTRAINT "CHK_queue_entries_arrived_at"`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [row] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM "queue_entries" WHERE "arrived_at" IS NULL`,
    )) as [{ c: number }];
    if (Number(row?.c) > 0) {
      throw new Error(
        `${QueueEntryNotArrived1730161200000.name}: ${row.c} queue entr(y/ies) have no arrival time (skipped before arrival, then still pending, cancelled or marked absent) —` +
          'arrived_at cannot be made NOT NULL without inventing data. Nothing was changed.',
      );
    }
    await q.query(
      `ALTER TABLE "queue_entries" DROP CONSTRAINT IF EXISTS "CHK_queue_entries_arrived_at"`,
    );
    await q.query(
      `ALTER TABLE "queue_entries" ALTER COLUMN "arrived_at" SET NOT NULL`,
    );
  }
}
