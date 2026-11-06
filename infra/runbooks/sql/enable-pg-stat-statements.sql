-- Enable query history (WRITE, run ONCE as the database admin).
-- Run through the ops task zt-production-psql as ziyarati_admin (rds_superuser) and override
-- PGOPTIONS to `-c default_transaction_read_only=off` for this one run only; every other ops
-- run keeps the read-only default. The library is already preloaded by the parameter group
-- (shared_preload_libraries = pg_stat_statements); only the extension objects are missing.
--
-- Safe to repeat. Rollback: DROP EXTENSION pg_stat_statements;
-- Utility-statement capture is off in the parameter group (pg_stat_statements.track_utility),
-- because utility statements are stored un-normalised and could contain literals.

\echo ## preflight
show shared_preload_libraries;
show pg_stat_statements.track_utility;

CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

\echo ## result
select extname, extversion from pg_extension where extname = 'pg_stat_statements';
select count(*) as tracked_statements from pg_stat_statements;
