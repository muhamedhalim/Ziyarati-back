# ZiyaraTech — AWS RDS & Database Strategy Audit (2026-10-30)

> **Status 2026-12-14 (infrastructure readiness review, specs/023-infrastructure-readiness-dr/REPORT.md).** Point-in-time snapshot of 2026-10-30; superseded where they differ by: backup retention **35 d** (was 14), AWS Backup daily + logically air-gapped copy + monthly restore test (2026-11-24 apply), and owner decision **V-1** (2026-11-16) keeping **Single-AZ**. The report recommends an **in-place** Multi-AZ conversion (`multi_az = true`, one change on its own, low-traffic window, staging rehearsal first; online, no reboot; about +USD 37.5/month) before launch, with client-side DB keepalive / query timeouts (P0-3) deployed first. Not applied; needs the owner's approval.

Account `<account-id>`, `eu-central-1`. Tags: **[V]** verified live (AWS CLI / read-only SQL today), **[C]** derived from code, **[A]** assumption.
No AWS resource was modified. One read-only `psql` ECS task (`zt-production-psql`, `default_transaction_read_only=on`) was run; it printed counts/sizes/names only, no row contents.
No secret values appear here.

---
## A. Current infrastructure

| Item | State |
|---|---|
| RDS `zt-production-pg` | PostgreSQL **17.9**, **db.t3.small, Single-AZ** [V] (cut from t3.medium Multi-AZ on 2026-10-16), 50 GB gp3 / 3000 IOPS / 125 MB/s, autoscale to 200 GB, KMS-encrypted (key rotation on), `PubliclyAccessible=false`, **deletion protection ON**, backup retention **14 d** (PITR window 2026-10-16 → now), PI 7 d, Enhanced Monitoring 60 s, logs `postgresql`+`upgrade` (30 d), IAM auth OFF, RDS-managed master secret (rotated 2026-10-29), CA `rds-ca-rsa2048-g1` (valid to 2027-10-08), pending OS update |
| Param group `zt-production-pg17` | `max_connections=300`, `log_min_duration_statement=1000`, `log_lock_waits=1`, `rds.force_ssl=1`, `shared_preload_libraries=pg_stat_statements` |
| Network | VPC `zt-production-vpc` 10.20.0.0/16; subnet group `zt-production-data` over 3 AZs; DB SG allows 5432 **only** from api + worker SGs; **1 NAT** (eu-central-1c); leftover default VPC `vpc-06113002…` |
| Compute | ECS Fargate cluster `zt-production`: api 2/2 (td rev 39, 0.5 vCPU/1 GB), worker 1/1 (rev 35). No EC2. Pools: 10 per api task + 10 worker → worst case ≈30 conns vs 300 |
| Cache | Valkey `zt-production-valkey` 2× cache.t4g.micro, failover, TLS + at-rest, 7-d snapshots |
| Storage | S3 `zt-production-uploads-…` (versioning ON), alb-logs, cloudtrail, flowlogs, tfstate buckets |
| Security services | CloudTrail (multi-region, log validation), GuardDuty, WAF, ~55 CloudWatch alarms, SNS email subs confirmed |
| Backups | 15 automated snapshots (daily 22:10 UTC) + PITR. **0 manual snapshots. No AWS Backup plan or vault. No cross-region copy** (`dr_backup_region=""`) |
| Environments | Production only. `environments/staging` Terraform exists (db.t4g.micro, deletion protection off, 7-d backups) but **nothing deployed** |
| Power script | `infra/scripts/zt-power.sh` (`zt-stop`/`zt-start`); **never run against live AWS** per its own doc |

**Live DB facts [V]:** 20 MB total, 172 tables (69 non-empty), extensions `uuid-ossp, vector 0.8.1, btree_gist, pg_trgm`, 174 migrations applied, **8 tenants / 14 users**, `transactions_no_mutate` trigger present, roles `ziyarati_admin` (createdb) + `ziyarati_app`, 6 idle-in-pool + 10 idle + 1 active connections, 0 long transactions, `lock_timeout=0`, `ssl=on`.

**Discrepancies between docs and reality [V]:** `DISASTER-RECOVERY.md` still says Multi-AZ and instance `zt-prod-pg` (live: Single-AZ, `zt-production-pg`). `pg_stat_statements` is **preloaded but `CREATE EXTENSION` was never run** (`relation does not exist`), so no slow-query history exists yet.

