# DR drill record (P2-4 / BDR-02)

Copy this file to `dr-drill-YYYY-MM-DD.md` for each drill and fill it in. Run one drill per quarter and after any
change to the database, the backup plan or the deploy path. A drill **never overwrites production**: restore to a
new instance with a drill name, and delete it afterwards.

## Header

| Field | Value |
|---|---|
| Date and time (UTC) | |
| Run by / witnessed by | |
| Scenario | database loss / bad migration / compromised credentials / isolated-vault restore |
| Source | PITR (time) / recovery point in `zt-production-primary` / recovery point in `zt-production-isolated` |
| Target instance name | `zt-production-pg-drill-YYYYMMDD` |

## Timeline (copy times from the CLI output, not from memory)

| Step | Start | End | Minutes |
|---|---|---|---|
| Restore requested | | | |
| Instance connectable | | | |
| Instance `available` | | | |
| Secret `zt/production/database-url` repointed (DRILL: point a scratch copy of the secret, never the live one) | | | |
| API + worker rolled onto it (DRILL: staging stack) | | | |
| Readiness `ok` | | | |

**Measured RTO** (request to readiness ok): ____ min. **Measured RPO** (restore point to the last committed row): ____ min.

## Verification (read-only)

- [ ] PostgreSQL version, table count and last migration id match the source
- [ ] Row counts for tenants, users, payments, audit_logs match (state any expected churn, e.g. `refresh_tokens`)
- [ ] Ledger trigger `transactions_no_mutate` present
- [ ] The application role `ziyarati_app` can connect

## Isolated-vault restore (required once, P0-3 acceptance)

- Recovery point ARN used from `zt-production-isolated`:
- Restore completed: yes / no. Parameter group applied: yes / no.

## Cleanup

- [ ] Drill instance deleted (`aws rds delete-db-instance ... --skip-final-snapshot` on the DRILL instance only)
- [ ] Scratch secret copy deleted
- [ ] No production resource was modified (list `aws rds describe-db-instances` before and after)

## Findings and follow-ups

| Finding | Owner | Due |
|---|---|---|
| | | |
