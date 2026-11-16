import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * GAP-44 (gap audit 2026-11-16) — PostgreSQL does not index foreign-key columns
 * on its own, and these three had none:
 *
 *  - `invoice_items."invoiceId"`: the invoice list runs a correlated subquery on
 *    it for EVERY listed row (`payments/invoice-queries.ts`), so each invoice in
 *    a page cost a scan of the whole table; the cascade from `invoices` scans it
 *    too.
 *  - `transactions."paymentId"` and `refunds."paymentId"`: payment detail and
 *    refund lookups, and the cascade from `payments`.
 *
 * Purely additive. Built CONCURRENTLY (no write lock), so the migration runs
 * outside a transaction like its precedent `1730019000000`. A failed
 * concurrent build leaves an INVALID index that enforces and speeds up nothing,
 * so the result is verified and a bad one is dropped so a re-run can rebuild it.
 */
const INDEXES: ReadonlyArray<{ name: string; table: string; column: string }> = [
  { name: 'IDX_invoice_items_invoice', table: 'invoice_items', column: 'invoiceId' },
  { name: 'IDX_transactions_payment', table: 'transactions', column: 'paymentId' },
  { name: 'IDX_refunds_payment', table: 'refunds', column: 'paymentId' },
];

export class PaymentChildForeignKeyIndexes1730180000000 implements MigrationInterface {
  name = 'PaymentChildForeignKeyIndexes1730180000000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const { name, table, column } of INDEXES) {
      await q.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${table}" ("${column}")`,
      );
      const [row] = await q.query(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)`,
        [`public."${name}"`],
      );
      if (!row?.indisvalid) {
        await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
        throw new Error(
          `GAP-44: "${name}" was not built validly (a CONCURRENTLY build failed partway). It was dropped; re-run the migration.`,
        );
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    // TypeORM's `undoLastMigration` (and so `migration:revert`, `migration:verify` and the specs that
    // take migrations back off) opens a transaction even for a `transaction = false` migration, and
    // CONCURRENTLY cannot run in one. Inside it, a plain DROP (a brief lock, only on rollback) is used
    // instead - the same rule as NotificationAppointmentLookupIndexes1730159100000 and MessageClientKey1730160900000.
    for (const { name } of INDEXES) {
      await q.query(
        q.isTransactionActive
          ? `DROP INDEX IF EXISTS "${name}"`
          : `DROP INDEX CONCURRENTLY IF EXISTS "${name}"`,
      );
    }
  }
}
