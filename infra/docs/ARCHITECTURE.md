# Infrastructure architecture (AWS)

This document describes the ZiyaraTech backend infrastructure: network, compute, data stores, edge, backup, monitoring, environments and cost. Terraform comments cite its section numbers (§2.2, §3, §4, §5, §7), so keep them stable. The application runtime is described in [../../docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md). AWS security controls are in [SECURITY.md](SECURITY.md), and the delivery pipeline is in [DEPLOYMENT.md](DEPLOYMENT.md).

**How to read the labels.** Every fact carries one of these states:

| Label | Meaning |
|---|---|
| **TF-defined [VERIFIED]** | Read from `infra/terraform` (production root and modules) at `cfaa1ffe` on 2026-12-19. |
| **Deployed [NOT VERIFIED]** | No AWS call was made for this document. The newest recorded apply is [APPLY-LOG.md](APPLY-LOG.md), last row 2026-11-24. Anything changed in Terraform after that date may not be live. |
| **Runtime-verified** | Only where a dated record exists, and that record is cited. |
| **[PLANNED]** | Designed, or written but not applied. |

The archived design and audit history (Phase 1–3 design, right-sizing, scaling, cost, validation reports) is in [archive/](archive/). It is not current fact unless this document repeats it.

## 1. Overview [TF-defined]

```mermaid
flowchart LR
  U[Browser / patients] --> V[Vercel frontend<br/>www · book]
  V -- "/api rewrite + EDGE_PROXY_TOKEN" --> WAF[AWS WAF]
  P[Meta · Tap · Wafeq · partners] --> WAF
  U -. "wss://api (socket.io)" .-> WAF
  WAF --> ALB[ALB<br/>TLS 1.3/1.2, XFF append]
  subgraph VPC["VPC 10.20.0.0/16 · eu-central-1 · 3 AZ ids"]
    subgraph Public
      ALB
      NAT[NAT gateway ×1]
    end
    subgraph App["App subnets"]
      API[ECS Fargate: api<br/>2–6 tasks]
      WRK[ECS Fargate: worker<br/>1–3 tasks]
      MIG[migrate task<br/>one-shot]
    end
    subgraph Data["Data subnets (no internet route)"]
      RDS[(RDS PostgreSQL 17<br/>db.t3.small · Single-AZ)]
      VK[(ElastiCache Valkey 8.0<br/>cache.t4g.micro ×2)]
    end
  end
  ALB --> API
  API --> RDS & VK
  WRK --> RDS & VK
  MIG --> RDS
  API & WRK --> NAT --> EXT[OpenAI · Tap · Meta · Geoapify · Wafeq · NPHIES]
  API & WRK --> S3[(S3 uploads<br/>CMK · versioned · malware scan)]
  API & WRK --> SES[SES + SNS→SQS feedback]
  RDS --> BK[AWS Backup<br/>primary + air-gapped vault]
```

