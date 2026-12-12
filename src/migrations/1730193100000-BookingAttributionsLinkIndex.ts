import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Patient-messaging audit 2026-12-12 (P2, marketing links): index the per-link
 * booking count.
 *
 * The tracking-links list (`TrackingLinksService.list`) counts, for every link
 * on the page, `booking_attributions WHERE link_id = l.id AND created_at > now()
 * - 30 days`. `booking_attributions` only had `(tenant_id, created_at)` and the
 * appointment unique key, so each link on the page was a sequential scan of the
 * whole table, across all clinics. On a synthetic 200k-row table, 20 links took
 * 436 ms (62,500 buffers); with this index, 0.34 ms (105 buffers).
 *
 * Partial on `link_id IS NOT NULL` like `IDX_attribution_visits_link`: untagged
 * UTM bookings have no link and are never counted per link. The index also
 * serves the `ON DELETE SET NULL` FK from `tracking_links`.
 *
 * Built CONCURRENTLY (no write lock on bookings) and checked valid afterwards.
 */
const INDEX = 'IDX_booking_attributions_link';

export class BookingAttributionsLinkIndex1730193100000 implements MigrationInterface {
  name = 'BookingAttributionsLinkIndex1730193100000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_booking_attributions_link" ` +
        `ON "booking_attributions" ("link_id", "created_at") WHERE "link_id" IS NOT NULL`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${INDEX}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `BookingAttributionsLinkIndex: "${INDEX}" is NOT valid. ` +
          'Drop the invalid index and re-run this migration.',
      );
    }
  }

  /** Plain DROP: TypeORM's revert path runs `down()` in a transaction. */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "${INDEX}"`);
  }
}
