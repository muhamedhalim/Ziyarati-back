import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Refunding an invoice by service:
 *
 *  - `refunds.invoiceId`     the invoice a refund returns services of;
 *  - `refunds.request_hash`  fingerprint of the invoice-refund request, so a
 *                            reused Idempotency-Key is detected;
 *  - `refund_items`          the invoice lines a refund returned and the part of
 *                            its amount for each.
 *
 * Additive and idempotent, with no backfill: existing refunds name no services
 * and stay as they are. Constraint names are the ones TypeORM derives from the
 * entities. `down()` REFUSES once a refund names a service (that fact cannot be
 * re-derived) unless `FINANCE_MIGRATION_FORCE_DOWN=true`.
 */
export class InvoiceRefunds1730188000000 implements MigrationInterface {
  name = 'InvoiceRefunds1730188000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "invoiceId" uuid`,
    );
    await q.query(
      `ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "request_hash" character varying(64)`,
    );
    await this.addForeignKey(
      q,
      'refunds',
      'FK_4b9738fbae40b9c9293adc40e5a',
      `FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_refunds_invoice" ON "refunds" ("invoiceId") WHERE "invoiceId" IS NOT NULL`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "refund_items" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "amount" numeric(14,2) NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "tenantId" uuid NOT NULL,
        "refundId" uuid NOT NULL,
        "invoiceItemId" uuid NOT NULL,
        CONSTRAINT "UQ_refund_items_refund_item" UNIQUE ("refundId", "invoiceItemId"),
        CONSTRAINT "CHK_refund_items_amount_positive" CHECK ("amount" > 0),
        CONSTRAINT "PK_ef892918375a6101948b90f1140" PRIMARY KEY ("id")
      )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_refund_items_tenant" ON "refund_items" ("tenantId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_refund_items_invoice_item" ON "refund_items" ("invoiceItemId")`,
    );
    await this.addForeignKey(
      q,
      'refund_items',
      'FK_3777e53c4d27856eecf5c4431dc',
      `FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")`,
    );
    await this.addForeignKey(
      q,
      'refund_items',
      'FK_52e8cb62be2884dde2eef2eb1c4',
      `FOREIGN KEY ("refundId") REFERENCES "refunds"("id") ON DELETE CASCADE`,
    );
    await this.addForeignKey(
      q,
      'refund_items',
      'FK_2295c8b1c26a719ce6d3bbba2cd',
      `FOREIGN KEY ("invoiceItemId") REFERENCES "invoice_items"("id")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.FINANCE_MIGRATION_FORCE_DOWN !== 'true') {
      const used: unknown[] = await q.query(
        `SELECT 1 FROM "refund_items" LIMIT 1`,
      );
      if (used.length > 0) {
        throw new Error(
          'InvoiceRefunds: refunds already name services. Set FINANCE_MIGRATION_FORCE_DOWN=true to discard them.',
        );
      }
    }
    await q.query(`DROP TABLE IF EXISTS "refund_items"`);
    await q.query(`DROP INDEX IF EXISTS "IDX_refunds_invoice"`);
    await q.query(
      `ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "FK_4b9738fbae40b9c9293adc40e5a"`,
    );
    await q.query(`ALTER TABLE "refunds" DROP COLUMN IF EXISTS "request_hash"`);
    await q.query(`ALTER TABLE "refunds" DROP COLUMN IF EXISTS "invoiceId"`);
  }

  private async addForeignKey(
    q: QueryRunner,
    table: string,
    name: string,
    definition: string,
  ): Promise<void> {
    const exists: unknown[] = await q.query(
      `SELECT 1 FROM pg_constraint WHERE conname = $1`,
      [name],
    );
    if (exists.length > 0) return;
    await q.query(
      `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition}`,
    );
  }
}
