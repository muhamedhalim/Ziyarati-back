# Disaster recovery (K, §19)

> **Corrected 2026-11-14 (infra audit BDR-03).** This runbook now uses the names that exist in AWS today: region `eu-central-1`, DB instance `zt-production-pg`, subnet group `zt-production-data`, secrets under `zt/production/`, vault `zt-production-primary` and, once the P0-3 apply has run, the air-gapped vault `zt-production-isolated`. The earlier text assumed `me-central-1` and Multi-AZ failover as the baseline.

> **Corrected 2026-12-14 (infrastructure readiness review, [specs/023 REPORT](../../../specs/023-infrastructure-readiness-dr/REPORT.md)).** Production RDS is **Single-AZ** in code and in AWS: `multi_az = false` since owner decision V-1 (2026-11-16). There is **no automatic database failover** today; every "Multi-AZ" cell below is the target after the in-place conversion (report §6, roadmap P0-5). Check `aws rds describe-db-instances --db-instance-identifier zt-production-pg --query 'DBInstances[0].MultiAZ'` before relying on any failover row. Even with Multi-AZ: a failover takes 60–120 s, a minor engine upgrade is still several minutes of downtime (both nodes upgrade together), and bad data replicates to the standby instantly. The report holds the full runbook (scenarios A–J), RPO/RTO targets (§9) and the database-recovery decision tree (§12); this file stays the short operational reference.

> **Status of the numbers below (`archive/INFRASTRUCTURE-AUDITS.md` Part C, REL-03/REL-04; later drill: [dr-drill-2026-11-24.md](../runbooks/dr-drill-2026-11-24.md)):** the **in-region database restore** has now been measured (2026-11-02, see "Measured restore drill" in §2). Every other RTO/RPO in §1 (Multi-AZ failover, region loss, DR copy) is still a DESIGN TARGET. Do not quote those externally until their own drill records a number.

> **Data-boundary constraint (residency plan section 17).** Backups and any DR copy are patient data: their location follows the same boundary and the same unanswered legal question (L1/L2/L13). A cross-Region copy is blocked by default (`approved_dr_destinations` is empty; the SCP data-copy guard denies backup copy outside approved vault ARNs). DR-5 below and the Phase 2 / Phase 3 columns describe **options that are not approved**; do not enable ECR or S3 replication, cross-Region snapshot copy or a DR environment without the written decision in section 5.

**Background (historic).** The platform first targeted `me-central-1`. On 1 March 2026, strikes on facilities in `me-central-1` impaired **two of three AZs** (`mec1-az2`, `mec1-az3`) for ~17 h, and Bahrain (`me-south-1`) was also affected. A design that only survives one AZ would have been down.

## 1. Targets — only what the architecture supports

| Scenario | Phase 1 RPO | Phase 1 RTO | Phase 2 | Phase 3 (warm standby) |
|---|---|---|---|---|
| Single task/container failure | 0 | < 2 min (automatic) | same | same |
| Bad deployment | 0 | 5–10 min (circuit-breaker rollback) | same | same |
| One AZ lost | **0** with Multi-AZ (NOT live: V-1 Single-AZ; target after report P0-5); **Single-AZ: ≤ 5 min (PITR), manual** · Redis: seconds, DB-re-driven | **Multi-AZ: 1–2 min (automatic, not yet measured). Single-AZ: ≥ 13.5 min measured restore + repoint (≈ 5 min)** | same | same |
| Two AZs lost (March 2026 case) | 0 if the RDS standby is in the survivor, otherwise ≤ 5 min (PITR) | 15 min (automatic failover) to **1–3 h** (PITR restore into the surviving AZ) | same | same |
| Accidental data deletion / bad migration | ≤ **5 min** (PITR log shipping) | **1–3 h** (restore to new instance + repoint secret) | same | same |
| S3 object deleted/overwritten | 0 (versioning, 30 days; AWS Backup copy once the P2-4 apply has run) | minutes per object | same | same |
| **Region lost** — DR copy **disabled** (default until D-1) | **unbounded** (data waits for the region) | = region recovery time | — | — |
| **Region lost** — DR copy **enabled** | ≤ **24 h** (daily AWS Backup copy) | **8–24 h** (Terraform the env in the DR region + restore) | ≤ 24 h, with S3 CRR for uploads | **minutes** (cross-region read replica), RTO **~1 h** |
| Compromised credentials | depends on actions taken; backups protected by separate KMS/vault permissions | hours (rotate + audit) | Vault Lock | same |

