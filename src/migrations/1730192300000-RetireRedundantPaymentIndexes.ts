import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit, completion task — payments / transactions / refunds (R-03, R-05, R-06, R-14).
 * Evidence: specs/database-indexing-audit/19-completion-implementation-report.md and
 * 22-performance-validation-report.md (EXPLAIN (ANALYZE, BUFFERS) on the synthetic
 * multi-tenant dataset, before and without each index).
 *
 * - R-03 payments ("tenantId", status): every lookup plans onto
 *   idx_payments_settlement_claim / idx_payments_tenant_purpose_status with equal or fewer buffers.
 * - R-14 payments (settlement_status): global low-cardinality index; the only readers
 *   (payment list filter, settlement claim) are tenant-scoped and use tenant-leading indexes.
 * - R-05 transactions ("paymentId") and R-06 refunds ("paymentId"): leftmost prefixes of
 *   idx_txn_payment ("paymentId", created_at) and idx_refund_payment_status ("paymentId", status),
 *   which also serve the payments FK checks. Those supersets are bootstrap-re-asserted and stay.
 *
 * Every drop is GUARDED against an unverified production schema:
 *  - an index that backs a constraint (PK / UNIQUE / EXCLUDE) is never dropped;
 *  - when a covering index is named, it must exist and be valid first;
 *  otherwise the index is kept and a warning explains why (re-run after fixing).
 * `CONCURRENTLY` (`transaction = false`): no write blocking on populated tables.
 * `down()` re-creates each index with its exact pre-migration definition (plain
 * CREATE: TypeORM's revert path runs `down()` inside a transaction).
 */
export const RETIRED_PAYMENT_INDEXES: ReadonlyArray<{
  name: string;
  coveredBy: string | null;
  drop: string;
  restore: string;
}> = [
  {
    name: 'IDX_63a284e4446aa8efee9dff1ea8',
    coveredBy: 'idx_payments_settlement_claim',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_63a284e4446aa8efee9dff1ea8"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_63a284e4446aa8efee9dff1ea8" ON "payments" ("tenantId", "status")`,
  },
  {
    name: 'IDX_payments_settlement_status',
    coveredBy: null,
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_payments_settlement_status"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_payments_settlement_status" ON "payments" ("settlement_status")`,
  },
  {
    name: 'IDX_transactions_payment',
    coveredBy: 'idx_txn_payment',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_transactions_payment"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_transactions_payment" ON "transactions" ("paymentId")`,
  },
  {
    name: 'IDX_refunds_payment',
    coveredBy: 'idx_refund_payment_status',
    drop: `DROP INDEX CONCURRENTLY IF EXISTS "IDX_refunds_payment"`,
    restore: `CREATE INDEX IF NOT EXISTS "IDX_refunds_payment" ON "refunds" ("paymentId")`,
  },
];

export class RetireRedundantPaymentIndexes1730192300000 implements MigrationInterface {
  name = 'RetireRedundantPaymentIndexes1730192300000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    for (const idx of RETIRED_PAYMENT_INDEXES) {
      const [state] = await q.query(
        `SELECT
           (SELECT count(*) FROM pg_class WHERE relname = $1 AND relkind = 'i')::int AS present,
           (SELECT count(*) FROM pg_constraint WHERE conindid = (SELECT oid FROM pg_class WHERE relname = $1 AND relkind = 'i'))::int AS backs_constraint,
           (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
             WHERE c.relname = $2 AND i.indisvalid)::int AS cover_valid`,
        [idx.name, idx.coveredBy ?? ''],
      );
      if (!state?.present) continue;
      if (state.backs_constraint > 0) {
        console.warn(
          `RetireRedundantPaymentIndexes1730192300000: "${idx.name}" backs a constraint here; kept.`,
        );
        continue;
      }
      if (idx.coveredBy && !state.cover_valid) {
        console.warn(
          `RetireRedundantPaymentIndexes1730192300000: covering index "${idx.coveredBy}" missing or invalid; "${idx.name}" kept.`,
        );
        continue;
      }
      await q.query(idx.drop);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const idx of [...RETIRED_PAYMENT_INDEXES].reverse()) {
      await q.query(idx.restore);
    }
  }
}
