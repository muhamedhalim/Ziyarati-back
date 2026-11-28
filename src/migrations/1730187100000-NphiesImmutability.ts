import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, task T039 — immutable submitted snapshots (Principle XCVI, research R-10).
 *
 * Once a claim or an authorization leaves DRAFT, the database refuses:
 *  - an UPDATE of any snapshot column (only `status`, `outbound_message_id` and `updated_at` may change) and DELETE;
 *  - any INSERT, UPDATE or DELETE of its items, diagnoses and supporting information;
 * and it refuses every UPDATE and DELETE of exchange evidence (the exact message bytes).
 * The DRAFT -> READY step that freezes the snapshot is itself allowed, because the guard looks at the OLD status.
 *
 * The triggers are registered in `FINANCE_GUARD_TRIGGERS`, so the only paths that may remove these rows are the
 * whole-clinic removals (tenant offboarding, demo reset), which use the transaction-scoped `withFinanceGuardsOff`.
 * The append-only trigger of `nphies_message_events` (T035) is registered with them.
 *
 * Reversible: `down()` drops the triggers and functions; the rows are untouched.
 */
export class NphiesImmutability1730187100000 implements MigrationInterface {
  name = 'NphiesImmutability1730187100000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE OR REPLACE FUNCTION nphies_guard_snapshot() RETURNS trigger AS $fn$
      DECLARE
        mutable text[] := string_to_array(TG_ARGV[0], ',');
      BEGIN
        IF TG_OP = 'DELETE' THEN
          IF OLD."status" <> 'DRAFT' THEN
            RAISE EXCEPTION '% is immutable once submitted (DELETE refused)', TG_TABLE_NAME USING ERRCODE = '23514';
          END IF;
          RETURN OLD;
        END IF;
        IF OLD."status" <> 'DRAFT' AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
          RAISE EXCEPTION '% snapshot columns are immutable once submitted', TG_TABLE_NAME USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $fn$ LANGUAGE plpgsql
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION nphies_guard_snapshot_child() RETURNS trigger AS $fn$
      DECLARE
        parent_status text;
        parent_id uuid;
      BEGIN
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          parent_id := (to_jsonb(OLD) ->> TG_ARGV[1])::uuid;
          EXECUTE format('SELECT "status" FROM %I WHERE "id" = $1', TG_ARGV[0]) INTO parent_status USING parent_id;
          IF parent_status IS NOT NULL AND parent_status <> 'DRAFT' THEN
            RAISE EXCEPTION '% rows are immutable once the submitted parent leaves DRAFT', TG_TABLE_NAME USING ERRCODE = '23514';
          END IF;
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          parent_id := (to_jsonb(NEW) ->> TG_ARGV[1])::uuid;
          EXECUTE format('SELECT "status" FROM %I WHERE "id" = $1', TG_ARGV[0]) INTO parent_status USING parent_id;
          IF parent_status IS NOT NULL AND parent_status <> 'DRAFT' THEN
            RAISE EXCEPTION '% rows cannot be added to a parent that has left DRAFT', TG_TABLE_NAME USING ERRCODE = '23514';
          END IF;
        END IF;
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END;
      $fn$ LANGUAGE plpgsql
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION nphies_evidence_refuse_mutation() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'nphies_exchange_evidence is immutable (% refused)', TG_OP USING ERRCODE = '23514';
      END;
      $fn$ LANGUAGE plpgsql
    `);

    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_claims_snapshot_guard" ON "nphies_claims"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_claims_snapshot_guard" BEFORE UPDATE OR DELETE ON "nphies_claims" FOR EACH ROW EXECUTE FUNCTION nphies_guard_snapshot('status,outbound_message_id,updated_at')`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_authorizations_snapshot_guard" ON "nphies_authorizations"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_authorizations_snapshot_guard" BEFORE UPDATE OR DELETE ON "nphies_authorizations" FOR EACH ROW EXECUTE FUNCTION nphies_guard_snapshot('status,outbound_message_id,updated_at')`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_claim_items_snapshot_guard" ON "nphies_claim_items"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_claim_items_snapshot_guard" BEFORE INSERT OR UPDATE OR DELETE ON "nphies_claim_items" FOR EACH ROW EXECUTE FUNCTION nphies_guard_snapshot_child('nphies_claims', 'claim_id')`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_claim_diagnoses_snapshot_guard" ON "nphies_claim_diagnoses"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_claim_diagnoses_snapshot_guard" BEFORE INSERT OR UPDATE OR DELETE ON "nphies_claim_diagnoses" FOR EACH ROW EXECUTE FUNCTION nphies_guard_snapshot_child('nphies_claims', 'claim_id')`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_supporting_info_snapshot_guard" ON "nphies_supporting_info"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_supporting_info_snapshot_guard" BEFORE INSERT OR UPDATE OR DELETE ON "nphies_supporting_info" FOR EACH ROW EXECUTE FUNCTION nphies_guard_snapshot_child('nphies_claims', 'claim_id')`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_authorization_items_snapshot_guard" ON "nphies_authorization_items"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_authorization_items_snapshot_guard" BEFORE INSERT OR UPDATE OR DELETE ON "nphies_authorization_items" FOR EACH ROW EXECUTE FUNCTION nphies_guard_snapshot_child('nphies_authorizations', 'authorization_id')`,
    );
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_exchange_evidence_no_mutate" ON "nphies_exchange_evidence"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_exchange_evidence_no_mutate" BEFORE UPDATE OR DELETE ON "nphies_exchange_evidence" FOR EACH ROW EXECUTE FUNCTION nphies_evidence_refuse_mutation()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_exchange_evidence_no_mutate" ON "nphies_exchange_evidence"',
    );
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_claim_items_snapshot_guard" ON "nphies_claim_items"',
    );
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_claim_diagnoses_snapshot_guard" ON "nphies_claim_diagnoses"',
    );
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_supporting_info_snapshot_guard" ON "nphies_supporting_info"',
    );
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_authorization_items_snapshot_guard" ON "nphies_authorization_items"',
    );
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_claims_snapshot_guard" ON "nphies_claims"',
    );
    await q.query(
      'DROP TRIGGER IF EXISTS "nphies_authorizations_snapshot_guard" ON "nphies_authorizations"',
    );
    await q.query('DROP FUNCTION IF EXISTS nphies_evidence_refuse_mutation()');
    await q.query('DROP FUNCTION IF EXISTS nphies_guard_snapshot_child()');
    await q.query('DROP FUNCTION IF EXISTS nphies_guard_snapshot()');
  }
}
