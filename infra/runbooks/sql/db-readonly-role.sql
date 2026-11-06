-- Read-only human role for DBeaver browsing through the SSM tunnel (infra/runbooks/db-access.md).
--
-- Run as ziyarati_admin (CREATEROLE) with ON_ERROR_STOP:
--   psql -v ON_ERROR_STOP=1 -f readonly.vars.sql -f db-readonly-role.sql
-- readonly.vars.sql (from infra/scripts/db-readonly-setup.py) sets :verifier, a SCRAM-SHA-256 verifier. Never a
-- plaintext password, never on a command line.
--
-- Model: the objects in `public` are owned by ziyarati_app, so only ziyarati_app (or a member that can SET ROLE to
-- it) may GRANT on them. This script creates the role as the session role, then SET ROLEs to ziyarati_app for the
-- grants, then RESETs and VERIFIES every grant from the catalog. It never relies on a GRANT warning meaning success.
-- It does not change ownership of the schema, any table, or any role membership.
--
-- Everything runs in ONE transaction: any failed precondition or failed verification rolls back the whole run, so
-- a half-applied role cannot be left behind. Idempotent: it resets the role's privileges and re-grants every time.
-- Future tables are deliberately NOT covered by ALTER DEFAULT PRIVILEGES (a new table could carry a credential
-- column): rerun this file after every migration; the verification fails closed on anything it cannot explain.
--
-- Tenant isolation is application code (tenant_id filters). There are NO Postgres RLS policies, so this role sees
-- EVERY tenant's rows. Credential-looking columns are withheld by column-level grants.

\if :{?verifier}
\else
  \echo 'verifier is not set: run readonly.vars.sql first'
  \quit
\endif

BEGIN;

-- Shared definition of "credential-looking column" (used by the grant step and by the verification step).
CREATE FUNCTION pg_temp.is_sensitive(col text) RETURNS boolean LANGUAGE sql IMMUTABLE AS
$f$ SELECT col ~* '(password|passwd|secret|token|api_?key|key_hash|hash|credential|encrypted|totp|recovery|private_key|signature|otp)' $f$;

-- ── 1. Preconditions (nothing has been changed yet) ──────────────────────────
DO $$
DECLARE bad text;
BEGIN
  IF current_database() <> 'ziyarati' THEN
    RAISE EXCEPTION 'unexpected database %, expected ziyarati', current_database();
  END IF;
  IF session_user <> current_user THEN
    RAISE EXCEPTION 'run this as the login role, not inside SET ROLE (session_user %, current_user %)', session_user, current_user;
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
    RAISE EXCEPTION '% cannot SET ROLE ziyarati_app, so it cannot grant on objects ziyarati_app owns. Nothing changed.', session_user;
  END IF;

  SELECT string_agg(format('%s (owner %s)', c.oid::regclass, pg_get_userbyid(c.relowner)), ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND c.relowner <> 'ziyarati_app'::regrole
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'relations in public not owned by ziyarati_app (cannot be granted safely): %', bad;
  END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO bad
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
  WHERE p.prosecdef AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'SECURITY DEFINER functions in public must be reviewed first: %', bad;
  END IF;
END $$;

-- ── 2. The role (session role has CREATEROLE) ────────────────────────────────
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ziyarati_readonly') AS role_exists \gset
\if :role_exists
\else
  CREATE ROLE ziyarati_readonly WITH LOGIN;
\endif
-- CREATE ROLE defaults are NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS. They are not restated here:
-- a non-superuser (RDS rds_superuser / CREATEROLE) cannot ALTER those attributes at all, even to NO. Step 4 verifies them.
ALTER ROLE ziyarati_readonly WITH LOGIN NOINHERIT CONNECTION LIMIT 3 PASSWORD :'verifier';
-- Client-settable convenience limits; the privilege grants are what actually prevent writes.
ALTER ROLE ziyarati_readonly SET default_transaction_read_only = on;
ALTER ROLE ziyarati_readonly SET statement_timeout = '60s';
ALTER ROLE ziyarati_readonly SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE ziyarati_readonly SET lock_timeout = '3s';

-- ── 3. Grants, executed as the object owner ──────────────────────────────────
SET ROLE ziyarati_app;

DO $$
DECLARE
  r record;
  cols text;
BEGIN
  IF current_user <> 'ziyarati_app' THEN
    RAISE EXCEPTION 'SET ROLE did not take effect (current_user %)', current_user;
  END IF;

  REVOKE ALL ON SCHEMA public FROM ziyarati_readonly;
  GRANT USAGE ON SCHEMA public TO ziyarati_readonly;

  FOR r IN
    SELECT c.oid, c.relname, c.relkind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')   -- extension objects are never granted
    ORDER BY c.relname
  LOOP
    IF r.relkind = 'S' THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM ziyarati_readonly', r.relname);
      CONTINUE;
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM ziyarati_readonly', r.relname);
    SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum) INTO cols
    FROM pg_attribute a
    WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped AND NOT pg_temp.is_sensitive(a.attname);
    IF cols IS NOT NULL THEN
      EXECUTE format('GRANT SELECT (%s) ON TABLE public.%I TO ziyarati_readonly', cols, r.relname);
    END IF;
  END LOOP;
