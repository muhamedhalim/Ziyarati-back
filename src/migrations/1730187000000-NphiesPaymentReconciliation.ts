import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T037 — payment reconciliation and payment notices (data-model D6, D7).
 * A reconciliation is the payer's payment advice. It is NEVER written to `payments`, `refunds`, the Tap tables or treasury:
 * these tables hold no foreign key to any of them (XCV, owner decision; no treasury posting in v1). One reconciliation exists
 * per inbound MessageHeader (a unique key on the inbound message), so a replay is idempotent. `fee_components`,
 * `mismatch_checks`, `mismatch_resolution`, `received_amount` and the confirmation fields are columns of the reconciliation
 * itself (data-model D6); fee components are stored and shown, never netted automatically (R-22). Allocations reference a claim
 * of the same tenant by the tenant-matched composite FK, so the confirmed allocated amount per claim is derivable from the
 * allocations of RECEIPT_CONFIRMED reconciliations (R-31). CHECKs tie the confirmation fields to the status: a confirmed
 * receipt needs the confirming user and the received amount, a difference needs a note, and a resolved mismatch needs the
 * resolving user. A payment notice is one per reconciliation, and a trigger refuses to send it unless the receipt was
 * confirmed without a difference (the PaymentNotice builder is blocked until OQ-PLN-05 for a difference). The notice status
 * values are internal; the NPHIES payment-status code is PENDING MISS-02 and OQ-PLN-03.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesPaymentReconciliation1730187000000 implements MigrationInterface {
  name = 'NphiesPaymentReconciliation1730187000000';

  private static readonly TABLES = [
    'nphies_payment_reconciliations',
    'nphies_reconciliation_allocations',
    'nphies_payment_notices',
  ] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_payment_reconciliations" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "payer_id" uuid NOT NULL,
        "inbound_message_id" uuid NOT NULL,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "environment" varchar(16) NOT NULL,
        "payment_identifier" varchar(255),
        "payment_date" date,
        "payment_amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "period" jsonb,
        "status" varchar(40) NOT NULL DEFAULT 'RECEIVED',
        "fee_components" jsonb NOT NULL DEFAULT '[]',
        "mismatch_checks" jsonb NOT NULL DEFAULT '[]',
        "mismatch_resolution" varchar(24),
        "resolution_reason_code" varchar(64),
        "resolution_note" text,
        "resolved_by_user_id" uuid,
        "resolved_at" timestamptz,
        "bank_receipt_confirmed_by_user_id" uuid,
        "confirmed_at" timestamptz,
        "confirmation_note" text,
        "received_amount" numeric(14,2),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_payment_reconciliations" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_payment_reconciliations_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_payment_reconciliations_status" CHECK ("status" IN ('RECEIVED','QUARANTINED','ALLOCATED','MISMATCH','CLOSED_DUPLICATE','RECEIPT_CONFIRMED','RECEIPT_CONFIRMED_WITH_DIFFERENCE','NOTICE_SENT','NOTICE_ACKNOWLEDGED')),
        CONSTRAINT "CHK_nphies_payment_reconciliations_resolution" CHECK ("mismatch_resolution" IS NULL OR "mismatch_resolution" IN ('ACCEPTED_WITH_REASON','HELD_FOR_PAYER','DUPLICATE_IGNORED')),
        CONSTRAINT "CHK_nphies_payment_reconciliations_resolver" CHECK ("mismatch_resolution" IS NULL OR ("resolved_by_user_id" IS NOT NULL AND "resolved_at" IS NOT NULL)),
        CONSTRAINT "CHK_nphies_payment_reconciliations_amount" CHECK ("payment_amount" >= 0 AND ("received_amount" IS NULL OR "received_amount" >= 0)),
        CONSTRAINT "CHK_nphies_payment_reconciliations_confirmed" CHECK ("status" NOT IN ('RECEIPT_CONFIRMED','RECEIPT_CONFIRMED_WITH_DIFFERENCE','NOTICE_SENT','NOTICE_ACKNOWLEDGED') OR ("bank_receipt_confirmed_by_user_id" IS NOT NULL AND "confirmed_at" IS NOT NULL AND "received_amount" IS NOT NULL)),
        CONSTRAINT "CHK_nphies_payment_reconciliations_difference" CHECK ("status" <> 'RECEIPT_CONFIRMED_WITH_DIFFERENCE' OR ("received_amount" <> "payment_amount" AND "confirmation_note" IS NOT NULL)),
        CONSTRAINT "CHK_nphies_payment_reconciliations_exact" CHECK ("status" <> 'RECEIPT_CONFIRMED' OR "received_amount" = "payment_amount"),
        CONSTRAINT "FK_nphies_payment_reconciliations_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_payment_reconciliations_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_payment_reconciliations_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_payment_reconciliations_inbound_message" FOREIGN KEY ("inbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_payment_reconciliations_id_tenant" ON "nphies_payment_reconciliations" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_payment_reconciliations_inbound" ON "nphies_payment_reconciliations" ("inbound_message_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_payment_reconciliations_payment" ON "nphies_payment_reconciliations" ("tenantId", "payer_id", "payment_identifier") WHERE "payment_identifier" IS NOT NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_payment_reconciliations_status" ON "nphies_payment_reconciliations" ("tenantId", "status")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_reconciliation_allocations" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "reconciliation_id" uuid NOT NULL,
        "claim_id" uuid NOT NULL,
        "claim_item_sequence" integer,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_reconciliation_allocations" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_reconciliation_allocations_amount" CHECK ("amount" >= 0),
        CONSTRAINT "FK_nphies_reconciliation_allocations_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_reconciliation_allocations_reconciliation" FOREIGN KEY ("reconciliation_id", "tenantId") REFERENCES "nphies_payment_reconciliations"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_reconciliation_allocations_claim" FOREIGN KEY ("claim_id", "tenantId") REFERENCES "nphies_claims"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_reconciliation_allocations_claim" ON "nphies_reconciliation_allocations" ("tenantId", "claim_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_reconciliation_allocations_reconciliation" ON "nphies_reconciliation_allocations" ("reconciliation_id")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_reconciliation_allocations_line" ON "nphies_reconciliation_allocations" ("reconciliation_id", "claim_id", COALESCE("claim_item_sequence", 0))`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_payment_notices" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "reconciliation_id" uuid NOT NULL,
        "outbound_message_id" uuid,
        "amount" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "payment_status_code" varchar(64),
        "status" varchar(16) NOT NULL DEFAULT 'DRAFT',
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_payment_notices" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_payment_notices_status" CHECK ("status" IN ('DRAFT','SENT','ACKNOWLEDGED','ERROR')),
        CONSTRAINT "CHK_nphies_payment_notices_amount" CHECK ("amount" >= 0),
        CONSTRAINT "FK_nphies_payment_notices_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_payment_notices_reconciliation" FOREIGN KEY ("reconciliation_id", "tenantId") REFERENCES "nphies_payment_reconciliations"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_payment_notices_outbound_message" FOREIGN KEY ("outbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_payment_notices_reconciliation" ON "nphies_payment_notices" ("reconciliation_id")`,
    );
    await q.query(`CREATE OR REPLACE FUNCTION nphies_notice_requires_confirmed_receipt() RETURNS trigger AS $fn$
        BEGIN
          IF NEW."status" <> 'DRAFT' AND (
            SELECT r."status" FROM "nphies_payment_reconciliations" r WHERE r."id" = NEW."reconciliation_id"
          ) NOT IN ('RECEIPT_CONFIRMED', 'NOTICE_SENT', 'NOTICE_ACKNOWLEDGED') THEN
            RAISE EXCEPTION 'a payment notice is sent only after the bank receipt is confirmed without a difference'
              USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $fn$ LANGUAGE plpgsql`);
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_payment_notices_confirmed_receipt" ON "nphies_payment_notices"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_nphies_payment_notices_confirmed_receipt" BEFORE INSERT OR UPDATE OF "status" ON "nphies_payment_notices" FOR EACH ROW EXECUTE FUNCTION nphies_notice_requires_confirmed_receipt()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesPaymentReconciliation1730187000000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesPaymentReconciliation: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_payment_notices"');
    await q.query('DROP TABLE IF EXISTS "nphies_reconciliation_allocations"');
    await q.query('DROP TABLE IF EXISTS "nphies_payment_reconciliations"');
    await q.query(
      'DROP FUNCTION IF EXISTS nphies_notice_requires_confirmed_receipt()',
    );
  }
}
