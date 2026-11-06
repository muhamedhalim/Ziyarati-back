-- Weekly query review (READ-ONLY). Run through the ops task zt-production-psql
-- (default_transaction_read_only=on) as ziyarati_admin. Output is normalised query text
-- (literals are $n) plus timings; no row data. Do not paste output into tickets without
-- checking that no query text contains an inline literal.

\echo ## window
select stats_reset, now() as now, pg_size_pretty(pg_database_size(current_database())) as db_size
from pg_stat_statements_info;

\echo ## top 20 by total execution time
select left(regexp_replace(query, '\s+', ' ', 'g'), 140) as query,
       calls,
       round(total_exec_time::numeric, 1) as total_ms,
       round(mean_exec_time::numeric, 2)  as mean_ms,
       round(max_exec_time::numeric, 1)   as max_ms,
       rows,
       round(100 * shared_blks_hit::numeric / nullif(shared_blks_hit + shared_blks_read, 0), 1) as hit_pct
from pg_stat_statements
where dbid = (select oid from pg_database where datname = current_database())
order by total_exec_time desc
limit 20;

\echo ## top 10 by calls
select left(regexp_replace(query, '\s+', ' ', 'g'), 140) as query,
       calls,
       round(mean_exec_time::numeric, 3) as mean_ms
from pg_stat_statements
where dbid = (select oid from pg_database where datname = current_database())
order by calls desc
limit 10;

\echo ## top 10 by mean time (calls >= 20)
select left(regexp_replace(query, '\s+', ' ', 'g'), 140) as query,
       calls,
       round(mean_exec_time::numeric, 2) as mean_ms,
       round(stddev_exec_time::numeric, 2) as stddev_ms
from pg_stat_statements
where calls >= 20
  and dbid = (select oid from pg_database where datname = current_database())
order by mean_exec_time desc
limit 10;

\echo ## literal check: statements whose text contains a quote or a long digit run (should be 0)
select count(*) as suspicious
from pg_stat_statements
where query ~ $q$'[^']{3,}'$q$ or query ~ '\d{6,}';
