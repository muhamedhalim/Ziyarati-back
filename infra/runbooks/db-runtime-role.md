# Runtime database role (SIA-10, audit F-44 / task R1-7)

**Goal:** the API and worker stop connecting as `ziyarati_app`, the owner of every table, and connect as
`ziyarati_runtime`, which can only read and write rows. Only the deploy's one-off migrate task (and operator
commands that switch guard triggers, below) keep the owner.

**Status 2026-11-23:** code, migration, SQL and Terraform ready; rehearsed end to end on a disposable
PostgreSQL 17 + pgvector (production layout: `ziyarati_admin` / `ziyarati_app` / database `ziyarati`).
**Not applied to staging or production.** `db_runtime_role_enabled` defaults to `false`, so applying Terraform
alone changes nothing for the services.

## What changed in code

| Piece | Behaviour |
|---|---|
| `src/config/schema-ddl-policy.ts` | Decides once per connection whether the role owns the schema. As a non-owner, start-up bootstraps run **no DDL**: each statement is mapped to a read-only `pg_catalog` probe. A missing `required` guard still degrades readiness; a missing index still logs a warning. |
| `SchemaGuardRegistry.ensure({ sql })` | Every `*SchemaBootstrap` passes its SQL, so the registry can verify instead of execute. |
| `PgVectorBootstrapService`, `AiMemoryVectorService` | Same: verify the extension, tables and HNSW indexes; RAG stays available. |
| Migration `1730186000000-DbRuntimeRole` | Creates `ai_memory_embeddings` (+2 indexes) if absent (it was bootstrap-only); grants the runtime privilege set **if** `ziyarati_runtime` exists. No row is changed; no trigger, constraint or ownership is touched. |
| `src/config/db-runtime-role.ts` | The single privilege set (`runtimeGrantStatements`), shared by the migration and the integration test. The SQL script below mirrors it; change both together. |
| `withFinanceGuardsOff`, `TenantOffboardingService` | Refuse up front, with a clear message, when run with the runtime role. |
| Terraform | New secret `<prefix>/database-url-runtime`; `db_runtime_role_enabled = true` points the **api and worker** `DATABASE_URL` at it. The **migrate** task always keeps `<prefix>/database-url`. |

Privilege set of `ziyarati_runtime`: `CONNECT`; `USAGE` on schema `public` (no `CREATE`); `SELECT, INSERT, UPDATE,
DELETE` on every table, `SELECT` only on `migrations`; `USAGE, SELECT` on every sequence; the same by default for
everything `ziyarati_app` creates later. Never `TRUNCATE`, `REFERENCES`, `TRIGGER`, ownership, role membership,
`SUPERUSER`/`CREATEDB`/`CREATEROLE`/`BYPASSRLS`/`REPLICATION`. Proven by `test/integration/db-runtime-role.int-spec.ts`.

## Operator commands that need the owner URL

`tenant-offboard` (with ledger or finance history) and `demo-data:reset` switch the append-only triggers inside one
transaction. Only the table owner can do that, so run them with the **owner** `database-url` (as they already run
with operator credentials, `STORAGE-PURGE-ROLLOUT.md`), never the runtime secret. With the runtime role they now
stop before changing anything and say so.

## Procedure

Every step needs explicit owner approval. Staging first, then production.

1. **Deploy the code** (normal pipeline). The migrate task runs `1730186000000-DbRuntimeRole`; with no runtime role
   yet it only creates `ai_memory_embeddings` if missing and logs that no privileges changed. Services still connect
   as `ziyarati_app`, so nothing else changes (they still run bootstrap DDL as the owner, as today).
2. **Apply Terraform** (reviewed plan) to create the empty secret container `<prefix>/database-url-runtime`.
   `db_runtime_role_enabled` stays `false`.
3. **Create the role.** Generate a SCRAM verifier (as for the read-only role, `infra/scripts/db-readonly-setup.py`)
   into `runtime.vars.sql` (`\set verifier '...'`), then through the SSM tunnel as `ziyarati_admin`:
   `psql -v ON_ERROR_STOP=1 -f runtime.vars.sql -f infra/runbooks/sql/db-runtime-role.sql`.
   It is one transaction, idempotent, and its verification block rolls back on any excess privilege. Delete
   `runtime.vars.sql` afterwards. Write `postgresql://ziyarati_runtime:<password>@<rds>:5432/ziyarati` to the
   runtime secret with `aws secretsmanager put-secret-value` (never on a command line that is logged).
4. **Prove the boundary** from a psql session as `ziyarati_runtime` (each must fail):
   `DROP TRIGGER transactions_no_mutate ON transactions;` (must be owner),
   `ALTER TABLE transactions DISABLE TRIGGER transactions_no_mutate;` (must be owner), `TRUNCATE users;`
   (permission denied), `ALTER TABLE users ADD COLUMN x int;` (must be owner),
   `SET session_replication_role = replica;` (permission denied). `SELECT count(*) FROM tenants;` must succeed.
5. **Switch the services:** set `db_runtime_role_enabled = true` in the environment's tfvars, review the plan
   (only the api/worker task definitions and the execution-role secret list change), apply, then roll the services
   (next deploy, or force a new deployment). `MIGRATIONS_ON_BOOT` is already `false` in production.
6. **Verify:** readiness reports `database: up` and `schemaGuards.status: ok`; the API and worker logs show
   `Connected as a non-owner database role` once per process and **zero** `permission denied` / `must be owner`
   lines; `pgvector ready` still appears. Run the e2e suite and Playwright `e2e/roles` against staging. Watch error
   rate for a day in production.

**Rollback** (data untouched): set `db_runtime_role_enabled = false` and apply, or point the runtime secret's value
back at the owner URL, then roll the services. To abandon entirely:
`REASSIGN OWNED BY ziyarati_runtime TO ziyarati_app; DROP OWNED BY ziyarati_runtime; DROP ROLE ziyarati_runtime;`

## Residual risk

Row-level security is deliberately out of scope (large blast radius): tenant isolation stays application-enforced.
The runtime role can still read and write every tenant's rows, as the application itself can; what it can no longer
do is change the schema, the triggers or the privileges.
