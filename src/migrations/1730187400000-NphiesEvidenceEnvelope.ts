import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NPHIES spec 020, Phase 2 close-out (decision 1) — envelope encryption for exchange evidence, with a path to retire
 * the old key that does NOT rewrite or weaken the immutable table.
 *
 * `nphies_exchange_evidence` stays append-only (its trigger is untouched). New rows carry `enc:ev1:<dekId>:...`, a data
 * key held (wrapped by a KEK) in `data_encryption_keys` under the purpose `nphies-evidence`. The only change to the
 * evidence table is that its CHECK also accepts that prefix; every existing `enc:v1:` row stays exactly as it is.
 *
 * `nphies_evidence_reencryptions` is the append-only side table that lets an old `enc:v1:` row be re-protected under
 * the envelope: it holds a verified second ciphertext of the same bytes. Readers prefer it; the original row is never
 * changed or deleted. Only when every `enc:v1:` row has a verified copy may the old key be retired.
 *
 * `down()` refuses while any `enc:ev1:` row exists (the restored CHECK would be violated and the rows cannot be
 * rewritten). Nothing is deleted by `up()`.
 */
export class NphiesEvidenceEnvelope1730187400000 implements MigrationInterface {
  name = 'NphiesEvidenceEnvelope1730187400000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "nphies_exchange_evidence" DROP CONSTRAINT IF EXISTS "CHK_nphies_exchange_evidence_encrypted"`,
    );
    await q.query(
      `ALTER TABLE "nphies_exchange_evidence" ADD CONSTRAINT "CHK_nphies_exchange_evidence_encrypted" CHECK ("body_enc" LIKE 'enc:v1:%' OR "body_enc" LIKE 'enc:ev1:%')`,
    );
    await q.query(`
      CREATE TABLE IF NOT EXISTS "nphies_evidence_reencryptions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL,
        "evidence_id" uuid NOT NULL,
        "body_enc" text NOT NULL,
        "sha256" char(64) NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_nphies_evidence_reencryptions" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_nphies_evidence_reencryptions_evidence" UNIQUE ("evidence_id"),
        CONSTRAINT "CHK_nphies_evidence_reencryptions_enc" CHECK ("body_enc" LIKE 'enc:ev1:%'),
        CONSTRAINT "CHK_nphies_evidence_reencryptions_sha256" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "FK_nphies_evidence_reencryptions_tenant" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_nphies_evidence_reencryptions_evidence" FOREIGN KEY ("evidence_id", "tenantId") REFERENCES "nphies_exchange_evidence"("id", "tenantId") ON DELETE RESTRICT
      )
    `);
    await q.query(`
      CREATE OR REPLACE FUNCTION nphies_evidence_reenc_refuse_mutation() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'nphies_evidence_reencryptions is append-only (% refused)', TG_OP USING ERRCODE = '23514';
      END;
      $fn$ LANGUAGE plpgsql
    `);
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_evidence_reencryptions_no_mutate" ON "nphies_evidence_reencryptions"`,
    );
    await q.query(
      `CREATE TRIGGER "nphies_evidence_reencryptions_no_mutate" BEFORE UPDATE OR DELETE ON "nphies_evidence_reencryptions" FOR EACH ROW EXECUTE FUNCTION nphies_evidence_reenc_refuse_mutation()`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    const [row] = (await q.query(
      `SELECT COUNT(*)::int AS c FROM "nphies_exchange_evidence" WHERE "body_enc" LIKE 'enc:ev1:%'`,
    )) as [{ c: number }];
    if (Number(row?.c) > 0) {
      throw new Error(
        `${NphiesEvidenceEnvelope1730187400000.name}: ${row.c} evidence row(s) use the envelope. They cannot be rewritten (append-only). Nothing was changed.`,
      );
    }
    await q.query(
      `DROP TRIGGER IF EXISTS "nphies_evidence_reencryptions_no_mutate" ON "nphies_evidence_reencryptions"`,
    );
    await q.query(`DROP TABLE IF EXISTS "nphies_evidence_reencryptions"`);
    await q.query(
      `DROP FUNCTION IF EXISTS nphies_evidence_reenc_refuse_mutation()`,
    );
    await q.query(
      `ALTER TABLE "nphies_exchange_evidence" DROP CONSTRAINT IF EXISTS "CHK_nphies_exchange_evidence_encrypted"`,
    );
    await q.query(
      `ALTER TABLE "nphies_exchange_evidence" ADD CONSTRAINT "CHK_nphies_exchange_evidence_encrypted" CHECK ("body_enc" LIKE 'enc:v1:%')`,
    );
  }
}