---
## B. Current database risks (prioritized)

| # | Sev | Risk | Evidence |
|---|---|---|---|
| 1 | **High** | Single-AZ instance: AZ/host failure = downtime until RDS recovers or a PITR restore (RTO est. 1–3 h, **never measured**) | [V] MultiAZ=false; DR doc §1 |
| 2 | ~~High~~ **Resolved 2026-11-02** | ~~No restore drill ever run~~ — two restores (PITR and AWS Backup) completed, verified against the source and measured: connectable in ≈ 5–10 min, `available` ≈ 13.5 min | DR doc §2 "Measured restore drill" |
| 3 | **High → Medium (partly resolved 2026-11-02)** | In-region AWS Backup vault `zt-production-primary` now exists with a daily plan, a governance-mode lock (min 7 d) and PITR 35 d; first on-demand recovery point COMPLETED. **Still open:** same account and region (D-1), governance lock is reversible by an admin (compliance mode awaits counsel) | [V] `describe-backup-vault` Locked |
| 4 | **High** | Region-loss RPO unbounded; decision D-1 still open | [V] `dr_backup_region=""` |
| 5 | **High** | Tenant isolation is application-level only (no RLS); 15 tenant tables lacked FK to `tenants` (P0.7) | [C] no `CREATE POLICY` in src |
| 6 | Med | Alerts go to one personal email; no on-call path | [V] SNS subs |
| 7 | Med | Only `transactions` is trigger-protected append-only; `payments`, `audit_logs`, `subscription_invoices` are mutable by the app role | [C] |
| 8 | Med | `lock_timeout` unset: a migration/DDL can queue behind a long query and stall every request | [V]/[C] |
| 9 | Med | Migrations run on every boot (advisory lock) **and** in the deploy migrate task; several `up()` migrations delete/dedup rows. Forward-only discipline not enforced | [C] |
| 10 | Med | `railway-migrate-task.sh reset` = `DROP SCHEMA public CASCADE` aimed at prod RDS (superseded, never run) – a loaded footgun | [C] |
| 11 | Med | `ziyarati_admin` (createdb) is the credential in the ops `psql` task def; IAM auth off | [V] |
| 12 | Low | 103 non-unique indexes with 0 scans (only 20 MB of data, so not meaningful yet; re-check after real traffic) | [V] |
| 13 | Low | ~~`pg_stat_statements` not created~~ (created and reset 2026-11-02, `track_utility=off`); pending RDS OS update; default VPC left over; stale DR doc | [V] |
| 14 | Low | No prod→staging sanitizer exists; restoring prod into staging would leak patient data | [C] |
| 15 | Fin | Cost is not DB-driven: RDS ≈ $1.2/day of ≈ $7.9/day gross (~$240/mo) | [V] Cost Explorer |

Not found (good): public access, unencrypted storage, missing SSL (`force_ssl=1`, prod client uses `rejectUnauthorized:true` [C]), long transactions, connection pressure (max 20 of 300 over 14 d), CPU (avg 5 %, max 10 %), memory/swap, storage (<1 GB used), IOPS (~2).

---
## C. Reset recommendation

**Context [V]:** DB is 20 MB, 8 test tenants, 1 test payment, 9 deletion-evidence rows, 93 audit rows. Owner confirmed test-only.

| Scenario | How | Downtime | Data-loss risk | Cost | Prod-suitable? |
|---|---|---|---|---|---|
| 1. Delete records, keep instance | `tenant-offboard` per tenant, or truncate | none | **High**: FK order, `transactions` trigger blocks DELETE, seeded permissions/roles/super-admin must survive, audit/deletion evidence | $0 | **No** for general use; OK only per-tenant via `tenant-offboard` (it suspends first, refuses ledger rows without `--purge-ledger`) |
| 2. Drop & recreate database/schema | stop app, `DROP DATABASE`, recreate, migrate, seed | ~15 min | Everything; needs a snapshot first | $0 | Acceptable **once, pre-launch**, but leaves the same instance (history in PITR/PI/logs still contains test data) |
| 3. Delete & recreate RDS | new Terraform instance | 30–60 min | Total; deletion protection must be lifted; final snapshot | ≈0 | Heavy, needs Terraform state surgery; no advantage over 5 |
| 4. Restore clean snapshot | needs a clean snapshot that doesn't exist | 20–40 min | Low | small | Only after you create one (see below) |
| 5. **New clean instance** | Terraform/`restore` not used; create empty, run migrations + seed, repoint secret | **~5 min cutover** (rolling restart) | None to old data (kept as rollback) | + ~1 instance-day | **Yes. Recommended** |
| 6. Clone prod to another instance | snapshot-restore | 20–40 min | Copies test data (fine) or real data (leak risk) | + instance | For staging only, and only sanitized |

