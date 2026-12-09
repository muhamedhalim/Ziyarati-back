import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database indexing audit 2026-12-09, roadmap step P2 (finding T-07).
 * See specs/database-indexing-audit/06-tenant-indexing-analysis.md §5.
 *
 * `payments.idempotency_key` was unique across every clinic
 * (`UQ_59dcef70bd19850783c84f840e5`, BaselineSchema). The API documents the key
 * as per tenant (`CreatePaymentDto.idempotencyKey`), and `PaymentService.create`
 * looks up the replay winner with `tenant = :tenantId AND idempotency_key = :key`.
 * If two clinics sent the same client key, the second clinic's insert hit the
 * global unique, the tenant-scoped winner lookup found nothing, and the payment
 * failed because of another clinic's data.
 *
 * After this migration the key is unique per tenant
 * (`UQ_payments_tenant_idempotency_key`), matching `refunds.uq_refund_idem`.
 * Tenant-embedding keys (`counter:<tenant>:…`, `mp:<tenant>:…`, `rp:<uuid>`)
 * stay unique under either scope, and `invoice-collection.ts#findPaymentByKey`
 * is now tenant-scoped too.
 *
 * Order matters:
 *  1. Build the tenant-scoped unique index CONCURRENTLY and check it is valid.
 *     It cannot meet duplicates: the global unique already guarantees that no
 *     two rows share a key.
 *  2. Only then drop the global unique. It is found from the catalog by
 *     definition (a non-partial unique on exactly `idempotency_key`), not by
 *     its hash name, because production's name has never been verified.
 *     `lock_timeout` keeps the brief ACCESS EXCLUSIVE lock of `DROP CONSTRAINT`
 *     from queueing behind a long transaction and stalling payments. On
 *     timeout the migration fails and can simply be re-run.
 */
const NEW_INDEX = 'UQ_payments_tenant_idempotency_key';
const LEGACY_CONSTRAINT = 'UQ_59dcef70bd19850783c84f840e5';

/** Unique constraints and unique indexes on payments keyed exactly on (idempotency_key), no predicate. */
const GLOBAL_KEY_GUARDS_SQL = `
  SELECT ci.relname AS index_name, con.conname AS constraint_name
    FROM pg_index i
    JOIN pg_class ci ON ci.oid = i.indexrelid
    LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.conrelid = i.indrelid
   WHERE i.indrelid = '"payments"'::regclass
     AND i.indisunique
     AND i.indpred IS NULL
     AND i.indexprs IS NULL
     AND i.indnkeyatts = 1
     AND i.indkey[0] = (SELECT attnum FROM pg_attribute
                         WHERE attrelid = '"payments"'::regclass AND attname = 'idempotency_key')
`;

export class PaymentsTenantScopedIdempotency1730191900000 implements MigrationInterface {
  name = 'PaymentsTenantScopedIdempotency1730191900000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_payments_tenant_idempotency_key" ` +
        `ON "payments" ("tenantId", "idempotency_key") WHERE "idempotency_key" IS NOT NULL`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${NEW_INDEX}"'::regclass`,
    );
    if (!row?.indisvalid) {
      throw new Error(
        `PaymentsTenantScopedIdempotency: "${NEW_INDEX}" is NOT valid, so the global ` +
          'idempotency unique was kept. Drop the invalid index and re-run this migration.',
      );
    }

    const guards: Array<{ index_name: string; constraint_name: string | null }> =
      await q.query(GLOBAL_KEY_GUARDS_SQL);
    for (const g of guards) {
      if (g.constraint_name) {
        await q.query(`SET lock_timeout = '5s'`);
        try {
          await q.query(`ALTER TABLE "payments" DROP CONSTRAINT "${g.constraint_name}"`);
        } finally {
          await q.query(`RESET lock_timeout`);
        }
      } else {
        await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "${g.index_name}"`);
      }
    }
  }

  /**
   * Restores the global unique, but only if no two clinics have used the same
   * key since `up`. Rolling back must never fail halfway or delete payments, so
   * a cross-tenant duplicate makes `down` refuse, naming the count.
   */
  public async down(q: QueryRunner): Promise<void> {
    const [dup] = await q.query(
      `SELECT count(*)::int AS n FROM (
         SELECT idempotency_key FROM "payments"
          WHERE idempotency_key IS NOT NULL
          GROUP BY idempotency_key HAVING count(*) > 1) d`,
    );
    if (Number(dup?.n ?? 0) > 0) {
      throw new Error(
        `PaymentsTenantScopedIdempotency down refused: ${dup.n} idempotency key(s) are now ` +
          'used by more than one clinic, so a global unique cannot be restored. Nothing was changed.',
      );
    }
    const existing: unknown[] = await q.query(GLOBAL_KEY_GUARDS_SQL);
    if (existing.length === 0) {
      await q.query(
        `ALTER TABLE "payments" ADD CONSTRAINT "${LEGACY_CONSTRAINT}" UNIQUE ("idempotency_key")`,
      );
    }
    await q.query(`DROP INDEX IF EXISTS "${NEW_INDEX}"`);
  }
}
