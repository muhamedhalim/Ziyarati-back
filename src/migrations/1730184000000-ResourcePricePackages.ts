import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Add-on packages (2026-11-18 add-on reorganisation).
 *
 * The admin no longer sets a per-unit price: each fixed add-on type carries one
 * or more PACKAGES with a quantity and a total price typed directly by the admin
 * (no price is ever derived from a quantity).
 *
 *  1. `resource_price_packages` — one row per package. Money in integer minor
 *     units; quantity and price must both be > 0 (CHECK); one live package per
 *     (add-on, quantity, currency).
 *  2. `resource_purchases.packageId` / `package_quantity` — the purchase
 *     snapshot's provenance. Every financial field a purchase is paid and
 *     entitled from is still on the purchase row itself, so later package edits
 *     never alter a purchase. Existing purchases keep NULL here (they were made
 *     under per-unit pricing and remain valid exactly as recorded).
 *  3. Only six add-ons are offered. That is enforced in CODE
 *     (`OFFERED_ADDON_ITEM_KEYS`): rows for the other registry items are hidden
 *     from the admin page and never purchasable, but deliberately NOT
 *     deactivated here — the trial activation quote (`TrialUsageService`)
 *     prices trial overage from active catalog rows' per-unit price, and
 *     flipping them would silently change what a clinic is invoiced.
 *  4. Continuity: an offered add-on that is ACTIVE and priced today gets one
 *     package equal to its current minimum purchase (min_quantity lots at the
 *     current per-lot price), so it stays purchasable at the same price after
 *     the deploy. Storage is skipped (it has never been sellable).
 *
 * ADDITIVE and idempotent (IF NOT EXISTS / NOT EXISTS guards). No price of any
 * existing purchase or upgrade request is touched.
 */
export class ResourcePricePackages1730184000000 implements MigrationInterface {
  name = 'ResourcePricePackages1730184000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "resource_price_packages" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "catalogItemId" uuid NOT NULL,
        "item_key" character varying(64) NOT NULL,
        "quantity" bigint NOT NULL,
        "total_price_minor" bigint NOT NULL,
        "currency" character varying(3) NOT NULL DEFAULT 'SAR',
        "is_active" boolean NOT NULL DEFAULT true,
        "sort_order" integer NOT NULL DEFAULT 0,
        "archived_at" TIMESTAMP WITH TIME ZONE,
        "updatedById" uuid,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_resource_price_packages" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_resource_price_packages_quantity" CHECK ("quantity" > 0),
        CONSTRAINT "CHK_resource_price_packages_price" CHECK ("total_price_minor" > 0),
        CONSTRAINT "CHK_resource_price_packages_currency" CHECK ("currency" ~ '^[A-Z]{3}$'),
        CONSTRAINT "FK_resource_price_packages_catalog" FOREIGN KEY ("catalogItemId")
          REFERENCES "resource_price_catalog"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_resource_price_packages_updated_by" FOREIGN KEY ("updatedById")
          REFERENCES "users"("id") ON DELETE SET NULL
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_resource_price_packages_item"
      ON "resource_price_packages" ("item_key")
    `);
    await q.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_resource_price_packages_live"
      ON "resource_price_packages" ("item_key", "quantity", "currency")
      WHERE "archived_at" IS NULL
    `);

    await q.query(
      `ALTER TABLE "resource_purchases" ADD COLUMN IF NOT EXISTS "packageId" uuid`,
    );
    await q.query(
      `ALTER TABLE "resource_purchases" ADD COLUMN IF NOT EXISTS "package_quantity" bigint`,
    );
    await q.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'FK_resource_purchases_package'
        ) THEN
          ALTER TABLE "resource_purchases"
            ADD CONSTRAINT "FK_resource_purchases_package" FOREIGN KEY ("packageId")
            REFERENCES "resource_price_packages"("id") ON DELETE SET NULL;
        END IF;
      END $$
    `);

    // Continuity package for each active, priced, offered count/credit add-on
    // (raw units per package quantity is 1 for all five, so quantity = lots × unit_size).
    await q.query(`
      INSERT INTO "resource_price_packages"
        ("catalogItemId", "item_key", "quantity", "total_price_minor", "currency", "is_active", "sort_order")
      SELECT c."id", c."item_key",
             GREATEST(c."min_quantity", 1)::bigint * c."unit_size",
             GREATEST(c."min_quantity", 1)::bigint * c."unit_price_minor",
             c."currency", true, 0
        FROM "resource_price_catalog" c
       WHERE c."is_active" = true
         AND c."unit_price_minor" > 0
         AND c."item_key" IN ('AI_TOKENS', 'APPOINTMENTS', 'branches', 'CAMPAIGNS', 'employees')
         AND c."currency" ~ '^[A-Z]{3}$'
         AND NOT EXISTS (
           SELECT 1 FROM "resource_price_packages" p WHERE p."item_key" = c."item_key"
         )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "resource_purchases" DROP CONSTRAINT IF EXISTS "FK_resource_purchases_package"`,
    );
    await q.query(`ALTER TABLE "resource_purchases" DROP COLUMN IF EXISTS "package_quantity"`);
    await q.query(`ALTER TABLE "resource_purchases" DROP COLUMN IF EXISTS "packageId"`);
    await q.query(`DROP TABLE IF EXISTS "resource_price_packages"`);
  }
}
