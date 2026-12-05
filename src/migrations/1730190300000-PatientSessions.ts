import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Spec 022, task T022 (data-model.md §2) — patient sign-in sessions. Mirrors the staff
 * `refresh_tokens` rotation model in a SEPARATE table (staff tables are untouched):
 * one row per refresh token; `family_id` is the session id carried in the access token (`sid`);
 * a rotated token points at its replacement; replaying a rotated token revokes the family.
 * Only a hash of the opaque refresh token is stored; the client address only as a keyed hash.
 *
 * Additive, idempotent; `down()` drops the table.
 */
export class PatientSessions1730190300000 implements MigrationInterface {
  name = 'PatientSessions1730190300000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "patient_sessions" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "patient_id" uuid NOT NULL,
        "token_hash" varchar(128) NOT NULL,
        "family_id" uuid NOT NULL,
        "parent_id" uuid,
        "replaced_by_id" uuid,
        "rotated_at" timestamptz,
        "expires_at" timestamptz NOT NULL,
        "revoked_at" timestamptz,
        "revoke_reason" varchar(32),
        "device_info" varchar(256),
        "ip_hash" varchar(64),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_patient_sessions" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_patient_sessions_token_hash" UNIQUE ("token_hash"),
        CONSTRAINT "FK_patient_sessions_patient" FOREIGN KEY ("patient_id")
          REFERENCES "patients" ("id") ON DELETE CASCADE
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_sessions_patient_revoked" ON "patient_sessions" ("patient_id", "revoked_at")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_patient_sessions_family" ON "patient_sessions" ("family_id")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "patient_sessions"`);
  }
}
