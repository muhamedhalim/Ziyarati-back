import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Scheduled service promotions + original-price snapshots (PSR audit 2026-11-08).
 *
 * ADDITIVE ONLY — every column is nullable, every existing row stays NULL and
 * valid, nothing is backfilled and no existing value is changed.
 *
 *  - `services.promo_price / promo_starts_at / promo_ends_at`: an optional,
 *    time-boxed offer. `base_price` stays the official original price and is
 *    never touched by a promotion. The effective price is DERIVED from these
 *    columns and the current instant at every read (`service-pricing.ts`), so
 *    no job has to run for a promotion to start or end on time.
 *  - `services.promo_ended_processed_at`: the claim marker of the idempotent
 *    promotion-boundary sweep (side effects only — never price correctness).
 *  - `appointment_services.original_price`: the base price at booking, beside
 *    the existing `price` (the effective price actually charged).
 *  - `consultation_sales.original_amount`: the visit's undiscounted value, kept
 *    so a later Net Sales layer can be added without rebuilding the ledger.
 *
 * CK_services_promotion_valid: all-or-nothing, price strictly between 0 and the
 * base price, end strictly after start. Every existing row has all three NULL.
 */
export class ServicePromotionsAndSaleSnapshot1730161000000 implements MigrationInterface {
  name = 'ServicePromotionsAndSaleSnapshot1730161000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "services"
        ADD COLUMN IF NOT EXISTS "promo_price" numeric(14,2) NULL,
        ADD COLUMN IF NOT EXISTS "promo_starts_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "promo_ends_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "promo_ended_processed_at" timestamptz NULL
    `);
    await q.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CK_services_promotion_valid') THEN
          ALTER TABLE "services" ADD CONSTRAINT "CK_services_promotion_valid" CHECK (
            ("promo_price" IS NULL AND "promo_starts_at" IS NULL AND "promo_ends_at" IS NULL)
            OR (
              "promo_price" IS NOT NULL AND "promo_starts_at" IS NOT NULL AND "promo_ends_at" IS NOT NULL
              AND "base_price" IS NOT NULL
              AND "promo_price" > 0
              AND "promo_price" < "base_price"
              AND "promo_ends_at" > "promo_starts_at"
            )
          );
        END IF;
      END $$;
    `);
    // The boundary sweep's lookup: promotions that have ended but are unclaimed.
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IDX_services_promo_end_unprocessed"
          ON "services" ("promo_ends_at")
       WHERE "promo_ends_at" IS NOT NULL AND "promo_ended_processed_at" IS NULL
    `);

    await q.query(
      `ALTER TABLE "appointment_services" ADD COLUMN IF NOT EXISTS "original_price" numeric(14,2) NULL`,
    );
    await q.query(
      `ALTER TABLE "consultation_sales" ADD COLUMN IF NOT EXISTS "original_amount" numeric(14,2) NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "consultation_sales" DROP COLUMN IF EXISTS "original_amount"`,
    );
    await q.query(
      `ALTER TABLE "appointment_services" DROP COLUMN IF EXISTS "original_price"`,
    );
    await q.query(`DROP INDEX IF EXISTS "IDX_services_promo_end_unprocessed"`);
    await q.query(
      `ALTER TABLE "services" DROP CONSTRAINT IF EXISTS "CK_services_promotion_valid"`,
    );
    await q.query(`
      ALTER TABLE "services"
        DROP COLUMN IF EXISTS "promo_ended_processed_at",
        DROP COLUMN IF EXISTS "promo_ends_at",
        DROP COLUMN IF EXISTS "promo_starts_at",
        DROP COLUMN IF EXISTS "promo_price"
    `);
  }
}
