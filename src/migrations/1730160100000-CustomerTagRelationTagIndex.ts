import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `customer_tag_relations` has exactly one index: UNIQUE `("customerId","tagId")`
 * (baseline). It serves "which tags does this customer hold", but nothing that
 * LEADS with `"tagId"`, so:
 *  - the campaign audience filter ("customers holding tag X") cannot start from
 *    the tag side — on a clinic with a large customer table and a rare tag it
 *    must probe every customer;
 *  - deleting a tag (FK `ON DELETE CASCADE`) scans the whole table for its rows.
 *
 * Built `CONCURRENTLY` (no lock on a live table), hence `transaction = false` —
 * the pattern of `NotificationAppointmentLookupIndexes1730159100000`. Not
 * UNIQUE, so no data precondition can fail the build; an interrupted build
 * leaves an INVALID index, which is detected instead of silently never used.
 */
export class CustomerTagRelationTagIndex1730160100000 implements MigrationInterface {
  name = 'CustomerTagRelationTagIndex1730160100000';
  public transaction = false;

  private static readonly NAME = 'IX_customer_tag_relations_tag';

  public async up(q: QueryRunner): Promise<void> {
    const name = CustomerTagRelationTagIndex1730160100000.NAME;
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "customer_tag_relations" ("tagId")`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = $1::regclass`,
      [`"${name}"`],
    );
    if (!row?.indisvalid) {
      throw new Error(
        `"${name}" was created but is NOT valid — a CONCURRENTLY build was interrupted. ` +
          'Drop the invalid index and re-run this migration.',
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const name = CustomerTagRelationTagIndex1730160100000.NAME;
    // See NotificationAppointmentLookupIndexes: undo runs inside a transaction.
    await q.query(
      q.isTransactionActive
        ? `DROP INDEX IF EXISTS "${name}"`
        : `DROP INDEX CONCURRENTLY IF EXISTS "${name}"`,
    );
  }
}