**Recommendation for ZiyaraTech:** do **not** SQL-clean. Because the DB is tiny and disposable:
1. Take a manual snapshot `zt-production-pg-pre-launch-testdata-20261030` (kept as evidence/rollback; delete later per retention policy).
2. Stand up a clean `zt-production-pg` via the reviewed Terraform path (or, simplest and equivalent for 20 MB: on the existing instance, scale api/worker to 0, `DROP DATABASE ziyarati; CREATE DATABASE ziyarati` as `ziyarati_admin`, run `migrate.js run`, run seed, re-grant `ziyarati_app`, scale up). Option "new instance" is preferred if you also want to **purge test data from PITR history and PI**: a new instance has none of it; the old instance's backups age out in 14 d or are deleted with it.
3. Create the real super-admin (the seed creates one; the notes say a real one is required before go-live), approve the first real tenant through the normal flow.
4. Run `P0.3_PRODUCTION_VERIFICATION.sql`; expect `P03_STATUS=ENFORCED`.
5. Take the baseline snapshot `…-launch-baseline`.

Rule going forward: after the first real customer, **no reset of production, ever**. Individual tenants leave through `tenant-offboard` (audited, suspend-first). Ledger, payments, audit and deletion evidence are excluded from automatic purges by design [C].

Secrets to carry over unchanged: `CREDENTIALS_ENCRYPTION_KEY` (losing it makes stored tenant credentials unrecoverable), JWT secrets. Rotate them first if `.env.strix` exposure (earlier audit) is unresolved; with an empty DB that rotation is free now.

---
## D. Recommended AWS architecture (6–12 months)

```mermaid
flowchart LR
  U[Users / WhatsApp / Tap webhooks] --> WAF --> ALB
  ALB --> API["ECS api x2 (2 AZ)"]
  API --> PG[("RDS PG17 primary<br/>Multi-AZ at first paying clinic")]
  API --> V[(Valkey)]
  W["ECS worker x1"] --> PG
  W --> V
  PG -. "PITR 14-35 d + daily auto snapshots" .-> BK[(Automated backups)]
  PG -. "daily AWS Backup, vault-locked" .-> VAULT[(Backup vault, same account)]
  VAULT -. "only if D-1 approved" .-> DR[(DR region vault)]
  STG["Staging: db.t4g.micro (stop when idle), synthetic data"]
  DEV["Developer laptops: local Postgres only"]
  PG -. "NEVER restored into staging" .-x STG
```

| Layer | Now (pre-launch) | At first real clinic | When load justifies |
|---|---|---|---|
| RDS | db.t3.small Single-AZ | **Multi-AZ** (≈ +$30/mo; justification: patient data + payments, RTO 1–2 min vs hours) | t3.medium → m/t4g; storage autoscale already on |
| Backups | PITR 14 d | + AWS Backup daily, vault, retention 35 d, plus manual pre-migration snapshots | vault lock (compliance mode) after policy is final |
| Replica | none | none | Read replica only if reporting/analytics queries hurt OLTP (see §F) |
| Staging | none | separate micro instance with synthetic seed, started only when used | Blue/Green for major-version upgrades |
| Access | app role + admin via ops task | IAM auth for humans/ops via a bastion-less SSM/ECS task; admin password only in Secrets Manager | RDS Proxy only if connection churn appears |
| Network | 1 NAT | keep 1 NAT; accept egress SPOF or add 2nd NAT at ~$41 | – |

No component is added purely for completeness. Items marked "when" have measurable triggers in §F.

---
## E. Database operations runbook

Use `MSYS_NO_PATHCONV=1` in Git Bash; always pass `--region eu-central-1`. Never run these against the wrong instance: check `describe-db-instances` first.

1. **Snapshot (manual, safe, non-disruptive):**
   `aws rds create-db-snapshot --db-instance-identifier zt-production-pg --db-snapshot-identifier zt-production-pg-<reason>-<yyyymmdd> --tags Key=retain,Value=<until>` then `aws rds wait db-snapshot-available …`. Take one **before every migration deploy that has DDL/DELETE**.