**Decision D-1 — STATUS: OPEN (nobody has decided; `dr_backup_region = ""` in both roots, so no cross-region copy exists).** Before go-live the business must either (a) name a DR region, or (b) record in writing that "region loss = unbounded RPO" is accepted. Terraform supports both; it does not choose.

Why this is not resolved in code: no region is predefined anywhere in the architecture or configuration. `eu-central-1` appears in these docs only as an *example/recommendation* (outside the Gulf risk area), and the choice moves encrypted patient data out of `me-central-1`, which [SECURITY.md §6](SECURITY.md) defines as a legal/residency question (PDPL, sector rules) that counsel must answer. This is not legal advice.

| Option | What it means | Decision needed from |
|---|---|---|
| A. Name a DR region (e.g. one outside the Gulf) | enables `module.backup`: daily AWS Backup copy, 14 d, separate DR KMS key + vault; ≈ $5–15/mo; RPO ≤ 24 h for region loss; RTO unmeasured (target 8–24 h) | counsel (residency) + you (region) |
| B. Name a DR region that keeps data in the Gulf/KSA | only if one is enabled for the account and permitted; me-south-1 (Bahrain) was also affected in March 2026, and the KSA region was not GA when this was written — check availability at decision time | counsel + AWS account team |
| C. Accept "region loss = wait" | no copy; RPO is unbounded for a region-scale event; recorded as an accepted risk with an upgrade trigger (paid SLA, or counsel clears A) | you (signed acceptance) |

How to apply the decision (no other change is needed): set `dr_backup_region` in `environments/production/terraform.tfvars`. Terraform now rejects a DR region equal to the primary region (a same-region "copy" protects nothing).

**Verification status:** the in-region restore path was drilled on 2026-11-02 (two independent restores, both verified against the source; §2). Forced Multi-AZ failover is **not** measured because Multi-AZ is deferred to the clean instance / go-live; region-loss figures stay design targets (REL-03, REL-04).

## 2. Backup configuration

| Asset | Mechanism | Retention |
|---|---|---|
| RDS | automated backups + PITR (5-min log shipping), encrypted | **35 days** prod (raised from 14 on 2026-11-02) / 7 staging |
| RDS | AWS Backup **isolated copy** (P0-3): logically air-gapped vault `zt-production-isolated`, same region and account, copy rule on the daily plan, 35 days. A credential that can delete from the primary vault cannot touch this one. **Protects against a compromised account or deleted backups, NOT against losing the region:** AWS does not support cross-Region copy to/from a LAG vault for RDS, and PITR logs are never copied. RDS support for LAG vaults arrived 2026-11-16; **no restore from this vault has been drilled yet** (report P0-7). | 35 days |
| RDS | AWS Backup, **in-region** vault `zt-production-primary`, daily **03:30 UTC** (06:30 KSA; was 00:30 UTC, inside the Friday 00:00–01:00 UTC RDS maintenance window, where AWS Backup RDS jobs are skipped or delayed — moved by report P0-6, live after its apply), vault lock in **governance** mode (min retention 7 d; reversible by an admin, compliance mode deferred until counsel decides on backups vs patient erasure) | 35 days |
| RDS | final snapshot on delete; deletion protection on | until deleted by hand |
| RDS (DR) | AWS Backup daily → copy to a normal vault in the DR region (when D-1 = yes; needs a DR-region KMS key AND a way to unwrap the field-encryption data keys there, report §8) | 14 days |
| S3 uploads | versioning; noncurrent versions 30 days; **AWS Backup DAILY backup of the uploads bucket** (`cron(30 1 * * ? *)`, P2-4) — not continuous/PITR; continuous S3 backup is an option (report P2-5). No S3 restore has been drilled yet. | 30 days versions / 35 days backups |
| S3 (DR) | Cross-Region Replication (Phase 2) | — |
| ElastiCache | daily snapshot | 7 days — **convenience only; Postgres is authoritative** |
| Terraform state | S3 versioning | 90 days noncurrent |
| Secrets | Secrets Manager versions; **keep an offline sealed copy of `CREDENTIALS_ENCRYPTION_KEY`** — losing it makes stored tenant credentials unrecoverable even with a perfect DB restore | — |
| Images | ECR, last 30 images | — |

