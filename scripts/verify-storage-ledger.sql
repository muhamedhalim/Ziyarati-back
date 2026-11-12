-- ===========================================================================
-- STORAGE LEDGER HEALTH (subscription audit 2026-11-11, SUB-09).
--
-- STRICTLY READ-ONLY (one READ ONLY transaction, rolled back). Counts, bytes
-- and clinic ids only - no names, no file names, no keys beyond the prefix.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-storage-ledger.sql
--
-- This checks the DATABASE side only (the ledger against itself). Whether the
-- ledger matches the BUCKET is `node dist/src/storage-ledger.js verify`.
--
-- HOW TO READ IT
--   1. Tables exist        both rows present, else the migration has not run.
--   2. Coverage            `clinics_with_ledger` is 0 until the backfill has run.
--                          After it, every clinic that owns files has a row.
--   3. Running total drift  must return ZERO rows. A row means the running total
--                          (the number the quota check reads) differs from what the
--                          object rows add up to - run `storage-ledger repair`.
--   4. Stale reservations  must return ZERO rows once the API is idle for ~10 min.
--                          A row is an upload whose outcome was never recorded
--                          (crash between reserve and PUT) - run `storage-ledger sweep`.
--   5. Largest clinics     sanity check against the plan caps below.
--   6. Over the platform ceiling / the plan   clinics already above their limit:
--                          they are NOT refused retroactively (a cap refuses NEW
--                          bytes only) - this is the list to talk to before PAID.
-- ===========================================================================
\set ON_ERROR_STOP on
BEGIN READ ONLY;

\echo '=== 1. TABLES =============================================================='
SELECT to_regclass('public.tenant_storage_objects') AS objects_table,
       to_regclass('public.tenant_storage_usage')   AS usage_table;

\echo '=== 2. COVERAGE ============================================================'
SELECT (SELECT count(*) FROM tenants WHERE deleted_at IS NULL)                  AS clinics,
       (SELECT count(*) FROM tenant_storage_usage)                               AS clinics_with_ledger,
       (SELECT count(*) FROM tenant_storage_objects WHERE state = 'LIVE')        AS live_objects,
       (SELECT count(*) FROM tenant_storage_objects
         WHERE state = 'LIVE' AND source = 'backfill')                           AS backfilled_objects,
       (SELECT COALESCE(sum(size_bytes), 0) FROM tenant_storage_objects
         WHERE state IN ('RESERVED','LIVE'))                                     AS counted_bytes;

\echo '=== 3. RUNNING TOTAL vs OBJECT ROWS (expect ZERO rows) ======================'
SELECT u.tenant_id,
       u.bytes   AS running_total,
       COALESCE(o.bytes, 0)   AS rows_total,
       u.bytes - COALESCE(o.bytes, 0) AS drift_bytes,
       u.objects AS running_objects,
       COALESCE(o.n, 0) AS rows_objects
  FROM tenant_storage_usage u
  LEFT JOIN (
        SELECT tenant_id, sum(size_bytes) AS bytes, count(*) AS n
          FROM tenant_storage_objects
         WHERE state IN ('RESERVED','LIVE')
         GROUP BY tenant_id
       ) o ON o.tenant_id = u.tenant_id
 WHERE u.bytes <> COALESCE(o.bytes, 0) OR u.objects <> COALESCE(o.n, 0)
 ORDER BY abs(u.bytes - COALESCE(o.bytes, 0)) DESC
 LIMIT 50;

\echo '=== 4. STALE RESERVATIONS (expect ZERO rows when idle) ======================='
SELECT tenant_id, count(*) AS reservations, sum(size_bytes) AS bytes,
       min(created_at) AS oldest
  FROM tenant_storage_objects
 WHERE state = 'RESERVED' AND created_at < now() - interval '10 minutes'
 GROUP BY tenant_id
 ORDER BY oldest;

\echo '=== 5. LARGEST CLINICS ====================================================='
SELECT u.tenant_id, u.bytes, u.objects, pg_size_pretty(u.bytes) AS pretty
  FROM tenant_storage_usage u
 ORDER BY u.bytes DESC
 LIMIT 15;

\echo '=== 6. CLINICS ALREADY ABOVE THEIR LIMIT ===================================='
WITH ceiling AS (
  SELECT COALESCE((SELECT (value #>> '{}')::numeric FROM system_settings
                    WHERE key = 'uploads.tenant_quota_gb'), 5) * 1024 * 1024 * 1024 AS bytes
), cur AS (
  SELECT DISTINCT ON (s."tenantId") s."tenantId", s."planId"
    FROM subscriptions s
   WHERE s.deleted_at IS NULL AND s.status::text NOT IN ('CANCELLED')
   ORDER BY s."tenantId", s.created_at DESC
)
SELECT u.tenant_id, u.bytes AS used_bytes,
       p.max_storage_bytes, p.max_uploaded_files AS max_uploaded_files_bytes,
       (SELECT bytes FROM ceiling) AS platform_ceiling_bytes,
       u.bytes > (SELECT bytes FROM ceiling)                         AS over_platform_ceiling,
       (p.max_storage_bytes IS NOT NULL AND u.bytes > p.max_storage_bytes) AS over_plan_storage
  FROM tenant_storage_usage u
  LEFT JOIN cur c ON c."tenantId" = u.tenant_id
  LEFT JOIN subscription_plans p ON p.id = c."planId"
 WHERE u.bytes > (SELECT bytes FROM ceiling)
    OR (p.max_storage_bytes IS NOT NULL AND u.bytes > p.max_storage_bytes)
 ORDER BY u.bytes DESC;

ROLLBACK;
