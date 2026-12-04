import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 021 (ZATCA e-invoicing), phase 5 — the documents that must be reported, and their history.
 *
 * A `zatca_documents` row is an OBLIGATION written in the same transaction as the invoice; the
 * worker fills in the rest. The database holds the two facts nothing else may be trusted with:
 * one source yields one document, and one device has at most one report in flight
 * (`UQ_zatca_documents_device_inflight`, the lease that protects the device's hash chain).
 *
 * `zatca_document_events` is append-only. Neither table has a column for a one-time password, a
 * key or a provider response body. The built document is stored encrypted.
 */
export class ZatcaDocuments1730188600000 implements MigrationInterface {
  name = 'ZatcaDocuments1730188600000';

  public async up(q: QueryRunner): Promise<void> {
    // The target of the documents' (invoice, tenant) foreign key.
    await q.query(
      `ALTER TABLE "invoices" ADD CONSTRAINT "UQ_invoices_id_tenant" UNIQUE ("id", "tenantId")`,
    );

    await q.query(`
      CREATE TABLE "zatca_documents" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "environment" character varying(10) NOT NULL,
        "source_type" character varying(8) NOT NULL,
        "source_id" uuid NOT NULL,
        "invoice_id" uuid NOT NULL,
        "branch_id" uuid,
        "document_type" character varying(24) NOT NULL,
        "document_number" character varying(64) NOT NULL,
        "reference_document_number" character varying(64),
        "depends_on_document_id" uuid,
        "profile_version_id" uuid NOT NULL,
        "device_id" uuid,
        "payload_enc" text,
        "payload_sha256" character(64),
        "taxable_minor" bigint,
        "tax_minor" bigint,
        "gross_minor" bigint NOT NULL,
        "status" character varying(20) NOT NULL,
        "status_reason" character varying(64),
        "wafeq_document_id" character varying(80),
        "wafeq_status" character varying(16),
        "qr_code_data" text,
        "zatca_issue_datetime" TIMESTAMP WITH TIME ZONE,
        "sent_ts" TIMESTAMP WITH TIME ZONE,
        "reported_ts" TIMESTAMP WITH TIME ZONE,
        "validation" jsonb,
        "warning_count" integer NOT NULL DEFAULT 0,
        "attempt_count" integer NOT NULL DEFAULT 0,
        "retry_count" integer NOT NULL DEFAULT 0,
        "resubmit_count" integer NOT NULL DEFAULT 0,
        "attempt_started_at" TIMESTAMP WITH TIME ZONE,
        "lease_expires_at" TIMESTAMP WITH TIME ZONE,
        "next_attempt_at" TIMESTAMP WITH TIME ZONE,
        "xml_storage_key" character varying(255),
        "xml_sha256" character(64),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_zatca_documents" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_zatca_documents_id_tenant" UNIQUE ("id", "tenantId"),
        CONSTRAINT "UQ_zatca_documents_source"
          UNIQUE ("tenantId", "environment", "source_type", "source_id", "document_type"),
        CONSTRAINT "FK_zatca_documents_tenant" FOREIGN KEY ("tenantId")
          REFERENCES "tenants"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_zatca_documents_invoice" FOREIGN KEY ("invoice_id", "tenantId")
          REFERENCES "invoices"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "FK_zatca_documents_device" FOREIGN KEY ("device_id", "tenantId")
          REFERENCES "zatca_devices"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "FK_zatca_documents_version" FOREIGN KEY ("profile_version_id", "tenantId")
          REFERENCES "tenant_tax_profile_versions"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "FK_zatca_documents_dependency" FOREIGN KEY ("depends_on_document_id", "tenantId")
          REFERENCES "zatca_documents"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "CK_zatca_documents_environment"
          CHECK ("environment" IN ('simulation', 'production')),
        CONSTRAINT "CK_zatca_documents_source_type"
          CHECK ("source_type" IN ('INVOICE', 'REFUND', 'VOID')),
        CONSTRAINT "CK_zatca_documents_type"
          CHECK ("document_type" IN ('SIMPLIFIED_INVOICE', 'SIMPLIFIED_CREDIT_NOTE')),
        CONSTRAINT "CK_zatca_documents_status" CHECK ("status" IN (
          'NOT_REQUIRED', 'PENDING', 'AWAITING_DEVICE', 'WAITING_DEPENDENCY', 'BLOCKED',
          'SUBMITTING', 'SUBMITTED', 'REPORTED', 'ERROR', 'FAILED', 'REJECTED', 'UNKNOWN',
          'CANCELLED'))
      )`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_zatca_documents_number" ON "zatca_documents" ("tenantId", "environment", "document_type", "document_number") WHERE "status" <> 'CANCELLED'`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_zatca_documents_provider_id" ON "zatca_documents" ("environment", "wafeq_document_id") WHERE "wafeq_document_id" IS NOT NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_zatca_documents_device_inflight" ON "zatca_documents" ("device_id") WHERE "status" = 'SUBMITTING'`,
    );
    await q.query(
      `CREATE INDEX "IDX_zatca_documents_due" ON "zatca_documents" ("status", "next_attempt_at")`,
    );
    await q.query(
      `CREATE INDEX "IDX_zatca_documents_tenant" ON "zatca_documents" ("tenantId", "created_at")`,
    );
    await q.query(
      `CREATE INDEX "IDX_zatca_documents_invoice" ON "zatca_documents" ("invoice_id")`,
    );

    await q.query(`
      CREATE TABLE "zatca_document_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "document_id" uuid NOT NULL,
        "from_status" character varying(20),
        "to_status" character varying(20) NOT NULL,
        "actor" character varying(8) NOT NULL,
        "actor_user_id" uuid,
        "reason" character varying(64),
        "http_status" integer,
        "attempt_no" integer NOT NULL DEFAULT 0,
        "request_sha256" character(64),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT "PK_zatca_document_events" PRIMARY KEY ("id"),
        CONSTRAINT "FK_zatca_document_events_document" FOREIGN KEY ("document_id", "tenantId")
          REFERENCES "zatca_documents"("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "CK_zatca_document_events_actor" CHECK ("actor" IN ('user', 'system'))
      )`);
    await q.query(
      `CREATE INDEX "IDX_zatca_document_events_document" ON "zatca_document_events" ("document_id", "created_at")`,
    );
    await q.query(`
      CREATE FUNCTION "zatca_document_events_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'zatca_document_events rows are never updated';
      END $$`);
    await q.query(`
      CREATE TRIGGER "TRG_zatca_document_events_immutable"
      BEFORE UPDATE ON "zatca_document_events"
      FOR EACH ROW EXECUTE FUNCTION "zatca_document_events_immutable"()`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "zatca_document_events"`);
    await q.query(`DROP FUNCTION "zatca_document_events_immutable"()`);
    await q.query(`DROP TABLE "zatca_documents"`);
    await q.query(
      `ALTER TABLE "invoices" DROP CONSTRAINT "UQ_invoices_id_tenant"`,
    );
  }
}
