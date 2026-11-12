import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `subscription_invoice_lines` — the itemised breakdown of a subscription
 * invoice (subscription audit 2026-11-11, SUB-04, owner decision D3).
 *
 * A first invoice used to be one number (the plan price). At activation a clinic
 * that used more than the plan includes during its free trial also pays for that
 * overage, and must see exactly what it is paying for. One row per charged item:
 *   - kind `PLAN`           — the plan price itself;
 *   - kind `TRIAL_OVERAGE`  — one item the trial used above the plan's limit,
 *                             priced at the catalog unit price AT ISSUE TIME
 *                             (snapshotted: a later catalog edit never rewrites
 *                             an issued invoice).
 * `invoice.amount` stays the single source of truth for what is charged; the
 * lines are its explanation, and a CHECK-free sum equality is asserted by the
 * code that writes them (one place, one transaction).
 *
 * ADDITIVE: a new table, nothing existing is altered. Money is integer minor
 * units. `ON DELETE CASCADE` from the invoice (a never-paid subscription is
 * deleted together with its invoice when issuing it fails). One line per
 * (invoice, kind, item) so a retried write can never double a line.
 */
export class SubscriptionInvoiceLines1730175000000 implements MigrationInterface {
  name = 'SubscriptionInvoiceLines1730175000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "subscription_invoice_lines" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "invoice_id" uuid NOT NULL,
        "tenant_id" uuid NOT NULL,
        "kind" character varying(16) NOT NULL,
        "item_key" character varying(64) NOT NULL DEFAULT '',
        "item_kind" character varying(16),
        "used" bigint NOT NULL DEFAULT 0,
        "included" bigint NOT NULL DEFAULT 0,
        "overage" bigint NOT NULL DEFAULT 0,
        "units" bigint NOT NULL DEFAULT 1,
        "unit_size" bigint NOT NULL DEFAULT 1,
        "unit_price_minor" bigint NOT NULL DEFAULT 0,
        "amount_minor" bigint NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_subscription_invoice_lines" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_subscription_invoice_lines_kind" CHECK ("kind" IN ('PLAN', 'TRIAL_OVERAGE')),
        CONSTRAINT "CHK_subscription_invoice_lines_amount" CHECK ("amount_minor" >= 0),
        CONSTRAINT "FK_subscription_invoice_lines_invoice" FOREIGN KEY ("invoice_id")
          REFERENCES "subscription_invoices"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_subscription_invoice_lines_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_subscription_invoice_lines_item"
      ON "subscription_invoice_lines" ("invoice_id", "kind", "item_key")
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_subscription_invoice_lines_tenant"
      ON "subscription_invoice_lines" ("tenant_id")
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "subscription_invoice_lines"`);
  }
}
