#!/usr/bin/env sh
# Daily index/table statistics snapshot (READ-ONLY) — database indexing audit G-02.
#
# Writes one timestamped directory of CSV files per run and never deletes old ones,
# so deltas can be computed over any window with scripts/db/index-stats-delta.ts.
#
# Usage (operator; connection via the standard libpq variables or PGURI, using a
# role with pg_read_all_stats — see specs/database-indexing-audit/21-production-verification-runbook.md):
#   SNAPSHOT_DIR=/secure/index-stats PGURI="postgres://…" ./index-stats-snapshot.sh
#
# Never resets statistics, never writes to the database (default_transaction_read_only=on).
set -eu
: "${SNAPSHOT_DIR:?set SNAPSHOT_DIR}"
STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
OUT="$SNAPSHOT_DIR/$STAMP"
mkdir -p "$OUT"
export PGOPTIONS="${PGOPTIONS:-} -c default_transaction_read_only=on"
q() { psql ${PGURI:+"$PGURI"} -X -q --csv -v ON_ERROR_STOP=1 -c "$2" > "$OUT/$1.csv"; }

q window "SELECT now() AS captured_at, pg_postmaster_start_time() AS started_at, stats_reset, xact_commit, xact_rollback, deadlocks, temp_files, temp_bytes FROM pg_stat_database WHERE datname = current_database()"
q indexes "SELECT s.relname AS tbl, s.indexrelname AS idx, s.idx_scan, s.idx_tup_read, s.idx_tup_fetch, s.last_idx_scan, pg_relation_size(s.indexrelid) AS idx_bytes, i.indisunique AS uniq, EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = s.indexrelid AND c.contype IN ('p','u','x')) AS backs_constraint FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid WHERE s.schemaname = 'public' ORDER BY 1, 2"
q tables "SELECT relname AS tbl, seq_scan, seq_tup_read, last_seq_scan, idx_scan, n_live_tup, n_dead_tup, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd, n_tup_del, last_autovacuum, last_autoanalyze, autovacuum_count, pg_relation_size(relid) AS heap_bytes, pg_indexes_size(relid) AS index_bytes FROM pg_stat_user_tables WHERE schemaname = 'public' ORDER BY 1"
if psql ${PGURI:+"$PGURI"} -X -qAt -c "SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'" | grep -q 1; then
  q statements "SELECT queryid, calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 3) AS mean_ms, rows, shared_blks_hit, shared_blks_read, left(regexp_replace(query, '\s+', ' ', 'g'), 300) AS query FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY total_exec_time DESC LIMIT 200"
fi
echo "snapshot written: $OUT"
