import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Queue "Skip" no longer changes a patient's state. It re-sorts the patient to
 * the back of the active order, recorded as `moved_to_back_at`. Ordering reads
 * it at query time (see `queue-ordering.ts`), so nothing is renumbered.
 *
 * Nullable, no default, no backfill: existing rows keep their current order.
 * Additive and idempotent.
 */
export class QueueEntryMovedToBack1730160600000 implements MigrationInterface {
  name = 'QueueEntryMovedToBack1730160600000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "queue_entries" ADD COLUMN IF NOT EXISTS "moved_to_back_at" timestamptz`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "queue_entries" DROP COLUMN IF EXISTS "moved_to_back_at"`,
    );
  }
}
