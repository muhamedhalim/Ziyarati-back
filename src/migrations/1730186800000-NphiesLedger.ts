import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T035 — the message ledger (data-model E1–E5).
 * `nphies_messages` is the system of record for transmission: one row per Bundle, with a unique Bundle.id and a unique
 * MessageHeader.id per tenant and environment, and the SHA-256 of the exact request bytes. `nphies_exchange_evidence`
 * holds those exact bytes encrypted (ENC-CRED, written by the services of Phase 2), at most one row per message and kind.
 * `nphies_message_events` is append-only (a trigger refuses UPDATE and DELETE). `nphies_poll_runs` and
 * `nphies_quarantine` support polling and unmatched inbound messages. Every child row uses a tenant-matched composite FK.
 * Deviation recorded: the data model lists `tenant?` for quarantine; the column is NOT NULL here because an inbound message
 * always arrives through one tenant's profile and credential — what is unmatched is the claim reference, not the tenant.
 * Inbound messages use the state DELIVERED (they arrive complete). The state set is the S0 machine of the data model.
 *
 * Idempotent (`IF NOT EXISTS`). `down()` REFUSES while any of these tables holds a row, because
 * NPHIES records are retained and cannot be re-derived; set `NPHIES_MIGRATION_FORCE_DOWN=true`
 * only for a scratch database.
 */
export class NphiesLedger1730186800000 implements MigrationInterface {
  name = 'NphiesLedger1730186800000';

