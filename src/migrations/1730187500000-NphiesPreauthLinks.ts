import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, Phase 4 (prior authorization) — tasks T109 and T112.
 *
 *  1. `nphies_authorizations.clinical` (jsonb, default `{}`): the diagnoses, care team, supporting information and
 *     encounter a prior authorization carries. They are written while the row is DRAFT and are frozen with the rest of
 *     the snapshot by the existing `nphies_guard_snapshot` trigger the moment the row leaves DRAFT (only `status`,
 *     `outbound_message_id` and `updated_at` stay mutable). They are identifiers and codes, never free text.
 *  2. `UQ_nphies_authorization_items_id_tenant`: the tenant-matched key a child table can reference.
 *  3. `nphies_authorization_item_links`: the many-to-many link between a line of an authorization and a service of an
 *     appointment (the encounter). A claim reaches its authorizations through `nphies_claims.pre_auth_refs`, so that side
 *     needs no table. The appointment side has NO foreign key, by design (the same rule as `nphies_claims.appointment_id`:
 *     the history survives an edited appointment); a trigger refuses a service or an appointment of another tenant.
 *
 * Additive and idempotent. `down()` drops the table, the function and the column; the authorizations are untouched.
 */
export class NphiesPreauthLinks1730187500000 implements MigrationInterface {
  name = 'NphiesPreauthLinks1730187500000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_authorizations" ADD COLUMN IF NOT EXISTS "clinical" jsonb NOT NULL DEFAULT '{}'::jsonb`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_authorization_items_id_tenant" ON "nphies_authorization_items" ("id", "tenantId")`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_authorization_item_links" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "tenantId" uuid NOT NULL,
        "authorization_item_id" uuid NOT NULL,
        "appointment_service_id" uuid NOT NULL,
        "appointment_id" uuid NOT NULL,
        "created_by_user_id" uuid,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_authorization_item_links" PRIMARY KEY ("id"),
        CONSTRAINT "FK_nphies_authorization_item_links_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_authorization_item_links_item" FOREIGN KEY ("authorization_item_id", "tenantId") REFERENCES "nphies_authorization_items"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_nphies_authorization_item_links_pair" ON "nphies_authorization_item_links" ("authorization_item_id", "appointment_service_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_authorization_item_links_service" ON "nphies_authorization_item_links" ("tenantId", "appointment_service_id")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_nphies_authorization_item_links_appointment" ON "nphies_authorization_item_links" ("tenantId", "appointment_id")`,
    );
    await q.query(`CREATE OR REPLACE FUNCTION nphies_link_same_tenant() RETURNS trigger AS $fn$
        BEGIN
          IF EXISTS (SELECT 1 FROM "appointment_services" s WHERE s."id" = NEW."appointment_service_id" AND s."tenantId" IS DISTINCT FROM NEW."tenantId") THEN
            RAISE EXCEPTION 'NPHIES link: the appointment service belongs to another tenant' USING ERRCODE = '23514';
          END IF;
          IF EXISTS (SELECT 1 FROM "appointments" a WHERE a."id" = NEW."appointment_id" AND a."tenantId" IS DISTINCT FROM NEW."tenantId") THEN
            RAISE EXCEPTION 'NPHIES link: the appointment belongs to another tenant' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $fn$ LANGUAGE plpgsql`);
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_authorization_item_links_same_tenant" ON "nphies_authorization_item_links"`,
    );
    await q.query(
      `CREATE TRIGGER "TRG_nphies_authorization_item_links_same_tenant" BEFORE INSERT OR UPDATE OF "tenantId", "appointment_service_id", "appointment_id" ON "nphies_authorization_item_links" FOR EACH ROW EXECUTE FUNCTION nphies_link_same_tenant()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DROP TRIGGER IF EXISTS "TRG_nphies_authorization_item_links_same_tenant" ON "nphies_authorization_item_links"`,
    );
    await q.query('DROP FUNCTION IF EXISTS nphies_link_same_tenant()');
    await q.query('DROP TABLE IF EXISTS "nphies_authorization_item_links"');
    await q.query(
      'DROP INDEX IF EXISTS "UQ_nphies_authorization_items_id_tenant"',
    );
    await q.query(
      'ALTER TABLE "nphies_authorizations" DROP COLUMN IF EXISTS "clinical"',
    );
  }
}
