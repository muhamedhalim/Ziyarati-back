-- Daily index/table statistics snapshot (READ-ONLY). Database indexing audit 2026-12-09,
-- roadmap step P1-A.3 (monitoring gap G-02). Counters are cumulative and are lost on a stats
-- reset or crash, so ONE reading proves nothing: keep a dated CSV per day and compare deltas
-- over at least 30 days. Always keep the "window" section with the snapshot, so a reset or
-- restart is visible as a gap rather than mistaken for non-use. Counters and sizes only.
\pset footer off
\echo ## window
select now() as captured_at, pg_postmaster_start_time() as started_at,
       stats_reset as db_stats_reset, xact_commit, xact_rollback, deadlocks, temp_files, temp_bytes
from pg_stat_database where datname = current_database();

\echo ## indexes
select s.relname as tbl, s.indexrelname as idxname, s.idx_scan, s.idx_tup_read, s.idx_tup_fetch,
       s.last_idx_scan, pg_relation_size(s.indexrelid) as idx_bytes
from pg_stat_user_indexes s
where s.schemaname = 'public'
order by s.relname, s.indexrelname;

\echo ## tables
select relname as tbl, seq_scan, seq_tup_read, last_seq_scan, idx_scan, n_live_tup, n_dead_tup,
       n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd, n_tup_del,
       n_mod_since_analyze, last_autovacuum, last_autoanalyze, autovacuum_count, autoanalyze_count,
       pg_relation_size(relid) as heap_bytes, pg_indexes_size(relid) as index_bytes,
       pg_total_relation_size(relid) as total_bytes
from pg_stat_user_tables
where schemaname = 'public'
order by relname;

\echo ## P1-B adoption check - expect idx_scan to grow and table seq_scan to stop growing
select s.relname as tbl, s.indexrelname as idxname, s.idx_scan, t.seq_scan as table_seq_scan, t.seq_tup_read
from pg_stat_user_indexes s
join pg_stat_user_tables t on t.relid = s.relid
where s.indexrelname in ('IDX_appointment_history_appointment_created',
                         'IDX_appointment_notes_appointment_created',
                         'IDX_customer_files_tenant_customer_created',
                         'IDX_ai_conversations_tenant_created')
order by s.relname;