2. **Restore snapshot (never over prod):** `aws rds restore-db-instance-from-db-snapshot --db-instance-identifier zt-production-pg-restore-<d> --db-snapshot-identifier <id> --db-subnet-group-name zt-production-data --vpc-security-group-ids sg-059d67c802a59bc8b --no-publicly-accessible --deletion-protection`. Then verify with the ops psql task (point `PGHOST` override) and run `P0.3_PRODUCTION_VERIFICATION.sql`. Delete the copy when done.
3. **Recover deleted data (DR-6):** `restore-db-instance-to-point-in-time --source-db-instance-identifier zt-production-pg --target-db-instance-identifier zt-production-pg-pitr-<d> --restore-time <UTC ts just before the mistake>` (same subnet group/SG/KMS) → `pg_dump` only the affected tenant/tables → import into prod inside a transaction → record in the incident log → delete the restore. Window: 14 d; the earliest restorable time today is 2026-10-16.
4. **Clone prod → staging:** *only* a sanitized copy. No sanitizer exists today **[C]**, so until one is written and reviewed: **do not copy prod into staging**; seed staging with synthetic data (`seed:rtl` fixtures exist and refuse to run in production [C]). When a sanitizer is built: restore snapshot into a *production-account* scratch instance → run anonymization (names, phones, emails, clinical notes, conversations, tokens, `CREDENTIALS_ENCRYPTION_KEY`-encrypted fields nulled, webhooks disabled, all provider keys replaced) → verify with a PII scan → `pg_dump`/snapshot-share the sanitized result → destroy the scratch instance. Staging must use its own KMS key and secrets; never share the prod CMK.
5. **Reset staging:** drop/recreate DB, `migrate.js run`, seed, synthetic fixtures. Safe because staging has no real data and its own instance.
6. **Migrations (production):** (a) manual snapshot; (b) deploy via `ecs-deploy.sh` migrate task (exit 0 required before rollout); (c) expand → migrate → contract, one release of backward compatibility; (d) prefer `SET lock_timeout='5s'` inside DDL migrations and `CREATE INDEX CONCURRENTLY`; (e) rollback = redeploy previous image (circuit breaker), data fix via `migrate.js revert` only for a single known step; destructive down() only after a snapshot. Note boot-time migrations also run under the advisory lock; keep migrations idempotent.
7. **Switch to a replacement instance without losing transactions:** (1) build the new instance (restore from a fresh snapshot or empty if pre-launch); (2) for live data: put the app in maintenance (scale **worker to 0 first**, then api to 0, so no webhooks/jobs write), take a final snapshot/PITR restore to the new instance (or use DMS/logical replication if the downtime budget is zero); (3) update `zt/production/database-url` secret host; (4) `ecs update-service --force-new-deployment` api then worker; (5) verify `/api/v1/system/health/readiness` (schemaGuards) and a test booking/payment; (6) keep the old instance 7 d, then delete with a final snapshot. Tap/Meta webhooks that arrive during the window get 503 and are retried by the providers; reconcile payments after (see `tap-payments-rollout.md`). Update Terraform state (`import`) or the identifier in tfvars in the same change.
8. **Restore drill (quarterly):** run #2 into a throwaway instance in the production account, time it end-to-end (restore + app pointed at it + verification SQL), record the measured RTO in `DISASTER-RECOVERY.md`, delete.
9. **Enable query stats (low risk, once):** `CREATE EXTENSION pg_stat_statements;` as `ziyarati_admin` (preload is already configured).

---
## F. Performance and scaling

Measured over 14 d [V]: CPU 4–10 %, connections 3–20 of 300, freeable memory ≥1.0 GB of 2 GB, storage 49.6 GB free of 50, read IOPS ~0.3, write IOPS ~2, disk queue ~0, CPU credit balance 260–576 (never starved), swap ≤1.5 MB. Largest table is 336 KB; DB 20 MB. **There is no real workload yet**, so there is nothing to tune; the data model does not tell us scaling needs, load does.

