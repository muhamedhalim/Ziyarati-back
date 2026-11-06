-- Catalog-only pre-flight for the read-only role. Reads pg_catalog / information_schema metadata,
-- never application rows. Run as admin BEFORE db-readonly-role.sql and review every result set.
--   psql -v ON_ERROR_STOP=1 -f db-readonly-preflight.sql

\echo '== server version'
SHOW server_version;
SHOW password_encryption;

\echo '== schemas (non-system) and who owns them'
SELECT n.nspname AS schema, pg_get_userbyid(n.nspowner) AS owner
FROM pg_namespace n
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY 1;

\echo '== relation counts per schema and kind (r table, p partitioned, v view, m matview, f foreign, S sequence)'
SELECT n.nspname AS schema, c.relkind, count(*) AS n
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
GROUP BY 1, 2 ORDER BY 1, 2;

\echo '== views and materialized views with their definitions (review for renamed secret columns)'
SELECT schemaname, viewname, definition FROM pg_views WHERE schemaname NOT IN ('pg_catalog', 'information_schema');
SELECT schemaname, matviewname, definition FROM pg_matviews WHERE schemaname NOT IN ('pg_catalog', 'information_schema');

\echo '== SECURITY DEFINER functions outside pg_catalog (must be empty or reviewed)'
SELECT n.nspname AS schema, p.oid::regprocedure AS function, pg_get_userbyid(p.proowner) AS owner,
       EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') AS from_extension
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema');

\echo '== user-defined functions in public (non-extension)'
SELECT p.oid::regprocedure AS function, p.prosecdef AS security_definer
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');

\echo '== extensions and their schemas'
SELECT e.extname, n.nspname AS schema, e.extversion FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1;

\echo '== roles (names only)'
SELECT rolname, rolsuper, rolcanlogin FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1;
