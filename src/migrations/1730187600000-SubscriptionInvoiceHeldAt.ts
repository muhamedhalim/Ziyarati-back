import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Plan-fit activation gate: `subscription_invoices.held_at`.
 *
 * Set when a captured payment is booked (the invoice is PAID) but its plan is not
 * applied because the clinic's usage no longer fits it; cleared when the held
 * payment is applied. NULL for every existing invoice, so no backfill.
 *
 * Additive and idempotent. `down()` drops the column; invoices are untouched.
 */
export class SubscriptionInvoiceHeldAt1730187600000 implements MigrationInterface {
  name = 'SubscriptionInvoiceHeldAt1730187600000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_invoices" ADD COLUMN IF NOT EXISTS "held_at" timestamptz`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "subscription_invoices" DROP COLUMN IF EXISTS "held_at"`,
    );
  }
}
