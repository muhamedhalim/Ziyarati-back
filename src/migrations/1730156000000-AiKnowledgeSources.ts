import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Clinic knowledge sources (/app/ai → Knowledge).
 *
 * `ai_training_files` becomes the one source record for all three ways a clinic
 * owner adds knowledge — uploaded file, manual text, and the clinic knowledge
 * template — instead of adding a parallel table:
 *  - `source_text`  inline body for TEXT / TEMPLATE sources, encrypted at rest
 *                   by the application (`enc:v1:` AES-256-GCM envelope).
 *  - `removed_lines` lines dropped at ingest because they addressed the AI.
 *  - `updated_at`   "last knowledge update" shown to the owner.
 *  - a partial unique index: at most one TEMPLATE source per clinic.
 *
 * Idempotent (IF NOT EXISTS everywhere). `down()` drops only what this added.
 */
export class AiKnowledgeSources1730156000000 implements MigrationInterface {
  name = 'AiKnowledgeSources1730156000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "ai_training_files" ADD COLUMN IF NOT EXISTS "source_text" text`,
    );
    await q.query(
      `ALTER TABLE "ai_training_files" ADD COLUMN IF NOT EXISTS "removed_lines" integer NOT NULL DEFAULT 0`,
    );
    await q.query(
      `ALTER TABLE "ai_training_files" ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`,
    );
    // Existing rows: "last updated" is when they were created/indexed.
    await q.query(
      `UPDATE "ai_training_files" SET "updated_at" = COALESCE("indexed_at", "created_at")`,
    );
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_ai_training_files_tenant_template"
         ON "ai_training_files" ("tenantId") WHERE "file_type" = 'TEMPLATE'`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "UQ_ai_training_files_tenant_template"`);
    await q.query(`ALTER TABLE "ai_training_files" DROP COLUMN IF EXISTS "updated_at"`);
    await q.query(`ALTER TABLE "ai_training_files" DROP COLUMN IF EXISTS "removed_lines"`);
    await q.query(`ALTER TABLE "ai_training_files" DROP COLUMN IF EXISTS "source_text"`);
  }
}
