import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  DB_RUNTIME_ROLE,
  runtimeGrantStatements,
} from '../config/db-runtime-role';

/**
 * SIA-10 — the runtime database role may read and write rows, never change the schema.
 *
 * Runs as the schema owner (the deploy's migrate task). Two parts, both idempotent and
 * neither touching a row of existing data:
 *
 * 1. SCHEMA PARITY. `ai_memory_embeddings` and its two indexes were only ever created
 *    by `AiMemoryVectorService` at application start. Once the services connect as the
 *    runtime role they no longer run DDL, so a fresh database would never get the table.
 *    It is created here with the bootstrap's exact definition (`IF NOT EXISTS`: a no-op
 *    where the bootstrap already created it, which is the case in production).
 *
 * 2. PRIVILEGES for `ziyarati_runtime`, only if that role exists (it is created by an
 *    operator with `infra/runbooks/sql/db-runtime-role.sql`, because a role needs a
 *    password and the migration role cannot create roles). Exactly:
 *      - USAGE on the schema, no CREATE;
 *      - SELECT, INSERT, UPDATE, DELETE on every table, and SELECT only on `migrations`;
 *      - USAGE, SELECT on every sequence (nextval for identity columns);
 *      - the same for every table and sequence this owner creates later, so a future
 *        migration never leaves the services without access;
 *      - explicitly NOT: TRUNCATE, REFERENCES, TRIGGER, ownership or role membership.
 *    Without TRIGGER privilege and without ownership the role cannot DROP, DISABLE or
 *    replace `transactions_no_mutate` or any finance guard trigger, cannot ALTER, DROP
 *    or TRUNCATE a table and cannot GRANT anything.
 *    Where the role does not exist yet (local, CI, before the runbook) this part logs a
 *    notice and changes nothing; the runbook SQL applies the identical grants later.
 *
 * Triggers, constraints, foreign keys and ownership are untouched.
 */
export class DbRuntimeRole1730186000000 implements MigrationInterface {
  name = 'DbRuntimeRole1730186000000';

  public async up(q: QueryRunner): Promise<void> {
    // Never queue live traffic behind this migration for long.
    await q.query(`SET LOCAL lock_timeout = '10s'`);

    await this.memoryEmbeddingsParity(q);

    const role: unknown[] = await q.query(
      `SELECT 1 FROM pg_roles WHERE rolname = $1`,
      [DB_RUNTIME_ROLE],
    );
    if (role.length === 0) {
      console.warn(
        `[DbRuntimeRole] role ${DB_RUNTIME_ROLE} does not exist — no privileges changed. ` +
          'Create it with infra/runbooks/sql/db-runtime-role.sql, which applies the same grants.',
      );
      return;
    }

    for (const sql of runtimeGrantStatements()) await q.query(sql);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Only the privileges are withdrawn. `ai_memory_embeddings` is kept: in production
    // it predates this migration (created by the bootstrap) and holds data.
    const role: unknown[] = await q.query(
      `SELECT 1 FROM pg_roles WHERE rolname = $1`,
      [DB_RUNTIME_ROLE],
    );
    if (role.length === 0) return;
    const r = DB_RUNTIME_ROLE;
    await q.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${r}`,
    );
    await q.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${r}`,
    );
    await q.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r}`);
    await q.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${r}`);
    await q.query(`REVOKE ALL ON SCHEMA public FROM ${r}`);
  }

  private async memoryEmbeddingsParity(q: QueryRunner): Promise<void> {
    if (String(process.env.AI_PGVECTOR_ENABLED ?? 'true') === 'false') return;
    // AiPgVector (1730000000000) installs the extension, or deliberately skips it on a
    // non-production server without pgvector. Mirror that: never CREATE EXTENSION here.
    const vector: unknown[] = await q.query(
      `SELECT 1 FROM pg_extension WHERE extname = 'vector'`,
    );
    if (vector.length === 0) {
      console.warn(
        '[DbRuntimeRole] "vector" extension not installed — ai_memory_embeddings not created (memory recall uses keyword fallback).',
      );
      return;
    }
    const dim = Number(process.env.OPENAI_EMBEDDING_DIM ?? 1536);
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new Error(
        `[DbRuntimeRole] OPENAI_EMBEDDING_DIM must be a positive integer, got "${process.env.OPENAI_EMBEDDING_DIM}"`,
      );
    }
    await q.query(`
      CREATE TABLE IF NOT EXISTS ai_memory_embeddings (
        memory_id   uuid PRIMARY KEY REFERENCES ai_memories(id) ON DELETE CASCADE,
        tenant_id   uuid NOT NULL,
        customer_id uuid,
        embedding   vector(${dim}) NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_ai_mem_emb_tenant ON ai_memory_embeddings (tenant_id, customer_id)`,
    );
    await q.query(`
      CREATE INDEX IF NOT EXISTS idx_ai_mem_emb_hnsw
      ON ai_memory_embeddings
      USING hnsw (embedding vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
    `);
  }
}