All of it lives in **one AWS account and one region, eu-central-1** (decision D-1; [SECURITY.md §6](SECURITY.md#6-data-privacy-region-and-data-boundary-decision-d-1)). DNS is hosted at Vercel. The API certificate is an ACM certificate (`modules/alb`).

## 2. Network and compute [TF-defined]

### 2.1 Network

| Item | Value | Source |
|---|---|---|
| VPC | `10.20.0.0/16`, AZ ids `euc1-az1/2/3` | production tfvars |
| Subnets | public (ALB, NAT), app (ECS tasks), data (RDS, Valkey; no internet route) | `modules/network/main.tf` |
| NAT | **exactly 1** gateway (owner decisions 2026-10-16 and 2026-12-14). Losing its AZ stops outbound calls: an accepted single point of failure. | tfvars `nat_gateway_count = 1` |
| S3 access | Gateway VPC endpoint | `modules/network/main.tf` |
| Interface endpoints (PrivateLink) | Written, **off** (`enable_interface_endpoints = false`) | `interface_endpoints.tf` |
| Defence in depth | Data-subnet network ACL, flow logs (REJECT, plus ACCEPT on data subnets), Route 53 DNS Firewall in `ALERT` mode | `defense_in_depth.tf`, tfvars |
| Security groups | Chained by reference. Only the ALB accepts 0.0.0.0/0, on 80/443. | module tests |

### 2.2 Compute (ECS Fargate): one image, three roots

One container image runs three process roots: `api`, `worker` and `migrate` (plus a break-glass `ops` task). They differ only in command and task definition ([../../docs/ARCHITECTURE.md §2](../../docs/ARCHITECTURE.md#2-process-roots-verified)).

| Service | CPU / memory | Desired / min / max | Scaling | Stop timeout |
|---|---|---|---|---|
| api | 512 / 1024 | 2 / 2 / 6 | CPU target 60 %; request-count scaling is optional and off (`api_requests_per_target_per_min = null`) | 60 s |
| worker | 512 / 1024 | 1 / 1 / 3 | CPU target 70 % | 90 s (BullMQ drain) |
| migrate | — | one-shot per deploy | — | — |
| ops | — | break-glass `psql` task, with its own execution role | — | — |

Common to all services:
- Capacity provider `FARGATE` only (no Spot).
- x86_64.
- Read-only root filesystem.
- ECS Exec off in production.
- Container Insights on.
- Images are pulled by immutable SHA tag from ECR. ECR is `IMMUTABLE`, with scan on push and Inspector enhanced scanning.

**Environment.** The platform module injects the platform variables. These include `TRUST_PROXY_HOPS=1`, `WORKER_ROLE=all`, `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC=true`, `DB_MAX_CONNECTIONS`, the pool sizes and `DB_SSL_CA`. It adds `app_environment` from tfvars and the secrets listed in `app_secret_keys` ([SECURITY.md §3](SECURITY.md#3-secrets-tf-defined)).

### 2.3 Sizing rationale

- **API: 2 tasks minimum.** One task per AZ, so one task can fail or drain during a rollout without an outage. 0.5 vCPU / 1 GB matched the measured load with headroom. Request-count scaling around ~1200 requests per task per minute is available if CPU stops tracking load.
- **Worker: 1 task minimum** (owner decision, 2026-12-14, specs/023). Two was verified safe but not adopted, for cost. Jobs are at-least-once and idempotent ([../../docs/ARCHITECTURE.md §7](../../docs/ARCHITECTURE.md#7-durability-and-idempotency-contract-verified)), so a worker restart delays work but does not lose it. `warning-worker-memory` mails at 85 %.
- **Database: `db.t3.small`** (§3). This was a trial-phase cost cut on 2026-10-16, from `db.t3.medium`. It is burstable, so `warning-rds-cpu-credits` is on the mailing list. Storage is gp3, 50 GB, autoscaling to 200 GB.
- **Valkey: `cache.t4g.micro`, primary plus replica** (§5). Memory peaked at 2.7 % and engine CPU at 1.4 % before the downsize. `noeviction` means a full Valkey fails every enqueue, so `warning-redis-memory-*` mails at 60 %.

## 3. Database: RDS PostgreSQL [TF-defined]

Module `modules/rds`.

| Setting | Value |
|---|---|
| Engine | 17 (auto minor upgrades) |
| Instance | `db.t3.small` |
| Multi-AZ | `multi_az = false` (owner decision V-1, 2026-11-16, accepted risk) |
| Storage | gp3, encrypted with the environment CMK, not public |
| Parameter group | `rds.force_ssl`, `max_connections = 300`, `log_parameter_max_length = 0`, `log_lock_waits`, `pg_stat_statements` |
| Monitoring | Performance Insights, Enhanced Monitoring |
| Protection | Deletion protection, `copy_tags_to_snapshot` |
| Backups | Automated backups and point-in-time recovery for 35 days |
| Master password | RDS-managed |

The least-privilege runtime role exists in code but is **off** (`db_runtime_role_enabled = false`); see [../../docs/DATABASE.md §1](../../docs/DATABASE.md#1-engine-and-access-verified). A bastion with SSM access (`modules/db-access`, `enable_db_access = true`) gives operators a database path without a public endpoint.

## 4. PostgreSQL connection budget [TF-defined, enforced at plan time]

`modules/platform/main.tf:70-95` fails `terraform plan` when the worst case is above 80 % of `max_connections`. ECS may run twice the desired count during a rolling deploy. Per task, the API holds its pool plus a readiness client and a migration-lock client; the worker holds its pool plus a migration-lock client.

```
budget = api_max × 2 × (API_DB_POOL_MAX + 2) + worker_max × 2 × (WORKER_DB_POOL_MAX + 1) + 10
```

**Production:** `6×2×(10+2) + 3×2×(10+1) + 10 = 144 + 66 + 10 = 220`, against a ceiling of `floor(300 × 0.8) = 240`. The margin is 20 connections. Raising `api.max_count` to 7, or either pool by a few connections, fails the plan. To grow, raise `max_connections` (which needs a larger instance class) or lower the pool sizes. The plan error message names the numbers.

## 5. Valkey (queues, cache, locks) [TF-defined]

Module `modules/elasticache`, cluster mode disabled. BullMQ needs a single keyspace.
- Engine `valkey` 8.0, `cache.t4g.micro` × 2 (primary and replica) with automatic failover and Multi-AZ.
- At-rest and in-transit encryption (`transit_encryption_mode = "required"`) and an AUTH token.
- `maxmemory-policy noeviction`.
- Snapshots kept 7 days.

## 6. Object storage (S3) [TF-defined]

Module `modules/s3-uploads`.
- Private: public access blocked, `BucketOwnerEnforced`, TLS-only, CMK-encrypted.
- Versioned; non-current versions expire. Current objects have no expiry until clinical retention is decided.
- GuardDuty Malware Protection for S3 (`malware-scan.tf`).
- Backed up by AWS Backup (`enable_uploads_backup = true`).

## 7. Email (SES) [TF-defined]

Module `modules/ses`. Bounces and complaints arrive through SNS and SQS, so there is no public webhook to forge.
- Domain identity with a custom MAIL FROM, and a configuration set.
- Feedback flows SES → SNS → SQS, with a dead-letter queue. The worker consumes it with `SES_FEEDBACK_QUEUE_URL`.

## 8. Edge, DNS and TLS [TF-defined]

- **ALB:**
  - TLS policy `ELBSecurityPolicy-TLS13-1-2-2021-06`; HTTP redirects to HTTPS.
  - `drop_invalid_header_fields`, `desync_mitigation_mode = defensive`, `xff_header_processing_mode = append`.
  - Deletion protection and access logs.
- **WAF** rules and modes: [SECURITY.md §4](SECURITY.md#4-waf-tf-defined-block-applied-2026-11-24-per-apply-log).
- **Origins.** REST traffic arrives through the Vercel rewrite, carrying `EDGE_PROXY_TOKEN`. The marketplace (`book.`) and the dashboard open Socket.IO directly to `api.`. The allowed origins come from `frontend_origins` in tfvars.

## 9. Backup and recovery [TF-defined; restore results NOT VERIFIED]

| Item | Value |
|---|---|
| RDS automated backups and PITR | 35 days |
| AWS Backup plan (RDS) | Daily at 03:30 UTC (moved out of the Friday 00:00–01:00 maintenance window on 2026-12-14). Retention 35 days. Copied to a **logically air-gapped vault** (`enable_air_gapped_backup = true`). |
| AWS Backup plan (S3 uploads) | Daily at 01:30 UTC, 35 days |
| Vault lock | Governance mode, minimum 7 days. Compliance mode is deliberately not used until counsel answers the backup-versus-erasure question. |
| Restore testing | Monthly RDS restore test (`cron(0 5 1 * ? *)`) plus the `critical-restore-validation-failed` alarm |
| Freshness | `backup-no-completed-job-26h` alarm (critical) |
| Pre-deploy recovery point | `enable_predeploy_recovery_point = true`: the deploy takes a recovery point before migrating |
| Cross-region copy | **Off** (`dr_backup_region = ""`). One DR region is [PLANNED]; see [DR-REGION-DESIGN.md](DR-REGION-DESIGN.md). |

Procedures and recovery objectives are in [DISASTER-RECOVERY.md](DISASTER-RECOVERY.md). The last dated drill record is `infra/runbooks/dr-drill-2026-11-24.md`.

## 10. Monitoring and alerting

### 10.1 What exists [TF-defined]

- **CloudWatch alarms:**
  - `modules/monitoring`: the catalogue in `main.tf`, log metric filters in `logs.tf`, `p1-alarms.tf`, `rate-limit-alarms.tf`, and the queue EMF alarms (`enable_queue_emf_alarms`).
  - `account-baseline`: the `sec-*` CloudTrail alarms.
  - `waf`: `waf-webhook-flood`.
  - `backup`: restore validation.
- **Synthetics canary** on the API (`enable_synthetics_canary`). Route 53 health checks from `eu-west-1`, `us-east-1` and `ap-southeast-1` feed `critical-external-availability`.
- **Dashboard** `zt-production`.
- **EventBridge rules:**
  - infrastructure: RDS instance, ECS deployment failure, backup job/copy/restore failure;
  - security: KMS, trail, vault, RDS deletion, deletion protection, S3 policy, secret deletion, security-group ingress.
- **Paging.** A separate SNS topic receives every `critical-*` and `sec-*` alarm state change and GuardDuty findings of severity 7 or more (`enable_paging = true`, `paging.tf`). Phone endpoints come from `TF_VAR_paging_endpoints` and are never committed.
- **Cost.** An AWS Budget of **$450 a month gross**, mailing at 50/80/100 % actual and 100 % forecast, plus cost-allocation tags.
- **Drift.** Nightly `terraform plan` drift job (`terraform.yml`).

### 10.2 Email policy [TF-defined 2026-12-14; deployed NOT VERIFIED]

`modules/monitoring/notification-policy.tf` implements one rule: **email only when a person must act**. That means an outage, a data-loss risk, a failed or missing backup, or a resource about to run out. Every alarm stays visible in CloudWatch and on the dashboard; only email routing changes. The rollback is `email_all_alarm_states = true`. APPLY-LOG has no apply after 2026-11-24, so production may still mail under the earlier rules.

| Severity | Alarms | Email | Recovery mail |
|---|---|---|---|
| Critical | every `critical-*`; `sec-*`; backup freshness; restore validation; security EventBridge rules | Immediately | Yes |
| High | the `warning-*` alarms listed below | Yes, after the evaluation window | No |
| Warning | every other `warning-*` | No (dashboard only) | No |
| Informational | RDS start/stop/reboot, single task stops, repeated drift | No | — |

**High list:**
- RDS free storage, connections (60 % of 300), CPU credits, read/write latency;
- Valkey memory and replication lag;
- `outbox-paused-redis-memory`, `queue-backlog`, `worker-memory`, `db-connection-timeouts`;
- SES bounce and complaint rates, SES feedback DLQ and queue age;
- Tap webhooks rejected, and Tap refetch failures;
- OTP send failures and spikes, the OTP and AI guest budgets at 80 %;
- refresh-token reuse, MFA factor removed, recovery code used, MFA failure burst, failed-login burst.

**API outage deduplication.** One composite alarm, `critical-api-availability`, mails once per outage. Its members are `critical-alb-no-healthy-targets`, `critical-api-tasks-below-min`, `critical-api-5xx-rate`, `critical-app-5xx-count`, `critical-alb-target-5xx-count` and `critical-external-availability`. The members stay, because the paging rule and the ECS deployment rollback use them. Paging still fires once per member state change, so do not subscribe the alert mailbox to paging.

**Other routing:**
- The `ecs-task-failed` events no longer mail; turn them back on with `email_ecs_task_failure_events = true`.
- The drift job comments only when the drift list changes.
- Staging runs `minimal_alarms = true` and sends no mail today.

**After the next apply, verify:**
- the composite alarm exists;
- a warning alarm has no actions, a high alarm has only an alarm action, and a critical alarm has both;
- forcing one high alarm and one composite member into ALARM produces one mail each (`aws cloudwatch set-alarm-state`).

The alert mailboxes are set in tfvars and are not repeated here.

## 11. Environments

| Root | Purpose | State |
|---|---|---|
| `environments/production` | The live stack | TF-defined; last apply 2026-11-24 (APPLY-LOG) |
| `environments/staging` (+ `staging-state`) | Same architecture, smaller, in the **same account**. VPC `10.30.0.0/16`, 2 AZs, API 1 task. Domain `ziyaratech-staging.ziyaratech.com`. Synthetic data only. | On demand: `staging-power.yml` / `infra/scripts/staging-power.sh` with an 8-hour auto-stop. Whether it is running now is answered only by `staging-power.sh status`. See [STAGING-ON-DEMAND.md](STAGING-ON-DEMAND.md) and [POWER-SWITCH.md](POWER-SWITCH.md). |
| `environments/org-guardrails` | SCPs from the management account | [PLANNED]: written and tested, not applied |
| `bootstrap` | State bucket, CI roles (plan/apply), operator role | Applied (APPLY-LOG 2026-11-24) |
| `testing` | Terraform test harness | — |

How to work with the roots: [TERRAFORM.md](TERRAFORM.md).

## 12. Cost [NOT VERIFIED: dated figures]

- **Budget:** $450 a month gross, TF-defined (credits excluded since 2026-10).
- **Last measured run rate in the repository:** about $13.9 a day, or about $423 a month (2026-10-09 to 10-13, `archive/COST.md`). Several changes came after it: the RDS downsize, the Valkey downsize, one NAT gateway, backups re-enabled, WAF extended groups and detection services. Read the current figure from Cost Explorer; this document does not record it.
- **Largest levers:**
  - RDS Multi-AZ, off (V-1);
  - the NAT gateway count;
  - interface endpoints, off (about $131 a month for the trimmed set, per the archived cost model);
  - WAF Bot Control, off;
  - worker minimum 1.

## 13. Planned and open

| Item | State |
|---|---|
| RDS Multi-AZ | Postponed (V-1). An in-place change needs its own reviewed apply (specs/023). |
| One DR region | Design only ([DR-REGION-DESIGN.md](DR-REGION-DESIGN.md)) |
| Runtime database role without DDL | Built, off |
| Worker `critical`/`dispatch` split | Supported in code, not deployed |
| Interface endpoints | Written, off |
| Organisation SCPs | Written, not applied |
| NPHIES KSA egress | Design only ([../../docs/TECHNICAL_DECISIONS.md](../../docs/TECHNICAL_DECISIONS.md#td-01-nphies-egress-from-a-ksa-host)) |
| PostgreSQL 18 | Not now ([TD-14](../../docs/TECHNICAL_DECISIONS.md#td-14-stay-on-postgresql-17)) |