  private static readonly TABLES = [
    'nphies_messages',
    'nphies_exchange_evidence',
    'nphies_message_events',
    'nphies_poll_runs',
    'nphies_quarantine',
  ] as const;

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_messages" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "environment" varchar(16) NOT NULL,
        "direction" varchar(8) NOT NULL,
        "event_code" varchar(120) NOT NULL,
        "bundle_id" uuid NOT NULL,
        "message_header_id" uuid NOT NULL,
        "focal_identifier_system" varchar(255),
        "focal_identifier_value" varchar(255),
        "response_to_message_id" uuid,
        "request_sha256" char(64) NOT NULL,
        "state" varchar(24) NOT NULL DEFAULT 'READY',
        "transport_outcome" varchar(24),
        "response_code" varchar(24),
        "attempt_count" integer NOT NULL DEFAULT 0,
        "next_attempt_at" timestamptz,
        "last_attempt_at" timestamptz,
        "correlation_id" varchar(80),
        "created_by_user_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_messages" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_messages_environment" CHECK ("environment" IN ('simulated','oba','production')),
        CONSTRAINT "CHK_nphies_messages_direction" CHECK ("direction" IN ('OUTBOUND','INBOUND')),
        CONSTRAINT "CHK_nphies_messages_state" CHECK ("state" IN ('READY','SENDING','DELIVERED','REJECTED','OUTCOME_UNKNOWN','STALLED')),
        CONSTRAINT "CHK_nphies_messages_transport_outcome" CHECK ("transport_outcome" IS NULL OR "transport_outcome" IN ('NO_RESPONSE','REJECTED_BY_NPHIES','DELIVERED')),
        CONSTRAINT "CHK_nphies_messages_response_code" CHECK ("response_code" IS NULL OR "response_code" IN ('ok','transient-error','fatal-error')),
        CONSTRAINT "CHK_nphies_messages_attempts" CHECK ("attempt_count" >= 0),
        CONSTRAINT "CHK_nphies_messages_request_sha256" CHECK ("request_sha256" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "FK_nphies_messages_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_messages_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_messages_response_to_message" FOREIGN KEY ("response_to_message_id") REFERENCES "nphies_messages"("id") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_messages_id_tenant" ON "nphies_messages" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_messages_bundle" ON "nphies_messages" ("tenantId", "environment", "bundle_id")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_messages_header" ON "nphies_messages" ("tenantId", "environment", "message_header_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_messages_sweep" ON "nphies_messages" ("tenantId", "state", "next_attempt_at")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_messages_focal" ON "nphies_messages" ("tenantId", "environment", "focal_identifier_system", "focal_identifier_value") WHERE "focal_identifier_value" IS NOT NULL`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_exchange_evidence" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "message_id" uuid NOT NULL,
        "kind" varchar(12) NOT NULL,
        "body_enc" text NOT NULL,
        "byte_length" integer NOT NULL,
        "sha256" char(64) NOT NULL,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_exchange_evidence" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_exchange_evidence_kind" CHECK ("kind" IN ('REQUEST','RESPONSE','POLLED')),
        CONSTRAINT "CHK_nphies_exchange_evidence_encrypted" CHECK ("body_enc" LIKE 'enc:v1:%'),
        CONSTRAINT "CHK_nphies_exchange_evidence_sha256" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "CHK_nphies_exchange_evidence_length" CHECK ("byte_length" >= 0),
        CONSTRAINT "FK_nphies_exchange_evidence_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_exchange_evidence_message" FOREIGN KEY ("message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_exchange_evidence_id_tenant" ON "nphies_exchange_evidence" ("id", "tenantId")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_exchange_evidence_message_kind" ON "nphies_exchange_evidence" ("message_id", "kind")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_message_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "message_id" uuid NOT NULL,
        "from_state" varchar(24),
        "to_state" varchar(24),
        "reason_code" varchar(64),
        "event_at" timestamptz NOT NULL DEFAULT now(),
        "actor" varchar(80) NOT NULL,
        "correlation_id" varchar(80),
        CONSTRAINT "PK_nphies_message_events" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_message_events_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_message_events_message" FOREIGN KEY ("message_id", "tenantId") REFERENCES "nphies_messages"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_message_events_message" ON "nphies_message_events" ("message_id", "event_at")`,
    );
    await q.query(`CREATE OR REPLACE FUNCTION nphies_message_events_refuse_mutation() RETURNS trigger AS $fn$
        BEGIN
          RAISE EXCEPTION 'nphies_message_events is append-only (% refused)', TG_OP USING ERRCODE = '23514';
        END;
        $fn$ LANGUAGE plpgsql`);
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_message_events_no_mutate" ON "nphies_message_events"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_message_events_no_mutate" BEFORE UPDATE OR DELETE ON "nphies_message_events" FOR EACH ROW EXECUTE FUNCTION nphies_message_events_refuse_mutation()`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_poll_runs" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "trigger_kind" varchar(24) NOT NULL,
        "filters" jsonb NOT NULL DEFAULT '{}',
        "started_at" timestamptz NOT NULL DEFAULT now(),
        "finished_at" timestamptz,
        "messages_received" integer NOT NULL DEFAULT 0,
        "result" varchar(24),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_poll_runs" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_poll_runs_trigger" CHECK ("trigger_kind" IN ('SCHEDULED','MANUAL','TAG_QUEUED_MESSAGES')),
        CONSTRAINT "CHK_nphies_poll_runs_received" CHECK ("messages_received" >= 0),
        CONSTRAINT "FK_nphies_poll_runs_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_poll_runs_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_poll_runs_profile" ON "nphies_poll_runs" ("tenantId", "provider_profile_id", "started_at")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_quarantine" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "provider_profile_id" uuid NOT NULL,
        "inbound_evidence_id" uuid NOT NULL,
        "reason" varchar(24) NOT NULL,
        "sanitized_summary" text,
        "status" varchar(12) NOT NULL DEFAULT 'OPEN',
        "resolved_by_user_id" uuid,
        "resolved_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_quarantine" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_nphies_quarantine_reason" CHECK ("reason" IN ('NO_MATCH','MULTI_MATCH','UNKNOWN_REFERENCE','PROFILE_INVALID')),
        CONSTRAINT "CHK_nphies_quarantine_status" CHECK ("status" IN ('OPEN','RESOLVED','DISCARDED')),
        CONSTRAINT "FK_nphies_quarantine_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_quarantine_provider_profile" FOREIGN KEY ("provider_profile_id", "tenantId") REFERENCES "nphies_provider_profiles"("id", "tenantId") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_quarantine_inbound_evidence" FOREIGN KEY ("inbound_evidence_id", "tenantId") REFERENCES "nphies_exchange_evidence"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_quarantine_open" ON "nphies_quarantine" ("tenantId", "status")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    if (process.env.NPHIES_MIGRATION_FORCE_DOWN !== 'true') {
      for (const table of NphiesLedger1730186800000.TABLES) {
        const [row] = await q.query(
          `SELECT 1 AS present FROM "${table}" LIMIT 1`,
        );
        if (row) {
          throw new Error(
            `NphiesLedger: refusing to drop "${table}" because it holds rows. NPHIES records are ` +
              'retained. Set NPHIES_MIGRATION_FORCE_DOWN=true only on a scratch database.',
          );
        }
      }
    }
    await q.query('DROP TABLE IF EXISTS "nphies_quarantine"');
    await q.query('DROP TABLE IF EXISTS "nphies_poll_runs"');
    await q.query('DROP TABLE IF EXISTS "nphies_message_events"');
    await q.query('DROP TABLE IF EXISTS "nphies_exchange_evidence"');
    await q.query('DROP TABLE IF EXISTS "nphies_messages"');
    await q.query(
      'DROP FUNCTION IF EXISTS nphies_message_events_refuse_mutation()',
    );
  }
}
