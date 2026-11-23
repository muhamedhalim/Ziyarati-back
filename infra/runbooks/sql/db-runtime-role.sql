-- Runtime (non-owner) database role for the API and worker services (audit F-44 / R1-7).
--
-- WHY: the services connect as `ziyarati_app`, which OWNS the database, the schema and every table. One SQL
-- injection or code-execution bug could therefore DROP the `transactions_no_mutate` trigger, alter audit
-- tables or TRUNCATE data. `ziyarati_runtime` can only SELECT/INSERT/UPDATE/DELETE and use sequences. The
-- migrate task keeps `ziyarati_app` (the owner) because only an owner can run DDL.
--
-- STATUS (SIA-10, 2026-11-23): the start-up DDL blocker is closed in code (bootstraps verify the
-- catalog instead of running DDL when connected as a non-owner, `src/config/schema-ddl-policy.ts`).
-- Rehearsed on a disposable PostgreSQL 17; NOT applied to staging or production. Read
-- infra/runbooks/db-runtime-role.md first.
--
-- The grant set below is identical to `runtimeGrantStatements()` in `src/config/db-runtime-role.ts`,
-- which migration 1730186000000-DbRuntimeRole applies when the role already exists. Change both.
--
-- Run as ziyarati_admin (CREATEROLE, can SET ROLE ziyarati_app) with ON_ERROR_STOP, exactly like
-- db-readonly-role.sql:
--   psql -v ON_ERROR_STOP=1 -f runtime.vars.sql -f db-runtime-role.sql
-- runtime.vars.sql sets :verifier (a SCRAM-SHA-256 verifier, generated like readonly.vars.sql by
-- infra/scripts/db-readonly-setup.py). Never a plaintext password, never on a command line.
--
-- One transaction: any failed precondition or verification rolls everything back. Idempotent.
-- Does not change ownership of the database, the schema, any table or any existing role membership.
-- Row-level security is NOT part of this change (recorded as a residual risk in the audit).

\if :{?verifier}
\else
  \echo 'verifier is not set: run runtime.vars.sql first'
  \quit
\endif

BEGIN;

