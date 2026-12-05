import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T021 (data-model.md §3) — finds a verified patient's clinic records by phone
 * across clinics (`PatientLinkingService`, task T025) without a sequential scan of `customers`.
 * Stored numbers come in several spellings, so the index is on their digits only; the lookup
 * compares against the digit forms of the verified E.164 number.
 *
 * Purely additive, built CONCURRENTLY (no write lock), so it runs outside a transaction. A failed
 * concurrent build leaves an INVALID index, which is dropped so a re-run can rebuild it (same
 * pattern as OutboxPublishedPurgeIndex1730182000000).
 */
const NAME = 'IDX_customers_phone_digits';

export class CustomersPhoneDigitsIndex1730190600000 implements MigrationInterface {
  name = 'CustomersPhoneDigitsIndex1730190600000';
  public transaction = false;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${NAME}" ON "customers" ((regexp_replace("phone", '\\D', '', 'g'))) WHERE "deleted_at" IS NULL`,
    );
    const [row] = await q.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)`,
      [`public."${NAME}"`],
    );
    if (!row?.indisvalid) {
      await q.query(`DROP INDEX CONCURRENTLY IF EXISTS "${NAME}"`);
      throw new Error(
        `Spec 022: "${NAME}" was not built validly (a CONCURRENTLY build failed partway). It was dropped; re-run the migration.`,
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      q.isTransactionActive
        ? `DROP INDEX IF EXISTS "${NAME}"`
        : `DROP INDEX CONCURRENTLY IF EXISTS "${NAME}"`,
    );
  }
}
