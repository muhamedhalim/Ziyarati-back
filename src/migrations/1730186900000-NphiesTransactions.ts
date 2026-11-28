import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T036 — transaction records (data-model D1–D5).
 * Eligibility checks, authorizations and their items, claims with items, diagnoses and supporting information,
 * adjudications and their items, and communications. Every row has a non-null tenant FK; rows that point at a profile,
 * a message or a coverage use the tenant-matched composite FK, and a shared trigger refuses a customer or branch of
 * another tenant. `Claim.identifier` and `Authorization.identifier` are unique per tenant and environment (V2.7 section
 * 6.7). Item `net` is checked against quantity x unit price x factor + tax. The adjudication keeps the processing outcome
 * and the adjudication decision in separate columns (R-27), and a CHECK allows a decision only when the outcome is
 * `complete`. A reissued response is a new row: there is no uniqueness on the subject. Business states are the S2/S3
 * revision-2 values, including PARTIALLY_PROCESSED, STALLED, PARTIALLY_SETTLED and the reserved NULLIFIED, which has no
 * transition. Transfer/referral fields of an authorization are not modelled (scope UNKNOWN, V2.7 section 7.3). Element
 * paths and code literals that depend on MISS-01/MISS-02 are not invented: coded values are stored as text.
 * Immutability triggers on the snapshot tables arrive with task T039.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesTransactions1730186900000 implements MigrationInterface {
  name = 'NphiesTransactions1730186900000';

  private static readonly TABLES = [
    'nphies_eligibility_checks',
    'nphies_authorizations',
    'nphies_authorization_items',
    'nphies_claims',
    'nphies_claim_items',
    'nphies_claim_diagnoses',
    'nphies_supporting_info',
    'nphies_adjudications',
    'nphies_adjudication_items',
    'nphies_communications',
  ] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_eligibility_checks" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid,
        "provider_profile_id" uuid NOT NULL,
        "customer_id" uuid NOT NULL,
        "coverage_id" uuid,
        "payer_id" uuid NOT NULL,
        "environment" varchar(16) NOT NULL,
        "purpose" varchar(16) NOT NULL,
        "service_date" date NOT NULL,
        "flags" jsonb NOT NULL DEFAULT '{}',
        "outbound_message_id" uuid,
        "status" varchar(20) NOT NULL DEFAULT 'DRAFT',
        "outcome_code" varchar(64),
        "site_eligibility_code" varchar(64),
        "inforce" boolean,
        "benefit_summary" jsonb,
        "error_codes" text[] NOT NULL DEFAULT '{}',
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_eligibility_checks" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_eligibility_checks_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_eligibility_checks_purpose" CHECK ("purpose" IN ('discovery','validation','benefits')),
        CONSTRAINT "CHK_nphies_eligibility_checks_status" CHECK ("status" IN ('DRAFT','SUBMITTED','COMPLETE','ERROR','OUTCOME_UNKNOWN')),
        CONSTRAINT "FK_nphies_eligibility_checks_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_eligibility_checks_branch" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_eligibility_checks_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_eligibility_checks_customer" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_eligibility_checks_coverage" FOREIGN KEY ("coverage_id", "tenantId") REFERENCES "insurance_coverages"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_eligibility_checks_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_eligibility_checks_outbound_message" FOREIGN KEY ("outbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_eligibility_checks_id_tenant" ON "nphies_eligibility_checks" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_eligibility_checks_customer" ON "nphies_eligibility_checks" ("tenantId", "customer_id", "created_at")`,
    );
    await q.query(`CREATE OR REPLACE FUNCTION nphies_row_same_tenant() RETURNS trigger AS $fn$
        BEGIN
          IF NEW."customer_id" IS NOT NULL AND
             (SELECT c."tenantId" FROM "customers" c WHERE c."id" = NEW."customer_id") IS DISTINCT FROM NEW."tenantId" THEN
            RAISE EXCEPTION 'NPHIES row: the customer belongs to another tenant' USING ERRCODE = '23514';
          END IF;
          IF NEW."branchId" IS NOT NULL AND
             (SELECT b."tenantId" FROM "branches" b WHERE b."id" = NEW."branchId") IS DISTINCT FROM NEW."tenantId" THEN
            RAISE EXCEPTION 'NPHIES row: the branch belongs to another tenant' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $fn$ LANGUAGE plpgsql`);
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_eligibility_checks_same_tenant" ON "nphies_eligibility_checks"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_nphies_eligibility_checks_same_tenant" BEFORE INSERT OR UPDATE OF "tenantId", "customer_id", "branchId" ON "nphies_eligibility_checks" FOR EACH ROW EXECUTE FUNCTION nphies_row_same_tenant()`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_authorizations" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid,
        "provider_profile_id" uuid NOT NULL,
        "customer_id" uuid NOT NULL,
        "coverage_id" uuid NOT NULL,
        "payer_id" uuid NOT NULL,
        "environment" varchar(16) NOT NULL,
        "version_no" integer NOT NULL DEFAULT 1,
        "root_authorization_id" uuid,
        "related_authorization_id" uuid,
        "related_relationship" varchar(16),
        "origin" varchar(20) NOT NULL DEFAULT 'PROVIDER_REQUEST',
        "claim_type" varchar(16) NOT NULL,
        "identifier_system" varchar(255) NOT NULL,
        "identifier_value" varchar(255) NOT NULL,
        "pre_auth_ref" varchar(120),
        "snapshot_built_at" timestamptz,
        "snapshot_sha256" char(64),
        "status" varchar(24) NOT NULL DEFAULT 'DRAFT',
        "outbound_message_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_authorizations" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_authorizations_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_authorizations_claim_type" CHECK ("claim_type" IN ('PROFESSIONAL','DENTAL','VISION')),
        CONSTRAINT "CHK_nphies_authorizations_origin" CHECK ("origin" IN ('PROVIDER_REQUEST','PAYER_ADVANCED')),
        CONSTRAINT "CHK_nphies_authorizations_status" CHECK ("status" IN ('DRAFT','READY','SUBMITTED','PENDING_AT_PAYER','PARTIALLY_PROCESSED','ADJUDICATED','INFO_REQUESTED','ERROR','OUTCOME_UNKNOWN','STALLED','CANCELLED','NULLIFIED')),
        CONSTRAINT "CHK_nphies_authorizations_version" CHECK ("version_no" >= 1),
        CONSTRAINT "CHK_nphies_authorizations_snapshot_sha256" CHECK ("snapshot_sha256" IS NULL OR "snapshot_sha256" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "FK_nphies_authorizations_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_branch" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_customer" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_coverage" FOREIGN KEY ("coverage_id", "tenantId") REFERENCES "insurance_coverages"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_root_authorization" FOREIGN KEY ("root_authorization_id") REFERENCES "nphies_authorizations"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_related_authorization" FOREIGN KEY ("related_authorization_id") REFERENCES "nphies_authorizations"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorizations_outbound_message" FOREIGN KEY ("outbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_authorizations_id_tenant" ON "nphies_authorizations" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_authorizations_identifier" ON "nphies_authorizations" ("tenantId", "environment", "identifier_system", "identifier_value")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_authorizations_customer" ON "nphies_authorizations" ("tenantId", "customer_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_authorizations_pre_auth_ref" ON "nphies_authorizations" ("tenantId", "pre_auth_ref") WHERE "pre_auth_ref" IS NOT NULL`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_authorizations_same_tenant" ON "nphies_authorizations"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_nphies_authorizations_same_tenant" BEFORE INSERT OR UPDATE OF "tenantId", "customer_id", "branchId" ON "nphies_authorizations" FOR EACH ROW EXECUTE FUNCTION nphies_row_same_tenant()`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_authorization_items" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "authorization_id" uuid NOT NULL,
        "sequence" integer NOT NULL,
        "code_id" uuid NOT NULL,
        "quantity" numeric(14,4) NOT NULL,
        "unit_price" numeric(14,2) NOT NULL,
        "factor" numeric(10,4) NOT NULL DEFAULT 1,
        "tax" numeric(14,2) NOT NULL DEFAULT 0,
        "net" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "service_period_start" date,
        "patient_invoice_identifier" varchar(255),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_authorization_items" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_authorization_items_net" CHECK (ABS("net" - (("quantity" * "unit_price") * "factor" + "tax")) <= 0.01),
        CONSTRAINT "FK_nphies_authorization_items_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorization_items_authorization" FOREIGN KEY ("authorization_id", "tenantId") REFERENCES "nphies_authorizations"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorization_items_code" FOREIGN KEY ("code_id") REFERENCES "nphies_codes"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_authorization_items_sequence" ON "nphies_authorization_items" ("authorization_id", "sequence")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_claims" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "branchId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "customer_id" uuid NOT NULL,
        "coverage_id" uuid NOT NULL,
        "payer_id" uuid NOT NULL,
        "appointment_id" uuid,
        "environment" varchar(16) NOT NULL,
        "claim_type" varchar(16) NOT NULL,
        "identifier_system" varchar(255) NOT NULL,
        "identifier_value" varchar(255) NOT NULL,
        "episode_identifier" varchar(255) NOT NULL,
        "pre_auth_refs" text[] NOT NULL DEFAULT '{}',
        "related_claim_id" uuid,
        "related_relationship" varchar(16),
        "total_net" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "encounter" jsonb,
        "care_team" jsonb,
        "accident_type" varchar(8),
        "accident_date" date,
        "snapshot_built_at" timestamptz,
        "snapshot_sha256" char(64),
        "status" varchar(24) NOT NULL DEFAULT 'DRAFT',
        "outbound_message_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_claims" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_claims_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_claims_claim_type" CHECK ("claim_type" IN ('PROFESSIONAL','DENTAL','VISION')),
        CONSTRAINT "CHK_nphies_claims_status" CHECK ("status" IN ('DRAFT','READY','SUBMITTED','PENDING_AT_PAYER','PARTIALLY_PROCESSED','ADJUDICATED','INFO_REQUESTED','ERROR','OUTCOME_UNKNOWN','STALLED','CANCELLED','NULLIFIED','PAYMENT_ADVISED','PARTIALLY_SETTLED','SETTLED')),
        CONSTRAINT "CHK_nphies_claims_accident_type" CHECK ("accident_type" IS NULL OR "accident_type" IN ('WPA','MVA')),
        CONSTRAINT "CHK_nphies_claims_total" CHECK ("total_net" >= 0),
        CONSTRAINT "CHK_nphies_claims_snapshot_sha256" CHECK ("snapshot_sha256" IS NULL OR "snapshot_sha256" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "FK_nphies_claims_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_branch" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_customer" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_coverage" FOREIGN KEY ("coverage_id", "tenantId") REFERENCES "insurance_coverages"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_related_claim" FOREIGN KEY ("related_claim_id") REFERENCES "nphies_claims"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claims_outbound_message" FOREIGN KEY ("outbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_claims_id_tenant" ON "nphies_claims" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_claims_identifier" ON "nphies_claims" ("tenantId", "environment", "identifier_system", "identifier_value")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_claims_customer" ON "nphies_claims" ("tenantId", "customer_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_claims_appointment" ON "nphies_claims" ("tenantId", "appointment_id", "claim_type") WHERE "appointment_id" IS NOT NULL`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_claims_episode" ON "nphies_claims" ("tenantId", "episode_identifier")`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_claims_same_tenant" ON "nphies_claims"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_nphies_claims_same_tenant" BEFORE INSERT OR UPDATE OF "tenantId", "customer_id", "branchId" ON "nphies_claims" FOR EACH ROW EXECUTE FUNCTION nphies_row_same_tenant()`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_claim_items" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "claim_id" uuid NOT NULL,
        "sequence" integer NOT NULL,
        "code_id" uuid NOT NULL,
        "quantity" numeric(14,4) NOT NULL,
        "unit_price" numeric(14,2) NOT NULL,
        "factor" numeric(10,4) NOT NULL DEFAULT 1,
        "tax" numeric(14,2) NOT NULL DEFAULT 0,
        "net" numeric(14,2) NOT NULL,
        "currency" char(3) NOT NULL,
        "internal_code" varchar(120),
        "patient_invoice_identifier" varchar(255) NOT NULL,
        "invoice_id" uuid,
        "patient_share_collected" numeric(14,2) NOT NULL DEFAULT 0,
        "service_date" date NOT NULL,
        "days_supply" integer,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_claim_items" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_claim_items_net" CHECK (ABS("net" - (("quantity" * "unit_price") * "factor" + "tax")) <= 0.01),
        CONSTRAINT "CHK_nphies_claim_items_share" CHECK ("patient_share_collected" >= 0),
        CONSTRAINT "FK_nphies_claim_items_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claim_items_claim" FOREIGN KEY ("claim_id", "tenantId") REFERENCES "nphies_claims"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claim_items_code" FOREIGN KEY ("code_id") REFERENCES "nphies_codes"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claim_items_invoice" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_claim_items_sequence" ON "nphies_claim_items" ("claim_id", "sequence")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_claim_diagnoses" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "claim_id" uuid NOT NULL,
        "sequence" integer NOT NULL,
        "code_id" uuid NOT NULL,
        "diagnosis_type" varchar(64),
        "on_admission" varchar(64),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_claim_diagnoses" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_claim_diagnoses_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claim_diagnoses_claim" FOREIGN KEY ("claim_id", "tenantId") REFERENCES "nphies_claims"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_claim_diagnoses_code" FOREIGN KEY ("code_id") REFERENCES "nphies_codes"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_claim_diagnoses_sequence" ON "nphies_claim_diagnoses" ("claim_id", "sequence")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_supporting_info" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "claim_id" uuid NOT NULL,
        "sequence" integer NOT NULL,
        "category_code" varchar(120) NOT NULL,
        "value_text" text,
        "value_number" numeric(14,4),
        "value_date" date,
        "attachment_file_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_supporting_info" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_supporting_info_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_supporting_info_claim" FOREIGN KEY ("claim_id", "tenantId") REFERENCES "nphies_claims"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_supporting_info_sequence" ON "nphies_supporting_info" ("claim_id", "sequence")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_adjudications" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "subject_type" varchar(16) NOT NULL,
        "subject_id" uuid NOT NULL,
        "inbound_message_id" uuid NOT NULL,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "response_identifier" varchar(255),
        "processing_outcome" varchar(16) NOT NULL,
        "adjudication_decision" varchar(24),
        "adjudication_decision_code" varchar(120),
        "pre_auth_ref" varchar(120),
        "pre_auth_period" jsonb,
        "reissue_reason" varchar(120),
        "disposition" text,
        "error_codes" text[] NOT NULL DEFAULT '{}',
        "incomplete_response" boolean NOT NULL DEFAULT false,
        "totals" jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_adjudications" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_adjudications_subject" CHECK ("subject_type" IN ('AUTHORIZATION','CLAIM')),
        CONSTRAINT "CHK_nphies_adjudications_outcome" CHECK ("processing_outcome" IN ('queued','complete','partial','error')),
        CONSTRAINT "CHK_nphies_adjudications_decision" CHECK ("adjudication_decision" IS NULL OR "adjudication_decision" IN ('APPROVED','PARTIALLY_APPROVED','REJECTED','UNRECOGNISED')),
        CONSTRAINT "CHK_nphies_adjudications_decision_only_complete" CHECK ("processing_outcome" = 'complete' OR ("adjudication_decision" IS NULL AND "adjudication_decision_code" IS NULL)),
        CONSTRAINT "FK_nphies_adjudications_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_adjudications_inbound_message" FOREIGN KEY ("inbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_adjudications_id_tenant" ON "nphies_adjudications" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_adjudications_subject" ON "nphies_adjudications" ("tenantId", "subject_type", "subject_id", "received_at")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_adjudications_message" ON "nphies_adjudications" ("inbound_message_id")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_adjudication_items" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "adjudication_id" uuid NOT NULL,
        "item_sequence" integer NOT NULL,
        "category" varchar(64) NOT NULL,
        "amount" numeric(14,2),
        "value" numeric(14,4),
        "currency" char(3),
        "reason_codes" text[] NOT NULL DEFAULT '{}',
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_adjudication_items" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_adjudication_items_measure" CHECK ("amount" IS NOT NULL OR "value" IS NOT NULL),
        CONSTRAINT "FK_nphies_adjudication_items_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_adjudication_items_adjudication" FOREIGN KEY ("adjudication_id", "tenantId") REFERENCES "nphies_adjudications"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_adjudication_items_category" ON "nphies_adjudication_items" ("adjudication_id", "item_sequence", "category")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_communications" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "direction" varchar(16) NOT NULL,
        "about_type" varchar(16) NOT NULL,
        "about_id" uuid NOT NULL,
        "payer_id" uuid NOT NULL,
        "inbound_message_id" uuid,
        "outbound_message_id" uuid,
        "payload_summary" text,
        "status" varchar(12) NOT NULL DEFAULT 'OPEN',
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_communications" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_communications_direction" CHECK ("direction" IN ('INBOUND_REQUEST','OUTBOUND')),
        CONSTRAINT "CHK_nphies_communications_about" CHECK ("about_type" IN ('CLAIM','AUTHORIZATION')),
        CONSTRAINT "CHK_nphies_communications_status" CHECK ("status" IN ('OPEN','RESPONDED','CLOSED')),
        CONSTRAINT "FK_nphies_communications_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_communications_payer" FOREIGN KEY ("payer_id") REFERENCES "nphies_payers"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_communications_inbound_message" FOREIGN KEY ("inbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_communications_outbound_message" FOREIGN KEY ("outbound_message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_communications_about" ON "nphies_communications" ("tenantId", "about_type", "about_id")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesTransactions1730186900000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesTransactions: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_communications"');
    await q.query('DROP TABLE IF EXISTS "nphies_adjudication_items"');
    await q.query('DROP TABLE IF EXISTS "nphies_adjudications"');
    await q.query('DROP TABLE IF EXISTS "nphies_supporting_info"');
    await q.query('DROP TABLE IF EXISTS "nphies_claim_diagnoses"');
    await q.query('DROP TABLE IF EXISTS "nphies_claim_items"');
    await q.query('DROP TABLE IF EXISTS "nphies_claims"');
    await q.query('DROP TABLE IF EXISTS "nphies_authorization_items"');
    await q.query('DROP TABLE IF EXISTS "nphies_authorizations"');
    await q.query('DROP TABLE IF EXISTS "nphies_eligibility_checks"');
    await q.query('DROP FUNCTION IF EXISTS nphies_row_same_tenant()');
  }
}
