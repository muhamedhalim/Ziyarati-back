-- Index inventory (READ-ONLY). Database indexing audit 2026-12-09, roadmap step P1-A.1.
-- Run through the ops task zt-production-psql (default_transaction_read_only=on), see
-- ../index-evidence-collection.md. Output is catalog metadata and counters only; no row data.
-- Save as CSV and diff against the canonical inventory BY STRUCTURE (table, method, key
-- columns, INCLUDE, predicate, uniqueness, constraint type), not by index name.
\pset footer off
\echo ## window
select version(), now() as captured_at, pg_postmaster_start_time() as started_at,
       (select stats_reset from pg_stat_database where datname = current_database()) as db_stats_reset;

\echo ## counts (canonical schema at 1730192800000: 813 indexes, 258 tables, excluding the migrations table)
select count(*) as indexes,
       count(*) filter (where i.indisprimary) as primary_keys,
       count(*) filter (where i.indisunique and not i.indisprimary) as unique_non_pk,
       count(*) filter (where c.contype = 'x') as exclusion,
       count(*) filter (where not i.indisvalid) as invalid
from pg_index i
join pg_class ct on ct.oid = i.indrelid
join pg_namespace n on n.oid = ct.relnamespace
left join pg_constraint c on c.conindid = i.indexrelid and c.conrelid = i.indrelid and c.contype in ('p','u','x')
where n.nspname = 'public' and ct.relname <> 'migrations';

\echo ## inventory
with idx as (
  select ct.relname as tbl, ci.relname as idxname, am.amname as method,
         i.indisunique as uniq, i.indisprimary as pk, i.indisvalid as valid,
         pg_get_expr(i.indpred, i.indrelid) as pred,
         pg_get_indexdef(i.indexrelid) as def,
         (select string_agg(case when k.attnum = 0 then '(expr)' else a.attname end, ',' order by k.ord)
            from unnest(i.indkey) with ordinality k(attnum, ord)
            left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
           where k.ord <= i.indnkeyatts) as keycols,
         (select string_agg(a.attname, ',' order by k.ord)
            from unnest(i.indkey) with ordinality k(attnum, ord)
            join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
           where k.ord > i.indnkeyatts) as inclcols,
         i.indexprs is not null as has_expr,
         con.conname, con.contype,
         pg_relation_size(i.indexrelid) as idx_bytes,
         pg_relation_size(i.indrelid) as tbl_bytes,
         coalesce(s.idx_scan, 0) as idx_scan, coalesce(s.idx_tup_read, 0) as tup_read,
         coalesce(s.idx_tup_fetch, 0) as tup_fetch, s.last_idx_scan
  from pg_index i
  join pg_class ci on ci.oid = i.indexrelid
  join pg_class ct on ct.oid = i.indrelid
  join pg_namespace n on n.oid = ct.relnamespace
  join pg_am am on am.oid = ci.relam
  left join pg_constraint con on con.conindid = i.indexrelid and con.conrelid = i.indrelid and con.contype in ('p','u','x')
  left join pg_stat_user_indexes s on s.indexrelid = i.indexrelid
  where n.nspname = 'public' and ct.relname <> 'migrations'
)
select tbl, idxname, method, uniq, pk, valid, keycols, coalesce(inclcols, '') as inclcols, has_expr,
       coalesce(pred, '') as pred, coalesce(contype, '') as contype, coalesce(conname, '') as conname,
       idx_bytes, tbl_bytes, idx_scan, tup_read, tup_fetch, coalesce(last_idx_scan::text, '') as last_idx_scan, def
from idx order by tbl, idxname;
