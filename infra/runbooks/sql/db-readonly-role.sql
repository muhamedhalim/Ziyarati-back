-- Read-only human role for DBeaver browsing through the SSM tunnel (infra/runbooks/db-access.md).
-- Run as ziyarati_admin. Idempotent: safe to re-run after a migration adds tables
-- (new tables are NOT auto-granted; that is deliberate).
--
-- :verifier is a SCRAM-SHA-256 verifier produced by infra/scripts/db-readonly-setup.py,
-- never a plaintext password, so nothing replayable reaches the server log or CloudTrail.
--   psql -v verifier='SCRAM-SHA-256$4096:...' -f db-readonly-role.sql
--
-- Tenant isolation: the application enforces it in code (tenant_id filters). There are NO
-- Postgres RLS policies in this schema, so this role sees EVERY tenant's rows. Treat it as
-- full read access to all clinics' patient data. Credential-bearing columns are withheld below.

SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ziyarati_readonly') AS role_exists \gset

\if :role_exists
  ALTER ROLE ziyarati_readonly WITH LOGIN PASSWORD :'verifier';
\else
  CREATE ROLE ziyarati_readonly WITH LOGIN PASSWORD :'verifier'
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 3;
\endif

-- Belt and braces: every session is read-only and bounded, whatever the client sets.
ALTER ROLE ziyarati_readonly SET default_transaction_read_only = on;
ALTER ROLE ziyarati_readonly SET statement_timeout = '60s';
ALTER ROLE ziyarati_readonly SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE ziyarati_readonly SET lock_timeout = '3s';

REVOKE ALL ON DATABASE ziyarati FROM ziyarati_readonly;
GRANT CONNECT ON DATABASE ziyarati TO ziyarati_readonly;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ziyarati_readonly;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ziyarati_readonly;
GRANT USAGE ON SCHEMA public TO ziyarati_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ziyarati_readonly;

-- Withhold credential material. For every table with a secret-looking column, drop the
-- table-wide SELECT and grant SELECT on the remaining columns only.
DO $$
DECLARE
  t record;
  cols text;
BEGIN
  FOR t IN
    SELECT DISTINCT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb
      ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public'
      AND c.column_name ~* '(password|passwd|secret|token|api_?key|key_hash|hash|credential|encrypted|totp|recovery|private_key|signature|otp)'
  LOOP
    SELECT string_agg(format('%I', c.column_name), ', ' ORDER BY c.ordinal_position)
      INTO cols
    FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name = t.table_name
      AND c.column_name !~* '(password|passwd|secret|token|api_?key|key_hash|hash|credential|encrypted|totp|recovery|private_key|signature|otp)';
    EXECUTE format('REVOKE SELECT ON public.%I FROM ziyarati_readonly', t.table_name);
    IF cols IS NOT NULL THEN
      EXECUTE format('GRANT SELECT (%s) ON public.%I TO ziyarati_readonly', cols, t.table_name);
    END IF;
  END LOOP;
END $$;

-- Review what was withheld (column list the role cannot read):
SELECT c.table_name, c.column_name
FROM information_schema.columns c
WHERE c.table_schema = 'public'
  AND c.table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
  AND NOT has_column_privilege('ziyarati_readonly', format('public.%I', c.table_name), c.column_name, 'SELECT')
ORDER BY 1, 2;
