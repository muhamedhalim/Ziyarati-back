# Runtime database role (audit F-44 / task R1-7)

**Goal:** the API and worker stop connecting as `ziyarati_app`, the owner of every table, and connect as
`ziyarati_runtime`, which can only read and write rows. Only the deploy's one-off migrate task keeps the owner.

**Status 2026-11-11:** SQL written (`infra/runbooks/sql/db-runtime-role.sql`), nothing applied, not rehearsed.
Nobody should switch production before the blocker below is resolved.

## Blocker: start-up DDL needs ownership

Several services run `CREATE TABLE/INDEX/EXTENSION IF NOT EXISTS` and `ALTER TABLE ... IF NOT EXISTS` at
application start (`ai-tool-calls.bootstrap.ts`, `ai-memory-vector.service.ts`, `pgvector-bootstrap.service.ts`,
`analytics-schema.bootstrap.ts`, and the other `*SchemaBootstrap` classes). A non-owner is refused even when the
object already exists. Each statement is wrapped in try/catch that logs and continues, so the app still boots,
but:

- `pgvector-bootstrap.service.ts` sets `available = false` on failure, so RAG would **silently fall back to
  keyword search**;
- the schema guards would log noise on every boot.

Required before the switch (code task, not done): either make each bootstrap skip when the object already exists
(catalog check, no DDL), or move that DDL into migrations, then gate the remaining DDL behind
`MIGRATIONS_ON_BOOT` the same way. Verify on staging by grepping the API and worker logs for
`permission denied` after a restart as the runtime role: zero lines, and `pgvector` still reports available.

## Procedure (after the blocker is closed)

1. Staging first. Generate a verifier (as for the read-only role), run
   `psql -v ON_ERROR_STOP=1 -f runtime.vars.sql -f db-runtime-role.sql` through the SSM tunnel as `ziyarati_admin`.
2. Create a second secret holding the runtime `database-url`; point the **service** task definitions at it and
   keep the **migrate** task on the owner URL (`modules/ecs/main.tf`, `modules/secrets/main.tf`).
3. Set `MIGRATIONS_ON_BOOT=false` for the services (already implemented, `typeorm.config.ts`).
4. Run the full e2e suite and Playwright `e2e/roles` against staging with the runtime URL.
5. Prove the boundary from a psql session as `ziyarati_runtime`: `TRUNCATE users;`, `ALTER TABLE users ADD COLUMN x int;`,
   `DROP TRIGGER transactions_no_mutate ON transactions;` must each fail with `permission denied` / `must be owner`.
6. Production: same SQL, secret switch, rolling restart; watch error rate and `permission denied` in logs for a
   day. Rollback is pointing the secret back at the owner URL.

Row-level security is deliberately out of scope (large blast radius); it stays a recorded residual risk.
