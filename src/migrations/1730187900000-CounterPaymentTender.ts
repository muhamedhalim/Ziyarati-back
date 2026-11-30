import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Counter checkout details on `payments`:
 *
 *  - `card_type`        mada / gcc / visa / mastercard, as selected for an
 *                       in-clinic card payment;
 *  - `amount_received`  cash handed over by the customer;
 *  - `change_due`       cash returned: `amount_received - amount`.
 *
 * All three are nullable with no default and no backfill: existing payments
 * stay as they are (their card type and tender were never captured), and
 * `amount` keeps its meaning — the money applied to the invoice.
 *
 * Additive and idempotent. `down()` drops the constraints and columns, and with
 * them whatever was recorded in them.
 */
export class CounterPaymentTender1730187900000 implements MigrationInterface {
  name = 'CounterPaymentTender1730187900000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "card_type" character varying(16)`,
    );
    await q.query(
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "amount_received" numeric(14,2)`,
    );
    await q.query(
      `ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "change_due" numeric(14,2)`,
    );
    await this.addCheck(
      q,
      'CHK_payments_card_type',
      `"card_type" IS NULL OR "card_type" IN ('mada', 'gcc', 'visa', 'mastercard')`,
    );
    await this.addCheck(
      q,
      'CHK_payments_cash_tender',
      `("amount_received" IS NULL AND "change_due" IS NULL) OR ("amount_received" IS NOT NULL AND "change_due" IS NOT NULL AND "change_due" >= 0 AND "amount_received" = "amount" + "change_due")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "CHK_payments_cash_tender"`,
    );
    await q.query(
      `ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "CHK_payments_card_type"`,
    );
    await q.query(`ALTER TABLE "payments" DROP COLUMN IF EXISTS "change_due"`);
    await q.query(
      `ALTER TABLE "payments" DROP COLUMN IF EXISTS "amount_received"`,
    );
    await q.query(`ALTER TABLE "payments" DROP COLUMN IF EXISTS "card_type"`);
  }

  private async addCheck(
    q: QueryRunner,
    name: string,
    expression: string,
  ): Promise<void> {
    const exists: unknown[] = await q.query(
      `SELECT 1 FROM pg_constraint WHERE conname = $1`,
      [name],
    );
    if (exists.length > 0) return;
    await q.query(
      `ALTER TABLE "payments" ADD CONSTRAINT "${name}" CHECK (${expression})`,
    );
  }
}