**Restore tests:** an AWS Backup restore-testing plan (P2-4) restores the latest RDS recovery point monthly into a throwaway instance and deletes it. **It does not check the data:** AWS only records a validation result when something calls `PutRestoreValidationResult` (nothing does until `enable_restore_validation = true` is applied: report P1-4, built 2026-12-14, off), so until then a "successful" restore test proves only that an instance started. With it on, the `zt-<env>-restore-validator` Lambda runs read-only data checks on the restored copy and pages on failure (`critical-restore-validation-failed`); the result shows as `ValidationStatus` in `aws backup list-restore-jobs`. Freshness: nothing alarms today when no backup job completes; the 26 h freshness alarm (report P0-6) goes live with its apply; in addition, quarterly, restore the latest snapshot into the **production account** (never staging — patient data), run `P0.3_PRODUCTION_VERIFICATION.sql`, record duration = measured RTO, delete. An untested backup isn't a backup.

**Measured restore drill — 2026-11-02** (production account, db.t3.small single-AZ, 21 MB database, instances tagged/named `zt-production-pg-drill-20261102-{a,b}`, deleted afterwards):

| Path | Requested | Connectable (status `backing-up`) | `available` | Notes |
|---|---|---|---|---|
| A. PITR (`restore-db-instance-to-point-in-time --use-latest-restorable-time`) | 07:18:03 UTC | **≈ 9–10 min** | **≈ 13.5 min** | restored to 07:12:07, i.e. RPO ≈ 6 min at the moment of request |
| B. AWS Backup recovery point (`start-restore-job`, vault `zt-production-primary`) | 07:18:06 UTC | **≈ 5 min** | **≈ 13.5 min** | restore creates the instance on the default parameter group; applying `zt-production-pg17` costs a reboot (≈ 8 extra min) — pass the parameter group at restore time and expect it to apply after the first boot |

Verification (read-only ops task against each restored endpoint and the source): PostgreSQL 17.9, 174 tables, 176 migrations (last id 176), ledger trigger `transactions_no_mutate` present, same six extensions, identical row counts for tenants (8), users (14), roles (11), permissions (160), payments (1), audit_logs (94, latest 2026-10-31); `refresh_tokens` 300 vs 302 in the source (token churn after the recovery point). The existing master credential worked on both restores.

What the numbers do and do not say: the database is tiny, so these times are dominated by instance provisioning, not data volume; expect them to grow with size. They exclude repointing the application secret and rolling the services (≈ 5 min per the cutover procedure). Traps found: (1) the AWS Backup restore job still showed `RUNNING 0%` more than 10 minutes after the instance was `available`, so do not gate on the Backup job status; (2) AWS Backup does not copy tags, so tag the restored instance yourself before relying on tag-based guards.

## 3. Recovery procedures

### DR-1 Database failure (instance or AZ)
1. With Multi-AZ, RDS fails over automatically (1–2 min, not yet measured here). The pg pool reconnects; readiness shows `ok` again. With a Single-AZ instance there is no automatic failover: go straight to step 2.
2. If both instances are impaired: `aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier zt-production-pg --target-db-instance-identifier zt-production-pg-r1 --use-latest-restorable-time --db-subnet-group-name zt-production-data --db-parameter-group-name zt-production-pg17 --vpc-security-group-ids <rds-sg> --multi-az` (the subnet group spans all 3 AZs; take `<rds-sg>` from `aws rds describe-db-instances`; pass the parameter group now, it costs a reboot later). Measured 2026-11-02: connectable in 9–10 min, `available` in about 13.5 min.
3. Update the `zt/production/database-url` secret host → force a new deployment of API + worker (tasks re-read secrets at start).
4. Run a smoke read through the readiness endpoint, then import the restored instance into Terraform state (`terraform import`) or swap the identifier in tfvars. Delete the old instance only after verification.

### DR-2 ECS failure / bad deployment
- The circuit breaker rolls back automatically for tasks that never become healthy. Since P1-8, `ecs-deploy.sh` also rolls both services back by itself when the image check or smoke test fails after the rollout.
- Manual: run the `deploy` workflow with input `image_tag=<previous sha>`.
- Migrations are forward-only and must stay backward-compatible for one release (expand → migrate → contract). `migrate.js revert` exists for a single-step emergency revert.

