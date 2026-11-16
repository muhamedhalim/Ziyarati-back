-- ZiyaraTech production database read-only audit pack (Stage 6, 2026-11-16).
--
-- HOW TO RUN: through the break-glass path in infra/runbooks/db-runtime-role.md
-- (zt-production-dbaccess), with the connection already read-only. Every statement
-- below is an aggregate or a catalog read. NOTHING here selects patient data, names,
-- phone numbers, e-mail addresses or message text, and nothing writes.
-- Paste the OUTPUT (not the connection string) back into the audit report.
--
-- If a column name differs from what the entity says, adjust it and re-run: a failing
-- statement changes nothing.

BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

-- 1. Migration state: expect the last row to be 1730182000000 once the Stage 1-5 deploy ran.
SELECT count(*) AS applied, max(timestamp) AS latest FROM migrations;

-- 2. Stage 1-5 migrations present? (timestamps from src/migrations)
SELECT timestamp, name FROM migrations
 WHERE timestamp IN (1730179000000, 1730180000000, 1730181000000, 1730182000000)
 ORDER BY timestamp;

-- 3. Integrity guards still installed (GAP-12): the double-booking constraint.
SELECT conname FROM pg_constraint WHERE conname = 'appointments_no_overlap';

-- 4. Tenant isolation (GAP-03): rows with no tenant on the core tables. Expect 0 everywhere.
--    A non-zero count means the NOT NULL migration SKIPPED that table (by design).
SELECT 'appointments' AS t, count(*) FROM appointments WHERE "tenantId" IS NULL
UNION ALL SELECT 'customers', count(*) FROM customers WHERE "tenantId" IS NULL
UNION ALL SELECT 'invoices', count(*) FROM invoices WHERE "tenantId" IS NULL
UNION ALL SELECT 'payments', count(*) FROM payments WHERE "tenantId" IS NULL
UNION ALL SELECT 'clinical_entries', count(*) FROM clinical_entries WHERE "tenantId" IS NULL;

-- 5. Which core columns are NOT NULL now (should be 'NO' after the Stage 1 migration).
SELECT table_name, column_name, is_nullable
  FROM information_schema.columns
 WHERE column_name IN ('tenantId', 'tenant_id')
   AND table_name IN ('appointments','customers','invoices','payments','refunds',
                      'transactions','clinical_entries','clinical_encounters')
 ORDER BY table_name;

-- 6. Billing mode and access policy (GAP-10): value of the global switch.
SELECT key, value FROM system_settings WHERE key IN ('billing.mode') ;
-- ACCESS_POLICY_MODE is an environment variable, not a row: read it from the ECS task
-- definition (aws ecs describe-task-definition), never from here.

-- 7. Plans: does a zero-price, non-custom plan exist (GAP-02 precondition)?
SELECT count(*) FILTER (WHERE price::numeric = 0 AND is_custom = false) AS free_public_plans,
       count(*) AS total_plans
  FROM subscription_plans;

-- 8. Entitlement matrix (GAP-10): feature_plans rows. 0 rows = every plan gets every feature.
SELECT count(*) AS feature_plan_rows FROM feature_plans;

-- 9. Timezone / currency defaults (GAP-06): distribution only, no tenant identity.
SELECT default_timezone, default_currency, count(*) AS tenants
  FROM tenants GROUP BY 1, 2 ORDER BY 3 DESC;
SELECT timezone, count(*) AS branches FROM branches GROUP BY 1 ORDER BY 2 DESC;

-- 10. Subscription state spread and the suspended-with-open-invoice combination (GAP-02).
SELECT status, count(*) FROM subscriptions GROUP BY 1 ORDER BY 2 DESC;

-- 11. Connections: current use against the limit (RDS max_connections = 300, db.t3.small).
SELECT count(*) AS connections,
       current_setting('max_connections')::int AS max_connections
  FROM pg_stat_activity;
SELECT usename, application_name, state, count(*)
  FROM pg_stat_activity WHERE datname = current_database()
 GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 15;

-- 12. Roles: the runtime role must not be a superuser and ideally must not own the tables (GAP-13).
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole FROM pg_roles
 WHERE rolname NOT LIKE 'pg\_%' AND rolname NOT LIKE 'rds%' ORDER BY 1;
SELECT tableowner, count(*) FROM pg_tables WHERE schemaname = 'public' GROUP BY 1;

-- 13. Row-level security (expected: none, application-level isolation only).
SELECT count(*) AS tables_with_rls FROM pg_class WHERE relrowsecurity;

-- 14. Invalid indexes (a failed CONCURRENTLY build leaves one): expect 0 rows.
SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE NOT i.indisvalid;
SELECT indexname FROM pg_indexes WHERE indexname IN ('ix_outbox_published_at');

-- 15. Growth: the biggest tables (GAP-25), size only.
SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) AS size
  FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
 ORDER BY pg_total_relation_size(oid) DESC LIMIT 10;

-- 16. Outbox backlog (GAP-25): published rows should be purged after 14 days.
SELECT status, count(*), min(created_at) AS oldest FROM outbox_jobs GROUP BY 1;

ROLLBACK;
