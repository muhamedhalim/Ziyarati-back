import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The per-tenant storage ledger (subscription audit 2026-11-11, SUB-09).
 *
 * Storage quota used to be judged on `file_uploads.file_size`, a number the
 * CLIENT declared, while the real object store was never metered at all. The
 * ledger records what the SERVER actually put in the bucket:
 *
 *  - `tenant_storage_objects` — one row per stored object, keyed by its S3 key
 *    (`<tenantId>/<docType>/<uuid>.<ext>`). The key is the identity, so a retried
 *    or duplicated event can never count an object twice (`ON CONFLICT DO
 *    NOTHING`), and a delete decrements only an object that was still counted.
 *    State machine: RESERVED (bytes held while the PUT is in flight) → LIVE
 *    (the PUT succeeded / the object was found in the bucket) → DELETED.
 *  - `tenant_storage_usage` — the running total per tenant, kept in the SAME
 *    transaction as the row change, and the per-tenant mutex that serialises
 *    concurrent uploads (`SELECT … FOR UPDATE`), so N uploads at the limit
 *    admit exactly what fits. The reconciliation job verifies it against both
 *    the object rows and the bucket itself.
 *
 * ADDITIVE: two new tables, nothing existing is altered. No data is backfilled
 * here — existing production objects are brought in by the operator-run,
 * resumable backfill (`scripts/storage-ledger.ts`), never by a migration.
 */
export class TenantStorageLedger1730176000000 implements MigrationInterface {
  name = 'TenantStorageLedger1730176000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "tenant_storage_objects" (
        "storage_key" text NOT NULL,
        "tenant_id" uuid NOT NULL,
        "size_bytes" bigint NOT NULL,
        "state" character varying(12) NOT NULL,
        "source" character varying(12) NOT NULL DEFAULT 'upload',
        "doc_type" character varying(80),
        "sha256" character varying(64),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "confirmed_at" TIMESTAMP WITH TIME ZONE,
        "deleted_at" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_tenant_storage_objects" PRIMARY KEY ("storage_key"),
        CONSTRAINT "CHK_tenant_storage_objects_size" CHECK ("size_bytes" >= 0),
        CONSTRAINT "CHK_tenant_storage_objects_state" CHECK ("state" IN ('RESERVED', 'LIVE', 'DELETED')),
        CONSTRAINT "CHK_tenant_storage_objects_source" CHECK ("source" IN ('upload', 'backfill')),
        CONSTRAINT "CHK_tenant_storage_objects_prefix" CHECK (left("storage_key", 37) = "tenant_id"::text || '/'),
        CONSTRAINT "FK_tenant_storage_objects_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants"("id") ON DELETE CASCADE
      )
    `);
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_tenant_storage_objects_tenant_state"
      ON "tenant_storage_objects" ("tenant_id", "state")
    `);
    // The reservation sweep looks for RESERVED rows older than a few minutes.
    await q.query(`
      CREATE INDEX IF NOT EXISTS "IX_tenant_storage_objects_reserved"
      ON "tenant_storage_objects" ("created_at") WHERE "state" = 'RESERVED'
    `);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "tenant_storage_usage" (
        "tenant_id" uuid NOT NULL,
        "bytes" bigint NOT NULL DEFAULT 0,
        "objects" integer NOT NULL DEFAULT 0,
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_tenant_storage_usage" PRIMARY KEY ("tenant_id"),
        CONSTRAINT "CHK_tenant_storage_usage_bytes" CHECK ("bytes" >= 0),
        CONSTRAINT "CHK_tenant_storage_usage_objects" CHECK ("objects" >= 0),
        CONSTRAINT "FK_tenant_storage_usage_tenant" FOREIGN KEY ("tenant_id")
          REFERENCES "tenants"("id") ON DELETE CASCADE
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "tenant_storage_usage"`);
    await q.query(`DROP TABLE IF EXISTS "tenant_storage_objects"`);
  }
}
