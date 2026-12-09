# Index evidence collection (indexing audit P1-A)

Read-only operator steps from `specs/database-indexing-audit/07-prioritized-optimization-roadmap.md` §P1-A.
Every index **removal** in that roadmap is blocked until this evidence exists. Nothing here writes to the database.

Run everything through the existing ops task `zt-production-psql` (`default_transaction_read_only=on`), the same path as
`sql/top-queries.sql`, or through the read-only DBeaver path in `db-access.md`. `pg_stat_statements` and other sessions'
statistics need a role with `pg_read_all_stats`. Output is catalog metadata, counters and normalised query text, never row data.

| Step | Script | Cadence | Pass condition |
|---|---|---|---|
| 1. Schema matches canonical | `sql/index-inventory.sql` (and `tests/load/reports/P0.2_PRODUCTION_VERIFICATION.sql`) | once, then after each index migration | After migration `1730192800000`: 813 indexes, 258 primary keys, 221 unique non-PK, 1 exclusion, **0 invalid**. The full structural comparison (by definition, not name) is `sql/canonical-schema-check.sql`; see `specs/database-indexing-audit/21-production-verification-runbook.md`. `payments` must have `UQ_payments_tenant_idempotency_key` and no global unique on `idempotency_key` alone. Diff the inventory section against the canonical inventory by structure, not name. **Any canonical UNIQUE or EXCLUDE guard missing in production is a P0: stop and escalate.** |
| 2. `pg_stat_statements` present | `select * from pg_extension where extname = 'pg_stat_statements'`. If absent: `sql/enable-pg-stat-statements.sql` (needs `rds_superuser`) | once | One row returned |
| 3. Statistics snapshot | `scripts/index-stats-snapshot.sh` (timestamped CSV directory per run; deltas with `scripts/db/index-stats-delta.ts`), or `sql/index-stats-snapshot.sql` interactively | daily, for at least 30 days, covering month close, renewals, settlement and a retention run | 30 consecutive snapshots. Each snapshot's `window` section shows whether a stats reset or restart happened. A gap means restarting the 30-day count for any decision that depends on it. |
| 4. Top statements | `sql/top-queries.sql`; Performance Insights for wait events (7-day retention) | weekly | Confirms which query shapes in audit files `03` and `04` exist at production scale |

## What the evidence is for

- **Zero-scan decisions:** an index is a removal candidate only if its `idx_scan` *delta* is about 0 across the whole window,
  `last_idx_scan` is empty or older than the window, and it backs no constraint (`contype` empty in the inventory).
  A zero counter on its own never qualifies.
- **P1-B adoption** (migration `1730191600000-TenantReadPathIndexes`): the snapshot's last section should show `idx_scan`
  growing on the four new indexes and `seq_scan` / `seq_tup_read` on their tables flattening after the deploy.
- **Sizes:** `idx_bytes`, `heap_bytes`, `index_bytes` answer audit question 7 (largest storage consumers), which was not
  measurable on the near-empty scratch database.

## Do not

- Run `CREATE`/`DROP INDEX`, `REINDEX`, `VACUUM FULL`, `pg_stat_reset*` or `pg_stat_statements_reset()` as part of this
  collection. A reset destroys the evidence window.
- Paste query text into tickets without checking it has no inline literals (see the note in `sql/top-queries.sql`).