END $$;

RESET ROLE;

-- ── 4. Verify from the catalog (a GRANT warning is not success) ──────────────
DO $$
DECLARE
  bad text;
BEGIN
  -- every approved column readable, every credential-looking column not, on every non-extension relation
  SELECT string_agg(format('%s.%s expected=%s actual=%s', c.relname, a.attname, NOT pg_temp.is_sensitive(a.attname),
                           has_column_privilege('ziyarati_readonly', c.oid, a.attnum, 'SELECT')), '; ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    AND has_column_privilege('ziyarati_readonly', c.oid, a.attnum, 'SELECT') IS DISTINCT FROM NOT pg_temp.is_sensitive(a.attname);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'column privilege mismatch: %', bad; END IF;

  -- no table-level SELECT on a relation that has a credential-looking column
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_table_privilege('ziyarati_readonly', c.oid, 'SELECT')
    AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND pg_temp.is_sensitive(a.attname));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'table-wide SELECT on relations with credential columns: %', bad; END IF;

  -- nothing but SELECT anywhere in public (tables, views, sequences, extension relations too)
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (
        has_table_privilege('ziyarati_readonly', c.oid, 'INSERT') OR has_table_privilege('ziyarati_readonly', c.oid, 'UPDATE')
     OR has_table_privilege('ziyarati_readonly', c.oid, 'DELETE') OR has_table_privilege('ziyarati_readonly', c.oid, 'TRUNCATE')
     OR has_table_privilege('ziyarati_readonly', c.oid, 'REFERENCES') OR has_table_privilege('ziyarati_readonly', c.oid, 'TRIGGER'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'write-class privileges present on: %', bad; END IF;

  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind = 'S' AND (has_sequence_privilege('ziyarati_readonly', c.oid, 'USAGE') OR has_sequence_privilege('ziyarati_readonly', c.oid, 'SELECT')
                             OR has_sequence_privilege('ziyarati_readonly', c.oid, 'UPDATE'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'sequence privileges present on: %', bad; END IF;

  -- extension-owned relations are never granted TO THIS ROLE. They may still be readable through PUBLIC, which an
  -- extension grants by default (pg_stat_statements: SELECT to PUBLIC; Postgres shows each role only its own statements),
  -- so check the ACL for an explicit entry instead of the effective privilege.
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    AND (c.relacl::text LIKE '%ziyarati_readonly=%' OR EXISTS (
         SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND a.attacl::text LIKE '%ziyarati_readonly=%'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'extension relations readable: %', bad; END IF;

  -- schema / database: usage yes, create no, only public visible
  IF NOT has_schema_privilege('ziyarati_readonly', 'public', 'USAGE') THEN RAISE EXCEPTION 'no USAGE on public'; END IF;
  IF has_schema_privilege('ziyarati_readonly', 'public', 'CREATE') THEN RAISE EXCEPTION 'CREATE on schema public'; END IF;
  IF has_database_privilege('ziyarati_readonly', current_database(), 'CREATE') THEN RAISE EXCEPTION 'CREATE on database'; END IF;
  IF NOT has_database_privilege('ziyarati_readonly', current_database(), 'CONNECT') THEN RAISE EXCEPTION 'cannot CONNECT'; END IF;
  SELECT string_agg(n.nspname, ', ') INTO bad FROM pg_namespace n
  WHERE n.nspname <> 'public' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND (has_schema_privilege('ziyarati_readonly', n.oid, 'USAGE') OR has_schema_privilege('ziyarati_readonly', n.oid, 'CREATE'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'access to other schemas: %', bad; END IF;

  -- role shape: no memberships, no default privileges naming it, no ownership, no elevated attributes
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = 'ziyarati_readonly'::regrole) THEN RAISE EXCEPTION 'role has memberships'; END IF;
  IF EXISTS (SELECT 1 FROM pg_default_acl WHERE defaclacl::text LIKE '%ziyarati_readonly=%') THEN RAISE EXCEPTION 'default privileges name the role'; END IF;
  IF EXISTS (SELECT 1 FROM pg_shdepend WHERE refobjid = 'ziyarati_readonly'::regrole AND deptype = 'o') THEN RAISE EXCEPTION 'role owns objects'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ziyarati_readonly'
             AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit OR NOT rolcanlogin)) THEN
    RAISE EXCEPTION 'unexpected role attributes';
  END IF;
END $$;

-- Review sets for the operator (all inside the transaction; COMMIT only follows if everything above passed).
SELECT c.relname AS relation, a.attname AS withheld_column
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT has_column_privilege('ziyarati_readonly', c.oid, a.attnum, 'SELECT')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
ORDER BY 1, 2;

SELECT count(*) FILTER (WHERE has_table_privilege('ziyarati_readonly', c.oid, 'SELECT') OR EXISTS (
         SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
           AND has_column_privilege('ziyarati_readonly', c.oid, a.attnum, 'SELECT'))) AS relations_readable,
       count(*) AS relations_total
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e');

COMMIT;