Code-level observations [C]: pool max 10+10 per task is conservative; `statement_timeout` 30 s api / 120 s worker is sane; `lock_timeout` missing (add 5–10 s for the app role or per migration); no partitioning (fine until `messages`, `whatsapp_webhooks`, `api_logs`, `analytics_events`, `ai_messages` reach millions of rows; retention jobs already prune several); seq-scan counts are on tiny tables (benign today). 103 unused non-unique indexes exist: do not drop any until 30–60 days of real traffic.

| Action | Trigger (measured) |
|---|---|
| Upgrade instance class | CPU credit balance < 50, or CPU >60 % sustained, or freeable memory < 300 MB, or conns > 80 % of the pool budget |
| Storage | autoscaling already enabled (50→200 GB); alarm at <20 % free exists |
| Read replica | analytics/reporting queries cause p95 API latency regression, or read CPU >60 % with write CPU low. **Not a DR/HA tool** |
| RDS Proxy | connection churn: many short Fargate tasks pushing `DatabaseConnections` toward 200+, or failover reconnect storms. Not needed at 20 conns |
| Query optimization | enable `pg_stat_statements`; review top 20 by total time weekly once real traffic exists; slow log threshold is 1 s |
| Caching | Valkey already caches analytics/access; add only after a measured hot read path |

---
## G. Decision matrix

| Option | Problem solved | HA | DR | Read scale | Independent env | Cost | Limits | Use for ZiyaraTech |
|---|---|---|---|---|---|---|---|---|
| Automated backups + PITR | accidental delete, corruption | no | in-region | no | restore creates new instance | included up to DB size | in-region; vanish with the instance unless kept | **Have it (14 d)**; raise to 35 d at launch |
| Manual snapshots | pre-change safety, long retention | no | yes (copyable) | no | yes | $0.095/GB-mo | manual | Before every risky change |
| AWS Backup | policy, vault lock, cross-region/account copy | no | yes | no | yes | small | needs vault design | **Add before launch** |
| Snapshot restore | new instance from point | no | yes | no | yes | new instance | 20–40 min | Staging seed (sanitized), drills |
| Read replica | read scaling | no (async) | weak | **yes** | no | 1 instance | lag, async | Not now |
| Cross-region replica | regional DR | no | **yes** | limited | no | instance + transfer | residency question (D-1) | Only if counsel approves a DR region |
| **Multi-AZ** | AZ/host failure | **yes** (sync, RPO 0, 1–2 min) | AZ only | no | no | ≈ 2× instance | not a backup | **Enable at first real clinic** |
| Blue/Green | major upgrades, schema/param changes with minutes of switch | n/a | n/a | n/a | staged copy | temp 2× | not for cross-version data fixes | PG 17→18 later |
| DMS | zero-downtime migration, engine moves | no | no | no | yes | task cost | complexity | Only for a live-data instance swap with no downtime budget |

Direct answers to the brief's questions:
- *When a production replica?* Only on a measured read-pressure trigger above, or cross-region only with D-1 approval.
- *Staging separate instance?* Yes, separate (never a database in the prod instance), `db.t4g.micro`, started on demand.
- *Safe prod copy for testing?* Snapshot → restore **inside the production account** → sanitize → only then expose; until a sanitizer exists, synthetic data only.
- *Prevent leakage into staging?* No restore of prod snapshots into staging, separate KMS key/secrets, SCP/IAM deny on sharing prod snapshots, sanitizer with a PII scan gate.
- *Multi-AZ vs replica?* Multi-AZ for availability; replica for read load.
- *Accidental deletion?* PITR to a new instance and extract (runbook 3).
- *Migrate without losing transactions?* Runbook 7 (quiesce worker then api, final snapshot/PITR, repoint, verify) or DMS if zero downtime is required.

---
## H. Customer data protection audit

| Control | Status |
|---|---|
| Encryption at rest | [V] KMS CMK, rotation on |
| In transit | [V]/[C] `rds.force_ssl=1`, `ssl=on`, client verifies CA in prod |
| Public access / SG | [V] private, only api/worker SGs |
| Deletion protection | [V] on |
| Automated backups / PITR | [V] 14 d; **gap**: no manual snapshots, no vault, no drill |
| Snapshot retention policy | **Gap**: undefined beyond 14 d |
| Secrets | [V] Secrets Manager; master secret auto-rotating; **gap**: app DB role password not rotated, `zt/production/*` secrets have no rotation |
| IAM database auth | off (acceptable for app; consider for humans) |
| DB access permissions | [V] app role non-super; admin role has createdb; limit admin use to the ops task |
| Audit logging | [V] CloudTrail, `log_lock_waits`, slow log; **gap**: no `pgaudit` for data-access auditing (app-level `audit_logs` and `clinical_access_logs` exist [C]) |
| Tenant isolation | **Gap**: app-level only; no RLS (see risk 5) |
| Financial integrity | `transactions` append-only trigger [V]; `payments`/invoices/audit mutable [C] |
| Sensitive data in logs | `log_parameter_max_length=0` [V] (parameters not logged) – good |
| Residency | eu-central-1 chosen (D-1); DR copy not approved |

