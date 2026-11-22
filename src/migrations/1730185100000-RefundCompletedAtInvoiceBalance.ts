import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Financial Management — slice 2, "sales and collections" schema (spec 018,
 * data-model §1, research R3/R4/R6, task T019).
 *
 * Schema only. NO figure changes until the code that reads these columns ships
 * (T022 stamps `completed_at` / `invoice_effect`; the backfill scripts fill
 * history; `balance_due` is written by `syncInvoiceBalance` in the receivables
 * phase). Every column is nullable or defaulted, so existing rows and old code
 * keep working while this is deployed first.
 *
 *  - `refunds.completed_at` — the instant a refund became SUCCEEDED/FAILED.
 *    Q1 dates a refund by when the money went back, which no column recorded.
 *  - `refunds.invoice_effect` ('CREDIT' | 'RETURN', NULL = legacy) — was the
 *    linked invoice fully paid when the refund completed? Drives the OD-2
 *    balance rule and the OD-12 refund class. NULL is treated as CREDIT.
 *    (`refunds.treasury_account_id` is NOT added here: its FK target ships with
 *    the treasury tables in slice 3.)
 *  - `invoices.balance_due` — the single stored receivable (R4).
 *  - `invoices.voided_at | void_reason | voided_by_user_id` — OD-3 void of an
 *    unpaid clinic invoice, and the dated reversal of a non-visit sale.
 *  - `IDX_payments_clinic_money_events` — the gross-collections predicate now
 *    includes fully REFUNDED payments, which the existing partial index
 *    `IDX_payments_sales_paid_at` excludes.
 *  - `IDX_refunds_completed_at` — refunds by period.
 *
 * PRODUCTION LOCK RISK: both indexes are built `CONCURRENTLY` (no write lock on
 * `payments` / `refunds`), which cannot run in a transaction block, hence
 * `transaction = false` for THIS migration only (same pattern as
 * `AuthTokenIndexes1730057100000`). Every statement is idempotent so a failed
 * run can simply be re-run. A CONCURRENTLY build that fails partway leaves an
 * INVALID index that silently does nothing, so validity is checked, not
 * assumed. Run off-peak on large tenants; an invalid index must be dropped and
 * the migration re-run (docs/runbooks/finance-scripts.md).
 *
 * `down()` REFUSES once any `completed_at`, `invoice_effect`, non-zero
 * `balance_due` or void marker exists — dropping those columns would destroy
 * facts that cannot be re-derived — unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 * It drops indexes non-concurrently (TypeORM wraps a revert in a transaction
 * regardless of `transaction = false`; DROP only unlinks metadata).
 */
export class RefundCompletedAtInvoiceBalance1730185100000
  implements MigrationInterface
{
  name = 'RefundCompletedAtInvoiceBalance1730185100000';
  public transaction = false;

  private static readonly INDEXES: ReadonlyArray<{
    name: string;
    ddl: string;
  }> = [
    {
      name: 'IDX_payments_clinic_money_events',
      ddl: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_payments_clinic_money_events"
              ON "payments" ("tenantId", "paid_at")
              WHERE "status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
                AND "purpose" IN ('BOOKING', 'MANUAL')
                AND "deleted_at" IS NULL`,
    },
    {
      name: 'IDX_refunds_completed_at',
      ddl: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_refunds_completed_at"
              ON "refunds" ("tenantId", "completed_at")
              WHERE "status" = 'SUCCEEDED'`,
    },
  ];

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "completed_at" timestamptz NULL`,
    );
    await q.query(
      `ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "invoice_effect" varchar(8) NULL`,
    );
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'CHK_refunds_invoice_effect'
        ) THEN
          ALTER TABLE "refunds" ADD CONSTRAINT "CHK_refunds_invoice_effect"
            CHECK ("invoice_effect" IS NULL OR "invoice_effect" IN ('CREDIT', 'RETURN'));
        END IF;
      END $$
    `);

    await q.query(
      `ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "balance_due" decimal(14,2) NOT NULL DEFAULT 0`,
    );
    await q.query(
      `ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "voided_at" timestamptz NULL`,
    );
    await q.query(
      `ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "void_reason" text NULL`,
    );
    await q.query(
      `ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "voided_by_user_id" uuid NULL`,
    );

    for (const index of RefundCompletedAtInvoiceBalance1730185100000.INDEXES) {
      await q.query(index.ddl);
      // Never assume a CONCURRENTLY build succeeded — an invalid index
      // accelerates nothing while looking present.
      const [row] = (await q.query(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = '"${index.name}"'::regclass`,
      )) as Array<{ indisvalid: boolean } | undefined>;
      if (!row?.indisvalid) {
        throw new Error(
          `"${index.name}" was created but is NOT valid — the CONCURRENTLY build ` +
            `failed partway. DROP INDEX "${index.name}", investigate, and re-run the migration.`,
        );
      }
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const [row] = (await q.query(`
        SELECT
          (SELECT COUNT(*) FROM "refunds"
            WHERE "completed_at" IS NOT NULL OR "invoice_effect" IS NOT NULL)::int AS refunds,
          (SELECT COUNT(*) FROM "invoices"
            WHERE "balance_due" <> 0 OR "voided_at" IS NOT NULL
               OR "void_reason" IS NOT NULL OR "voided_by_user_id" IS NOT NULL)::int AS invoices
      `)) as Array<{ refunds: number; invoices: number }>;
      if (row.refunds > 0 || row.invoices > 0) {
        throw new Error(
          `RefundCompletedAtInvoiceBalance down refused: ${row.refunds} refund(s) carry a ` +
            `completion date or invoice effect and ${row.invoices} invoice(s) carry a stored ` +
            `balance or void marker. Dropping the columns would destroy facts that cannot be ` +
            `re-derived. Set FINANCE_MIGRATION_FORCE_DOWN=true to override.`,
        );
      }
    }

    for (const index of RefundCompletedAtInvoiceBalance1730185100000.INDEXES) {
      await q.query(`DROP INDEX IF EXISTS "${index.name}"`);
    }
    await q.query(
      `ALTER TABLE "invoices" DROP COLUMN IF EXISTS "voided_by_user_id"`,
    );
    await q.query(`ALTER TABLE "invoices" DROP COLUMN IF EXISTS "void_reason"`);
    await q.query(`ALTER TABLE "invoices" DROP COLUMN IF EXISTS "voided_at"`);
    await q.query(`ALTER TABLE "invoices" DROP COLUMN IF EXISTS "balance_due"`);
    await q.query(
      `ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "CHK_refunds_invoice_effect"`,
    );
    await q.query(
      `ALTER TABLE "refunds" DROP COLUMN IF EXISTS "invoice_effect"`,
    );
    await q.query(`ALTER TABLE "refunds" DROP COLUMN IF EXISTS "completed_at"`);
  }
}
