import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Split payments: `payments.split_group_id` ties together the payment rows one
 * split submission created (cash + card + …). Each row stays an ordinary
 * payment with its own amount, ledger row and treasury movement; the id only
 * says they were taken together, and lets a retried request find them.
 *
 * Nullable with no default and no backfill: existing payments are untouched.
 *
 * The index is built CONCURRENTLY (no write lock on payments) and checked valid.
 */
const INDEX = 'IDX_payments_split_group';

export class SplitPaymentGroup1730193600000 implements MigrationInterface {
  name = 'SplitPaymentGroup1730193600000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "split_group_id" uuid`,
    );
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX}" ` +
        `ON "payments" ("tenantId", "split_group_id") WHERE "split_group_id" IS NOT NULL`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${INDEX}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `SplitPaymentGroup: "${INDEX}" is NOT valid. ` +
          'Drop the invalid index and re-run this migration.',
      );
    }
  }

  /** Plain DROP: TypeORM's revert path runs `down()` in a transaction. */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "${INDEX}"`);
    await q.query(
      `ALTER TABLE "payments" DROP COLUMN IF EXISTS "split_group_id"`,
    );
  }
}
