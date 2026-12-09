-- Index and table bloat ESTIMATE (READ-ONLY, no extension needed) — database indexing audit G-04.
-- Statistical estimate from pg_class.reltuples and pg_stats.avg_width; run ANALYZE-fresh tables only
-- (check last_autoanalyze in index-stats-snapshot). Exact numbers need pgstattuple, which must NOT be
-- installed in Production by this runbook: use it on a restored clone (see 21-production-verification-runbook.md §G-04).
-- A ratio near 1.0–1.3 is normal for btree (default fillfactor 90 % for indexes, 100 % for tables).
\pset footer off
\echo ## btree indexes: estimated vs actual size (largest first)
WITH idx AS (
  SELECT ct.relname AS tbl, ci.relname AS idx, ci.relpages::numeric AS relpages, ci.reltuples::numeric AS reltuples,
         current_setting('block_size')::numeric AS bs,
         COALESCE((SELECT substring(o FROM 'fillfactor=([0-9]+)')::numeric FROM unnest(ci.reloptions) o WHERE o LIKE 'fillfactor=%'), 90) AS ff,
         (SELECT COALESCE(sum(s.avg_width), 0)::numeric FROM unnest(i.indkey) k(n) JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n
            JOIN pg_stats s ON s.schemaname = 'public' AND s.tablename = ct.relname AND s.attname = a.attname) AS key_width,
         i.indexprs IS NOT NULL AS has_expr
    FROM pg_index i JOIN pg_class ci ON ci.oid = i.indexrelid JOIN pg_class ct ON ct.oid = i.indrelid
    JOIN pg_am am ON am.oid = ci.relam JOIN pg_namespace n ON n.oid = ct.relnamespace
   WHERE n.nspname = 'public' AND am.amname = 'btree' AND ci.relpages > 10
)
SELECT tbl, idx, relpages AS actual_pages,
       ceil(reltuples * (8 + 4 + ceil((key_width + 8) / 8) * 8 - 8) / ((bs - 24 - 16) * ff / 100)) + 1 AS est_pages,
       round(relpages / NULLIF(ceil(reltuples * (8 + 4 + ceil((key_width + 8) / 8) * 8 - 8) / ((bs - 24 - 16) * ff / 100)) + 1, 0), 2) AS ratio,
       pg_size_pretty((relpages * bs)::bigint) AS actual_size,
       CASE WHEN has_expr THEN 'expression index: estimate unreliable' ELSE '' END AS note
  FROM idx ORDER BY relpages DESC LIMIT 50;

\echo ## tables: estimated vs actual heap size (largest first)
WITH t AS (
  SELECT c.relname AS tbl, c.relpages::numeric AS relpages, c.reltuples::numeric AS reltuples, current_setting('block_size')::numeric AS bs,
         (SELECT COALESCE(sum(s.avg_width), 0)::numeric FROM pg_stats s WHERE s.schemaname = 'public' AND s.tablename = c.relname) AS row_width
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relpages > 10
)
SELECT tbl, relpages AS actual_pages,
       ceil(reltuples * (24 + 4 + ceil(row_width / 8) * 8) / (bs - 24)) + 1 AS est_pages,
       round(relpages / NULLIF(ceil(reltuples * (24 + 4 + ceil(row_width / 8) * 8) / (bs - 24)) + 1, 0), 2) AS ratio,
       pg_size_pretty((relpages * bs)::bigint) AS actual_size
  FROM t ORDER BY relpages DESC LIMIT 30;