### DR-3 Redis failure
- Automatic failover to the replica (`zt-production-valkey`; failover events reach the infra-events topic since P1-6).
- Total loss: a gated `terraform apply` recreates it; the `redis-url` secret is rewritten by TF; redeploy.
- Queue state comes back from Postgres: the reaper re-queues due reminders within 1 min, the outbox relay re-publishes, the worker re-registers repeatables, and `email_logs FAILED` rows are re-drivable. **Expect:** duplicate-safe re-sends and ≤1-min reminder lateness.

### DR-4 S3
- Deleted object (bucket `zt-production-uploads-*`; list it with `aws s3api list-buckets`): `aws s3api list-object-versions --prefix <key>` → copy the previous version back.
- Bucket-level regional outage: uploads/downloads fail with errors; the app otherwise runs.

### DR-5 Region lost
1. Declare the incident; freeze deploys.
2. In the DR account/region: `terraform apply` with `environments/production-dr` (same composition, `aws_region=<dr>`, `restore_from_snapshot_arn=<latest copy>`).
3. Populate secrets (same values, **same `CREDENTIALS_ENCRYPTION_KEY`**), push the image (or ECR replication), deploy.
4. Point the `api.ziyaratech.com` CNAME at the DR ALB; update the SES identity (verify the domain in the DR region beforehand, Phase 2).
5. Uploads are unavailable until the region returns, unless CRR (Phase 2).

### DR-6 Accidental deletion (DB rows)
PITR to a **new** instance at T-1 min → `pg_dump` the affected tenant/table → import into production → record in the incident log. Never restore over production.

### DR-7 Compromised credentials
0. Humans reach AWS through the MFA-required role `zt-production-operator` (P0-1); a leaked long-lived key must not be trusted. Check `aws iam list-access-keys --user-name ziyarati-terraform` first.
1. GuardDuty finding → alarm.
2. Identify the principal in CloudTrail; disable it (Identity Center / delete the role session via `aws iam put-role-policy` deny-all with `aws:TokenIssueTime` condition).
3. Rotate the affected secrets: DB app password (`ALTER ROLE` + secret), Redis AUTH (`auth_token_update_strategy=ROTATE`), JWT secrets (forces re-login), and Meta/Tap/OpenAI keys at the provider.
4. Redeploy.

## 4. DR flow

```mermaid
flowchart TD
  A[Alarm / GuardDuty / external health check] --> B{Scope?}
  B -->|task| C[ECS auto-replace]
  B -->|deploy| D[circuit breaker rollback / redeploy previous sha]
  B -->|AZ| E[RDS + ElastiCache auto failover, ECS reschedules]
  B -->|data error| F[PITR to new instance → extract → repair]
  B -->|region| G{DR copy enabled?}
  G -->|yes| H[TF apply DR env + restore copy + repoint CNAME]
  G -->|no| I[wait for region; communicate]
  B -->|credentials| J[disable principal → rotate → redeploy → audit CloudTrail]
```

## 5. Region-loss scenarios and the data boundary

None is selected. Until one is chosen, **Region loss means waiting for AWS**, and RTO/RPO for that case are unbounded and untested. That is stated plainly so it is not mistaken for a plan.

| Scenario | What it needs | Boundary effect | State |
|---|---|---|---|
| 1. Primary in the Kingdom + a second in-Kingdom AWS location | AWS offering one (a second Region or an in-country service suitable for backups) | none | not available (`OV`) |
| 2. Primary in the Kingdom + a second in-Kingdom provider | encrypted logical backups and object copies to that provider; adds a processor and a runbook | no cross-border transfer | not designed |
| 3. Primary + a foreign DR Region | written legal approval; destination-side CMK (consider client-side encryption with a key that stays in the Kingdom); documented residual-risk assessment; destination added to `approved_dr_destinations` and to the SCP vault list | cross-border transfer of backups | not approved |

Decision owner: the business owner, informed by counsel (L13). Record the decision, its date and the residual risk accepted, and reference it from `compliance/production-gate.yaml`.

**End-to-end drill (open):** the 2026-11-02 drill proved the database restore only. The end-to-end path (restore, repoint `zt/production/database-url`, roll both services, readiness green, measured RTO and RPO) has never been timed. Record it in `infra/runbooks/dr-drill-record.md` (template there).

**Restore drill:** required in staging before production (gate item `restore-drill-record`). None has been run. The record must state the scenario drilled, the snapshot used, the measured RTO and RPO, and any step that needed manual intervention.
