import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T030 (data-model.md §6, contract `marketplace-listing.md`) — a clinic's marketplace
 * listing and its decision history. Listing status is its own axis: independent of the tenant's
 * platform approval (`tenants.approval_status`), its subscription (`public_discovery_locked`) and its
 * own booking toggle (`tenant_settings.public_booking_enabled`). The public gate
 * (`clinicIsMarketplaceApproved`) reads only `status = 'APPROVED'`, and only while
 * `MARKETPLACE_LISTING_APPROVAL_ENFORCED` is on.
 *
 * GRANDFATHER STEP (FR-L005): every clinic the marketplace offers at migration time — the exact
 * eligibility predicate of `public-discovery.service.ts` before the listing gate — gets an APPROVED
 * listing and a GRANDFATHERED event, so nothing disappears when enforcement is switched on. Every
 * other live clinic gets a DRAFT row. Clinics created later get their row on first use (DRAFT).
 * Re-running is a no-op (`ON CONFLICT DO NOTHING`, events only for listings this run created).
 *
 * Additive; `down()` drops both tables.
 */
export class MarketplaceListings1730190700000 implements MigrationInterface {
  name = 'MarketplaceListings1730190700000';

  static readonly STATUSES = [
    'DRAFT',
    'PENDING_REVIEW',
    'CHANGES_REQUESTED',
    'APPROVED',
    'REJECTED',
    'SUSPENDED',
  ] as const;

  static readonly ACTIONS = [
    'SUBMITTED',
    'APPROVED',
    'REJECTED',
    'CHANGES_REQUESTED',
    'SUSPENDED',
    'REINSTATED',
    'GRANDFATHERED',
  ] as const;

  public async up(q: QueryRunner): Promise<void> {
    const statuses = MarketplaceListings1730190700000.STATUSES.map(
      (s) => `'${s}'`,
    ).join(', ');
    const actions = MarketplaceListings1730190700000.ACTIONS.map(
      (s) => `'${s}'`,
    ).join(', ');

    await q.query(`
      CREATE TABLE IF NOT EXISTS "clinic_marketplace_listings" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenant_id" uuid NOT NULL,
        "status" varchar(24) NOT NULL DEFAULT 'DRAFT',
        "description_ar" text,
        "description_en" text,
        "cover_storage_key" varchar,
        "submitted_at" timestamptz,
        "decided_at" timestamptz,
        "decided_by" uuid,
        "decision_reason" text,
        "requested_items" jsonb,
        "readiness_snapshot" jsonb,
        "needs_recheck" boolean NOT NULL DEFAULT false,
        "version" integer NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_clinic_marketplace_listings" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_clinic_marketplace_listings_tenant" UNIQUE ("tenant_id"),
        CONSTRAINT "FK_clinic_marketplace_listings_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_clinic_marketplace_listings_status" CHECK ("status" IN (${statuses}))
      )
    `);
    // The public gate's lookup: tenant + APPROVED. The unique index already serves `tenant_id = ?`;
    // this one serves the admin queue (status filter, newest first).
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_clinic_marketplace_listings_status"
         ON "clinic_marketplace_listings" ("status", "updated_at")`,
    );

    await q.query(`
      CREATE TABLE IF NOT EXISTS "clinic_marketplace_listing_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenant_id" uuid NOT NULL,
        "action" varchar(24) NOT NULL,
        "from_status" varchar(24),
        "to_status" varchar(24) NOT NULL,
        "reason" text,
        "acted_by" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_clinic_marketplace_listing_events" PRIMARY KEY ("id"),
        CONSTRAINT "FK_clinic_marketplace_listing_events_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants" ("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_clinic_marketplace_listing_events_action" CHECK ("action" IN (${actions}))
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_clinic_marketplace_listing_events_tenant"
         ON "clinic_marketplace_listing_events" ("tenant_id", "created_at")`,
    );

    // ── Grandfather (FR-L005) ────────────────────────────────────────────────────────────────
    // The predicate is restated here on purpose: a migration must not import application code
    // whose rules may change after it ran. It is `ELIGIBLE_CLINIC` as of this migration.
    await q.query(`
      WITH eligible AS (
        SELECT t.id
          FROM tenants t
          LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
         WHERE t.approval_status = 'APPROVED'
           AND t.is_active = true
           AND t.deleted_at IS NULL
           AND COALESCE(ts.public_booking_enabled, false) = true
           AND NOT EXISTS (SELECT 1 FROM public_discovery_locked pdl WHERE pdl.tenant_id = t.id)
      ), created AS (
        INSERT INTO "clinic_marketplace_listings" ("tenant_id", "status", "decided_at", "decision_reason")
        SELECT e.id, 'APPROVED', now(), 'grandfathered' FROM eligible e
        ON CONFLICT ("tenant_id") DO NOTHING
        RETURNING "tenant_id"
      )
      INSERT INTO "clinic_marketplace_listing_events" ("tenant_id", "action", "from_status", "to_status", "reason")
      SELECT c."tenant_id", 'GRANDFATHERED', NULL, 'APPROVED',
             'Offered on the marketplace when listing approval was introduced'
        FROM created c
    `);
    await q.query(`
      INSERT INTO "clinic_marketplace_listings" ("tenant_id", "status")
      SELECT t.id, 'DRAFT' FROM tenants t WHERE t.deleted_at IS NULL
      ON CONFLICT ("tenant_id") DO NOTHING
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "clinic_marketplace_listing_events"`);
    await q.query(`DROP TABLE IF EXISTS "clinic_marketplace_listings"`);
  }
}
