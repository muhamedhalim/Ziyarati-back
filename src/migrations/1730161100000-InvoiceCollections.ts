import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Visit invoices with partial payments.
 *
 * ADDITIVE except for one deliberate index drop (see 4). Every new column is
 * nullable or has a default that describes every existing row, nothing is
 * backfilled and no existing value changes. Idempotent (`IF [NOT] EXISTS`).
 *
 *  1. `invoices` gains the visit context (`branchId`, `staffId`, `source`,
 *     `snapshot`) and the collection state (`subtotal_amount`,
 *     `discount_amount`, `paid_amount`, `payment_status`). `paid_amount` and
 *     `payment_status` are DERIVED from the invoice's `payments` rows by ONE
 *     writer (`syncInvoiceBalance`); they are stored for list/filter speed.
 *     Every existing row is a hand-made invoice: `source = 'MANUAL'`.
 *  2. `UQ_invoices_appointment_live` — at most ONE live invoice per visit for
 *     the visit/online sources. A retry, a double click or the Tap webhook
 *     racing the counter can therefore never issue a second invoice. Safe on
 *     existing data: every existing row is MANUAL and excluded.
 *  3. `invoice_items` remembers the service and the undiscounted unit price;
 *     `payments` gains `invoiceId` and `collected_by_user_id`.
 *  4. DROPS `UQ_payments_counter_per_appointment`: it allowed ONE counter
 *     payment per visit, which contradicts several partial payments. The
 *     guarantees now are the invoice row lock, the balance check and the
 *     globally unique `idempotency_key`. `down()` re-creates it only when no
 *     visit has more than one counter payment, otherwise it stops loudly and
 *     deletes nothing.
 */
export class InvoiceCollections1730161100000 implements MigrationInterface {
  name = 'InvoiceCollections1730161100000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "invoices"
        ADD COLUMN IF NOT EXISTS "branchId" uuid NULL,
        ADD COLUMN IF NOT EXISTS "staffId" uuid NULL,
        ADD COLUMN IF NOT EXISTS "source" varchar(24) NOT NULL DEFAULT 'MANUAL',
        ADD COLUMN IF NOT EXISTS "subtotal_amount" numeric(14,2) NULL,
        ADD COLUMN IF NOT EXISTS "discount_amount" numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "paid_amount" numeric(14,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "payment_status" varchar(24) NOT NULL DEFAULT 'UNPAID',
        ADD COLUMN IF NOT EXISTS "issued_by_user_id" uuid NULL,
        ADD COLUMN IF NOT EXISTS "snapshot" jsonb NULL
    `);
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_invoices_branch') THEN
          ALTER TABLE "invoices" ADD CONSTRAINT "FK_invoices_branch"
            FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_invoices_staff') THEN
          ALTER TABLE "invoices" ADD CONSTRAINT "FK_invoices_staff"
            FOREIGN KEY ("staffId") REFERENCES "staff_profiles"("id") ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_invoices_source') THEN
          ALTER TABLE "invoices" ADD CONSTRAINT "CHK_invoices_source"
            CHECK ("source" IN ('MANUAL','VISIT','ONLINE_PAYMENT'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_invoices_payment_status') THEN
          ALTER TABLE "invoices" ADD CONSTRAINT "CHK_invoices_payment_status"
            CHECK ("payment_status" IN ('UNPAID','PARTIALLY_PAID','PAID','PARTIALLY_REFUNDED','REFUNDED','INSURANCE'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CHK_invoices_amounts_non_negative') THEN
          ALTER TABLE "invoices" ADD CONSTRAINT "CHK_invoices_amounts_non_negative"
            CHECK ("discount_amount" >= 0 AND "paid_amount" >= 0);
        END IF;
      END $$;
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_invoices_appointment_live"
         ON "invoices" ("tenantId", "appointmentId")
         WHERE "appointmentId" IS NOT NULL AND "source" <> 'MANUAL'
           AND "status" <> 'VOID' AND "deleted_at" IS NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_invoices_tenant_branch_created"
         ON "invoices" ("tenantId", "branchId", "created_at" DESC)`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_invoices_customer"
         ON "invoices" ("tenantId", "customerId")
         WHERE "customerId" IS NOT NULL`,
    );

    await q.query(`
      ALTER TABLE "invoice_items"
        ADD COLUMN IF NOT EXISTS "serviceId" uuid NULL,
        ADD COLUMN IF NOT EXISTS "original_unit_price" numeric(14,2) NULL
    `);
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_invoice_items_service') THEN
          ALTER TABLE "invoice_items" ADD CONSTRAINT "FK_invoice_items_service"
            FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE SET NULL;
        END IF;
      END $$;
    `);