---
## I. Operational strategy and the power script

**Deployments:** CI builds image → `ecs-deploy.sh` runs the migrate task, then rolls api/worker with circuit breaker. **Keep.**
**Environment separation:** prod and staging in separate Terraform roots/state; staging empty/synthetic.

**`zt-power.sh` safety [from script + doc; not run live]:**
- Stop scales api→worker to 0 and calls `stop-db-instance` (Single-AZ only). Stopping RDS does **not** delete data, snapshots or automated backups; storage and backups keep billing. **But:** PITR is unavailable while stopped, RDS auto-starts after 7 days, ALB returns 503, Tap/Meta/WhatsApp webhooks are lost to retries, and scheduled jobs (reminders, billing sweeps) do not run.
- Safe to stop: ECS api/worker; RDS **only** pre-launch or in staging. Must never be stopped/deleted: RDS storage/backups/snapshots, KMS key, Secrets Manager, S3 uploads (versioned), CloudTrail logs, Terraform state, ECR images.
- **Rule:** once real customers exist, use `zt-stop` only for staging (`ZT_ENV=staging`, untested). Production stays up; the cost saved (≈$0.12/stopped hour) is not worth missed webhooks and an RDS that auto-restarts uncontrolled.
- Before relying on it: run `zt-status` and `zt-stop --dry-run` from CloudShell once.

**Monitoring:** daily: alarm state, ALB 5xx/p95, RDS `FreeStorageSpace`, `CPUCreditBalance`, `DatabaseConnections`, failed jobs, last automated backup success, GuardDuty findings. Weekly: slow-query top 20 (after enabling stats), storage growth, unused-index list (30+ days), snapshot inventory, pending maintenance (currently a pending OS update), Cost Explorer, Valkey memory, SES bounce/complaint, access/IAM changes in CloudTrail. Alerts: add a second recipient (shared mailbox) and an SMS/on-call target; today everything goes to one inbox.

**Security updates:** accept RDS minor/OS updates in the Friday 00:00 UTC window after a snapshot; track PG 17 minor releases; rebuild the Node image monthly (`apk upgrade`).

**Incident response:** follow `INCIDENT-RESPONSE.md`; DB incidents: freeze deploys → snapshot → PITR to new instance → extract → record.

---
## J. Cost optimization

Gross ≈ **$7.9/day ≈ $240/mo** [V] (Oct 22–29 flat). Oct 17–29 by service: ECS $26.7, EC2-Other (NAT) $16.3, RDS $16.0, CloudWatch $11.2, ElastiCache $9.0, ELB $8.5, WAF $6.3, VPC (IPv4) $6.3, KMS $1.3. RDS ≈ $13.1 compute + $2.9 storage for 13 days.

- RDS is already right-sized; **do not cut further** (no cheaper class meets Postgres+pgvector memory comfortably). No unused replicas, no snapshot accumulation (15 automated, auto-expiring), no oversized storage.
- Adding Multi-AZ at launch ≈ +$30/mo; AWS Backup ≈ $1–3/mo at this size; manual snapshots ≈ pennies at 20 MB.
- Savings that don't touch data safety: CloudWatch ($11 for 13 d, review Container Insights / log retention), WAF in count mode still billed, unused default VPC has no cost. Verify credits status (`AWS-COST-FORENSICS` said credits ended ~Oct 19–20) and set a budget alert at 80 % of an actual net figure.

---
## K. Roadmap

