import { PaymentChildForeignKeyIndexes1730180000000 } from './1730180000000-PaymentChildForeignKeyIndexes';
import { OutboxPublishedPurgeIndex1730182000000 } from './1730182000000-OutboxPublishedPurgeIndex';

/**
 * Regression: both migrations build their indexes CONCURRENTLY (`transaction = false`), and their
 * `down()` used `DROP INDEX CONCURRENTLY` unconditionally. TypeORM's `undoLastMigration` still opens a
 * transaction for such a migration, so every revert failed with "DROP INDEX CONCURRENTLY cannot run
 * inside a transaction block" (migration:verify, pgvector.int-spec, financial-integrity.int-spec).
 * Convention (NotificationAppointmentLookupIndexes1730159100000, MessageClientKey1730160900000): a plain
 * DROP when a transaction is active, CONCURRENTLY otherwise.
 */
const sqlOf = async (
  run: (q: { query: jest.Mock; isTransactionActive: boolean }) => Promise<void>,
  isTransactionActive: boolean,
): Promise<string> => {
  const query = jest.fn().mockResolvedValue([]);
  await run({ query, isTransactionActive });
  return query.mock.calls.map(([statement]) => statement as string).join('\n');
};

const cases: ReadonlyArray<[string, (q: never) => Promise<void>, string[]]> = [
  [
    'PaymentChildForeignKeyIndexes',
    (q) => new PaymentChildForeignKeyIndexes1730180000000().down(q),
    ['IDX_invoice_items_invoice', 'IDX_transactions_payment', 'IDX_refunds_payment'],
  ],
  [
    'OutboxPublishedPurgeIndex',
    (q) => new OutboxPublishedPurgeIndex1730182000000().down(q),
    ['ix_outbox_published_at'],
  ],
];

describe.each(cases)('%s down()', (_name, down, indexes) => {
  it('uses a plain DROP INDEX inside a transaction (how every revert runs)', async () => {
    const sql = await sqlOf((q) => down(q as never), true);
    expect(sql).not.toMatch(/CONCURRENTLY/i);
    for (const index of indexes) {
      expect(sql).toContain(`DROP INDEX IF EXISTS "${index}"`);
    }
  });

  it('keeps the lock-free DROP INDEX CONCURRENTLY outside a transaction', async () => {
    const sql = await sqlOf((q) => down(q as never), false);
    for (const index of indexes) {
      expect(sql).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${index}"`);
    }
  });
});

describe('the CONCURRENTLY indexes are still built outside a transaction', () => {
  it.each([
    ['PaymentChildForeignKeyIndexes', new PaymentChildForeignKeyIndexes1730180000000()],
    ['OutboxPublishedPurgeIndex', new OutboxPublishedPurgeIndex1730182000000()],
  ])('%s', (_name, migration) => {
    expect(migration.transaction).toBe(false);
  });
});