    await q.query(`
      ALTER TABLE "payments"
        ADD COLUMN IF NOT EXISTS "invoiceId" uuid NULL,
        ADD COLUMN IF NOT EXISTS "collected_by_user_id" uuid NULL
    `);
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_payments_invoice') THEN
          ALTER TABLE "payments" ADD CONSTRAINT "FK_payments_invoice"
            FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL;
        END IF;
      END $$;
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_payments_invoice"
         ON "payments" ("invoiceId") WHERE "invoiceId" IS NOT NULL`,
    );

    // Several counter payments per visit are now the point (partial payments).
    await q.query(
      `DROP INDEX IF EXISTS "public"."UQ_payments_counter_per_appointment"`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [dup] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM (
         SELECT "appointmentId" FROM "payments"
          WHERE "gateway" = 'counter' AND "deleted_at" IS NULL
          GROUP BY "appointmentId" HAVING COUNT(*) > 1
       ) d`,
    )) as [{ c: number }];
    if (Number(dup?.c) > 0) {
      throw new Error(
        `${InvoiceCollections1730161100000.name}: ${dup.c} visit(s) have several counter payments (partial payments) — ` +
          'the one-counter-payment-per-visit index cannot be restored without deleting payments. Nothing was changed.',
      );
    }
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_payments_counter_per_appointment"
         ON "payments" ("appointmentId")
         WHERE "gateway" = 'counter' AND "deleted_at" IS NULL`,
    );

    await q.query(`DROP INDEX IF EXISTS "public"."IDX_payments_invoice"`);
    await q.query(
      `ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "FK_payments_invoice"`,
    );
    await q.query(`
      ALTER TABLE "payments"
        DROP COLUMN IF EXISTS "invoiceId",
        DROP COLUMN IF EXISTS "collected_by_user_id"
    `);

    await q.query(
      `ALTER TABLE "invoice_items" DROP CONSTRAINT IF EXISTS "FK_invoice_items_service"`,
    );
    await q.query(`
      ALTER TABLE "invoice_items"
        DROP COLUMN IF EXISTS "serviceId",
        DROP COLUMN IF EXISTS "original_unit_price"
    `);

    await q.query(`DROP INDEX IF EXISTS "public"."IDX_invoices_customer"`);
    await q.query(
      `DROP INDEX IF EXISTS "public"."IDX_invoices_tenant_branch_created"`,
    );
    await q.query(
      `DROP INDEX IF EXISTS "public"."UQ_invoices_appointment_live"`,
    );
    await q.query(`
      ALTER TABLE "invoices"
        DROP CONSTRAINT IF EXISTS "CHK_invoices_amounts_non_negative",
        DROP CONSTRAINT IF EXISTS "CHK_invoices_payment_status",
        DROP CONSTRAINT IF EXISTS "CHK_invoices_source",
        DROP CONSTRAINT IF EXISTS "FK_invoices_staff",
        DROP CONSTRAINT IF EXISTS "FK_invoices_branch"
    `);
    await q.query(`
      ALTER TABLE "invoices"
        DROP COLUMN IF EXISTS "snapshot",
        DROP COLUMN IF EXISTS "issued_by_user_id",
        DROP COLUMN IF EXISTS "payment_status",
        DROP COLUMN IF EXISTS "paid_amount",
        DROP COLUMN IF EXISTS "discount_amount",
        DROP COLUMN IF EXISTS "subtotal_amount",
        DROP COLUMN IF EXISTS "source",
        DROP COLUMN IF EXISTS "staffId",
        DROP COLUMN IF EXISTS "branchId"
    `);
  }
}