| When | Task | Sev | Impact | Cost | Effort |
|---|---|---|---|---|---|
| **Before real customers** | Manual snapshot, then clean DB (new instance or recreate DB) + migrations + seed + real super-admin | High | High | ~0 | S |
| | Restore drill with measured RTO; record in DR doc | High | High | ~$1 | S |
| | Enable Multi-AZ (or sign written risk acceptance) | High | High | +$30/mo | XS |
| | AWS Backup daily plan + vault; manual snapshot SOP | High | High | ~$2/mo | S |
| | Decide D-1 (DR region or accepted risk), written | High | High | 0–$15/mo | decision |
| | `CREATE EXTENSION pg_stat_statements`; add `lock_timeout` | Med | Med | 0 | XS |
| | Second alert recipient + on-call; confirm budget | Med | Med | 0 | XS |
| | Resolve credential rotation (`.env.strix`) while DB is empty | High | High | 0 | S |
| | Apply pending RDS OS update in window | Low | Low | 0 | XS |
| **Month 1** | Weekly review routine; first slow-query/index review with real traffic | Med | Med | 0 | S |
| | Delete default VPC leftovers, fix stale DR doc | Low | Low | 0 | XS |
| | Run `zt-power.sh` dry-run; decide staging use | Low | Low | 0 | XS |
| **Months 1–3** | Build PII sanitizer + deploy staging (micro, on-demand) | Med | Med | ~$15/mo while up | M |
| | Retention 35 d if policy requires; rotate app DB password | Med | Med | small | S |
| | DB-level append-only for payments/audit; missing tenant FKs; evaluate RLS | Med–High | High | 0 | M–L |
| **Months 6–12** | Read replica / RDS Proxy / bigger class **only on triggers** | – | – | per trigger | S |
| | Quarterly restore drills; Blue/Green for PG major upgrade | Med | Med | temp | S |
| | Cross-region DR only if legal approves | – | – | $5–15/mo+ | M |

---
## L. Final recommendations

1. **Current RDS:** keep `zt-production-pg` as the production instance's identity, but treat its contents as disposable test data. Don't touch it further until a manual snapshot exists.
2. **Reset or new?** Reset **once, now**, by creating a clean database (new instance preferred to also purge test data from backups/PI; DROP/CREATE DATABASE is acceptable at 20 MB). Never SQL-clean, never reset after launch.
3. **Separate staging/prod?** Yes, separate instance, VPC-isolated by SG, own KMS and secrets, synthetic or sanitized data only.
4. **Backup strategy:** PITR 14→35 d + daily AWS Backup vault + manual snapshot before each risky migration + quarterly restore drill; cross-region only via D-1.
5. **Replication:** Multi-AZ at first real clinic; read replica only on measured read pressure; cross-region only with legal approval.
6. **Before onboarding:** items in the "Before real customers" row (clean DB, Multi-AZ, backup vault, tested restore, D-1 decision, alert routing, credential rotation).
7. **Monitor daily:** alarms, 5xx/latency, RDS storage/CPU credits/connections, last backup, failed jobs, GuardDuty.
8. **Review weekly:** slow queries, growth, unused indexes, snapshots, pending maintenance, cost, IAM/CloudTrail changes.
9. **Avoid:** resetting prod with SQL; restoring prod into staging; running `zt-stop` on prod with live customers; `terraform apply` while stopped; deleting an instance without a final snapshot and `--delete-automated-backups`; deploying DDL without a snapshot; dropping indexes before real traffic; sharing KMS keys across environments; unrotated admin credentials; trusting backups never restored.

### Evidence appendix
Commands: `rds describe-db-instances / describe-db-snapshots / describe-db-instance-automated-backups / describe-db-parameters / describe-pending-maintenance-actions / describe-events`, `cloudwatch get-metric-statistics` (14 d), `ec2 describe-security-groups`, `ecs describe-services/task-definition`, `elasticache describe-replication-groups`, `kms get-key-rotation-status`, `ce get-cost-and-usage`, `backup list-backup-plans/vaults`. SQL: the read-only task `zt-production-psql` (task `33b67176…`, exit 0). Code: `src/config/typeorm.config.ts`, `src/config/database-ssl.ts`, `src/migrate.ts`, `src/seed/index.seed.ts`, `src/migrations/1730000300000-PaymentsPhase3a.ts`, `src/tenant-offboard.ts`, `infra/terraform/modules/rds`, `infra/scripts/zt-power.sh`, `infra/docs/{DISASTER-RECOVERY,POWER-SWITCH,RIGHT-SIZING-2026-10-16}.md`.
Not verified: AWS Budgets, S3 lifecycle rules, exact Oct credit balance, CloudTrail confirmation that `RunTask` was the only mutation, the real behavior of `zt-power.sh`.