-- ── 1. Preconditions (nothing has been changed yet) ──────────────────────────
DO $$
BEGIN
  IF current_database() <> 'ziyarati' THEN
    RAISE EXCEPTION 'unexpected database %, expected ziyarati', current_database();
  END IF;
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'run this as the login role, not inside SET ROLE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ziyarati_app') THEN
    RAISE EXCEPTION 'role ziyarati_app does not exist';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = 'ziyarati_app'::regrole) THEN
    RAISE EXCEPTION 'schema public is not owned by ziyarati_app; refusing to guess an ownership model';
  END IF;
  IF NOT (SELECT rolcreaterole OR rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    RAISE EXCEPTION '% cannot create roles', session_user;
  END IF;
  IF NOT pg_has_role(session_user, 'ziyarati_app', 'SET') THEN
    RAISE EXCEPTION '% cannot SET ROLE ziyarati_app, so it cannot grant on its objects. Nothing changed.', session_user;
  END IF;
END $$;

-- ── 2. The role: login, no ownership, no DDL, no role creation, no RLS bypass ─
-- PostgreSQL 16+: a CREATEROLE role that is not SUPERUSER (ziyarati_admin on RDS) may not even
-- RESTATE SUPERUSER / REPLICATION / BYPASSRLS / CREATEDB attributes ("Only roles with the SUPERUSER
-- attribute may change the SUPERUSER attribute"). They are left at their NO… defaults here and
-- asserted in section 4, which rolls everything back if any of them is set.
SELECT format(
  'CREATE ROLE ziyarati_runtime LOGIN NOCREATEROLE NOINHERIT CONNECTION LIMIT 200 PASSWORD %L',
  :'verifier')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ziyarati_runtime')
\gexec

SELECT format(
  'ALTER ROLE ziyarati_runtime LOGIN NOCREATEROLE NOINHERIT CONNECTION LIMIT 200 PASSWORD %L',
  :'verifier')
\gexec

GRANT CONNECT ON DATABASE ziyarati TO ziyarati_runtime;

-- ── 3. Data access: DML and sequences only, granted as the owner ─────────────
SET ROLE ziyarati_app;

REVOKE ALL ON SCHEMA public FROM ziyarati_runtime;
GRANT USAGE ON SCHEMA public TO ziyarati_runtime;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ziyarati_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ziyarati_runtime;
-- Migration history is read-only for the services.
REVOKE INSERT, UPDATE, DELETE ON public.migrations FROM ziyarati_runtime;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ziyarati_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ziyarati_runtime;

-- Tables and sequences the migrate task creates later (it runs as ziyarati_app) are usable at once.
ALTER DEFAULT PRIVILEGES FOR ROLE ziyarati_app IN SCHEMA public
  REVOKE ALL ON TABLES FROM ziyarati_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ziyarati_app IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ziyarati_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ziyarati_app IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM ziyarati_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ziyarati_app IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ziyarati_runtime;

RESET ROLE;

-- ── 4. Verification from the catalog (fails closed, rolls everything back) ────
DO $$
DECLARE bad text;
BEGIN
  IF pg_has_role('ziyarati_runtime', 'ziyarati_app', 'MEMBER') THEN
    RAISE EXCEPTION 'ziyarati_runtime must not be a member of ziyarati_app';
  END IF;
  IF (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication
        FROM pg_roles WHERE rolname = 'ziyarati_runtime') THEN
    RAISE EXCEPTION 'ziyarati_runtime has an elevated attribute';
  END IF;

  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p') AND c.relowner = 'ziyarati_runtime'::regrole;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'ziyarati_runtime owns tables: %', bad; END IF;

  -- No destructive or structural privilege on any table.
  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p')
    AND (has_table_privilege('ziyarati_runtime', c.oid, 'TRUNCATE')
      OR has_table_privilege('ziyarati_runtime', c.oid, 'REFERENCES')
      OR has_table_privilege('ziyarati_runtime', c.oid, 'TRIGGER'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'unexpected TRUNCATE/REFERENCES/TRIGGER privilege on: %', bad; END IF;

  -- Everything the app needs is reachable.
  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p') AND c.relname <> 'migrations'
    AND NOT (has_table_privilege('ziyarati_runtime', c.oid, 'SELECT')
         AND has_table_privilege('ziyarati_runtime', c.oid, 'INSERT')
         AND has_table_privilege('ziyarati_runtime', c.oid, 'UPDATE')
         AND has_table_privilege('ziyarati_runtime', c.oid, 'DELETE'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'missing DML privilege on: %', bad; END IF;

  IF NOT has_table_privilege('ziyarati_runtime', 'public.migrations', 'SELECT')
     OR has_table_privilege('ziyarati_runtime', 'public.migrations', 'INSERT')
     OR has_table_privilege('ziyarati_runtime', 'public.migrations', 'DELETE') THEN
    RAISE EXCEPTION 'migrations must be SELECT-only for ziyarati_runtime';
  END IF;

  SELECT string_agg(c.oid::regclass::text, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  -- CASE: the planner may evaluate the function before the relkind filter (it raises on a non-sequence).
  WHERE CASE WHEN c.relkind = 'S' THEN NOT has_sequence_privilege('ziyarati_runtime', c.oid, 'USAGE') ELSE false END;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'missing sequence USAGE on: %', bad; END IF;

  IF has_schema_privilege('ziyarati_runtime', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'ziyarati_runtime can CREATE in schema public (PUBLIC grant?); revoke it';
  END IF;
  IF has_database_privilege('ziyarati_runtime', 'ziyarati', 'CREATE') THEN
    RAISE EXCEPTION 'ziyarati_runtime can CREATE schemas in the database';
  END IF;
END $$;

COMMIT;

\echo 'ziyarati_runtime ready. Next: infra/runbooks/db-runtime-role.md (staging rehearsal, then the secret switch).'

-- ROLLBACK (data untouched): point `database-url` back at ziyarati_app and redeploy; then, if abandoning:
--   REASSIGN OWNED BY ziyarati_runtime TO ziyarati_app; DROP OWNED BY ziyarati_runtime; DROP ROLE ziyarati_runtime;
