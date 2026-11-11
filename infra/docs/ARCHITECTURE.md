# ZiyaraTech on AWS — architecture and service decisions

| | |
|---|---|
| **Last revised** | 2026-10-15 (consolidation); sources dated 2026-09-24 … 2026-10-10 |
| **Documentation status** | Consolidated. Part A is current-state and verification; later parts are preserved dated documents. |
| **Scope** | Target and deployed AWS architecture of the backend: decisions, networking, compute, data tier, connection budget, reliability matrix, and the per-service decision matrix. |
| **Code references** | `infra/terraform/modules/{platform,network,ecs,rds,elasticache,alb,waf}`, `environments/production` |

## Contents

- [Part A: Current state and verification](#part-a-current-state-and-verification)
  - [A.1 Design versus what is deployed](#a1-design-versus-what-is-deployed)
  - [A.2 Open items](#a2-open-items)
  - [A.3 Source documents merged into this file](#a3-source-documents-merged-into-this-file)
- [Part B: Architecture design](#part-b-architecture-design)
  - [1. Decisions at a glance](#1-decisions-at-a-glance)
  - [2. Phase 1 architecture (months 0–3)](#2-phase-1-architecture-months-03)
  - [3. Database decision (G): RDS for PostgreSQL](#3-database-decision-g-rds-for-postgresql)
  - [4. PostgreSQL connection budget (enforced in Terraform)](#4-postgresql-connection-budget-enforced-in-terraform)
  - [5. Redis / queue decision (H)](#5-redis--queue-decision-h)
  - [6. Object storage (S3)](#6-object-storage-s3)
  - [7. Email (SES)](#7-email-ses)
  - [8. Reliability matrix](#8-reliability-matrix)
  - [9. Phase 2 (months 4–6, only when triggered) — what changes](#9-phase-2-months-46-only-when-triggered--what-changes)
  - [10. Target architecture (Phase 3, only if the business requires it)](#10-target-architecture-phase-3-only-if-the-business-requires-it)
  - [11. Other flows](#11-other-flows)
- [Part C: AWS service decision matrix and inventory](#part-c-aws-service-decision-matrix-and-inventory)
  - [1. Inventory](#1-inventory)
  - [2. Rejected or deferred (§40)](#2-rejected-or-deferred-40)
  - [3. The 12 questions, per Phase 1 service](#3-the-12-questions-per-phase-1-service)

---


## Part A: Current state and verification

> Authored in the 2026-10-15 consolidation. Part B is the design document (written 2026-09-24 … 2026-10-10,
> before go-live); Part C is the service decision matrix. Where Part A and a later part disagree, **Part A wins**.

### A.1 Design versus what is deployed

Status of the stack at the time of the 2026-10-15 AWS audit ([INFRASTRUCTURE-AUDITS.md](./INFRASTRUCTURE-AUDITS.md), Part D).
"Live" values are as read from the AWS API by that audit; this pass did not query AWS.

| Area | Part B says | Live (2026-10-15) | Status |
|---|---|---|---|
| Region | `me-central-1` (UAE), region is a variable | **`eu-central-1`** — owner decision D-1, 2026-10-08 ([DATA-RESIDENCY.md](./DATA-RESIDENCY.md)) | **Outdated** in Part B; Part C/COST-MODEL prices assumed `me-central-1` |
| Accounts | Separate staging + production under AWS Organizations | One account (`270370109141`), **not in an Organization**, **no staging stack** | **Differs** |
| Compute | ECS Fargate: API + worker + migrate task, one image | API 2 tasks (min 2, max 6), worker 1 (min 1, max 3); live API task def `:15` **1 vCPU / 2 GB**, worker `:13` **0.5 vCPU / 1 GB** | Matches; sizes in Terraform (0.5/1 and 0.25/1) are **committed but not applied** ([COST.md](./COST.md)) |
| Database | RDS PostgreSQL 17, `db.t4g.medium`, Multi-AZ | RDS PostgreSQL 17.9 **`db.t3.medium`**, Multi-AZ, gp3 50→200 GB; `t4g.medium` change is committed, not applied | **Differs** (pending) |
| Redis | ElastiCache Valkey 8, cluster mode off, primary + replica | Valkey 8.0.1, 2 × `cache.t4g.small`; `micro` committed, not applied | Matches design; size pending |
| Storage | S3, one private bucket per env | S3 (uploads + alb-logs, cloudtrail, flowlogs, tfstate) | Matches |
| Email | SES v2 + SNS → SQS feedback | SES configured; **sandbox / domain verification pending** at last check (DNS cutover runbook gate #4) | Partially verified |
| Edge | ALB + ACM + WAF; DNS stays on Vercel DNS | ALB + WAFv2 in **count mode**; hosted zone not in this account | Matches |
| Secrets | Secrets Manager, 3 secrets/env | **5 secrets** | Differs (minor) |
| CI/CD | GitHub Actions + OIDC → ECR → migrate task → ECS rolling deploy | As designed (`deploy-aws.yml`, `terraform.yml`) | Matches |
| API clustering | In-task Node cluster considered | `API_CLUSTER_WORKERS = "1"` — "scale with tasks, not in-task cluster" | Deliberately off |

### A.2 Open items

| Item | Status |
|---|---|
| Apply the committed cost/observability Terraform (task sizes, Valkey node type, RDS class, 50 additions in the 2026-10-15 plan) | **Pending** — approval + manual `workflow_dispatch` apply |
| Staging environment | **Pending** — not built; pipeline deploys production only |
| Region-loss RPO (REL-03 / D-1 acceptance) | **Pending** — see [DISASTER-RECOVERY.md](./DISASTER-RECOVERY.md) |
| Re-validate every figure in Part B §4 (connection budget) against the sizes actually applied | **Not Verified** |

### A.3 Source documents merged into this file


| Former file (`infra/docs/`) | Now |
|---|---|
| `ARCHITECTURE.md` (this path is kept) | [Part B](#part-b-architecture-design) |
| `AWS-SERVICES.md` | [Part C](#part-c-aws-service-decision-matrix-and-inventory) |


---

## Part B: Architecture design

Former top-level content of `ARCHITECTURE.md` (path unchanged). Section numbers are its own; other documents cite "ARCHITECTURE §2.2 / §4" etc.

Companion documents:
- [CURRENT-STATE-AUDIT](./INFRASTRUCTURE-AUDITS.md): evidence
- [AWS-SERVICES](#contents): why each service exists
- [SCALING-ROADMAP](./SCALING.md)
- [SECURITY](SECURITY.md)
- [DISASTER-RECOVERY](DISASTER-RECOVERY.md)
- [COST-MODEL](./COST.md)
- [DEPLOYMENT](DEPLOYMENT.md)
- [MIGRATION](../runbooks/railway-to-aws-migration.md)
- [TERRAFORM](TERRAFORM.md)

**Principle:** keep the NestJS modular monolith. The codebase already scales horizontally (see audit §1.1). The job is to give the existing two process roots managed, private, observable homes, not to re-architect.

---

### 1. Decisions at a glance

| Area | Decision | One-line reason |
|---|---|---|
| Region | **`me-central-1` (UAE)**, region is a variable | Nearest GA region to KSA with 3 AZs and every required service (SES only via HTTPS API, which is all we use). The KSA region is not GA yet (target Dec 2026). |
| Accounts | **Separate staging and production accounts** under AWS Organizations | Patient data in production, and a staging mistake must not be able to touch it. Extra accounts cost nothing. |
| Compute | **ECS on Fargate**: API service + worker service + one-shot migrate task, one image | Already Dockerized, long-lived WebSockets, BullMQ blocking consumers → not Lambda; no node patching → not EC2; one team → not EKS. |
| Database | **RDS for PostgreSQL 17, `db.t4g.medium`, Multi-AZ in production** | Single-writer, small, pgvector; Aurora's advantages aren't needed yet and its migration path from RDS is low-downtime. |
| Redis | **ElastiCache for Valkey 8, cluster mode disabled**, primary + replica, Multi-AZ | BullMQ and the rate-limiter Lua scripts use multi-key operations without hash tags → cluster mode would break them. |
| Storage | **S3**, one private bucket per env, SSE-KMS, versioned, backend-mediated upload + short presigned GET | Same SDK the code already uses; tenant prefix enforced in code. |
| Email | **SES v2 API** from the worker; bounce/complaint via **SNS → SQS → worker** | No public webhook to forge; SES account-level suppression covers transactional mail. |
| Edge | **ALB + ACM + WAF**; DNS stays on Vercel DNS (CNAME records) | Route 53 isn't required; one TLS terminator. |
| Secrets | **Secrets Manager** (3 secrets/env), injected by ECS | IAM task roles for S3/SES, no static AWS keys. |
| IaC | **Terraform**, S3 backend with native lockfile, one composition module, per-env roots | — |
| CI/CD | **GitHub Actions + OIDC** → ECR → migrate task → ECS rolling deploy with circuit-breaker rollback | — |

#### Deviation from the brief's example: Multi-AZ in Phase 1

The brief's example places Multi-AZ in Phase 3. For production I recommend it **from day one**, for two reasons:

- **Postgres is the only dependency whose loss takes the whole platform down** (reliability audit).
- **This region has lost two of its three AZs at once** (1 March 2026, about 17 h).

The cost is about **+$60–75/month** (see COST-MODEL). The alternative, single-AZ with PITR restore, gives RTO 1–3 h and is available via `db_multi_az = false`. Staging is single-AZ.

---

### 2. Phase 1 architecture (months 0–3)

```mermaid
flowchart LR
  subgraph Internet
    U[Browser / clinic staff / patients]
    V[Vercel<br/>www.ziyaratech.com]
    M[Meta WhatsApp]
    P[Tap]
    O[OpenAI]
  end
  U -- HTTPS pages + REST via rewrite --> V
  V -- REST /api/* --> WAF
  U -- WebSocket wss://api.ziyaratech.com/socket.io --> WAF
  M -- webhooks --> WAF
  P -- webhooks --> WAF
  subgraph AWS["AWS me-central-1 — production account"]
    WAF[AWS WAF] --> ALB[ALB :443<br/>ACM cert]
    subgraph VPC["VPC 10.20.0.0/16 — 3 AZs"]
      subgraph Pub[Public subnets]
        ALB
        NAT[NAT GW ×2]
      end
      subgraph App[Private app subnets]
        API[ECS Fargate: API ×2–6<br/>1 vCPU / 2 GB]
        WRK[ECS Fargate: worker ×1–3<br/>0.5 vCPU / 1 GB]
        MIG[migrate task<br/>one-shot]
      end
      subgraph Data[Private data subnets]
        RDS[(RDS PostgreSQL 17<br/>Multi-AZ)]
        EC[(ElastiCache Valkey<br/>primary + replica)]
      end
      S3GW[S3 gateway endpoint]
    end
    S3[(S3 uploads<br/>SSE-KMS, versioned)]
    SES[SES v2]
    SNS[SNS → SQS feedback]
    SM[Secrets Manager]
    CW[CloudWatch logs/metrics/alarms]
  end
  ALB --> API
  API --> RDS & EC
  WRK --> RDS & EC
  API & WRK --> S3GW --> S3
  WRK --> SES --> SNS --> WRK
  API & WRK -- via NAT --> O & M & P
```

#### 2.1 Network

| Component | Design | Why |
|---|---|---|
| VPC | `/16`, **3 AZs** (by AZ *ID*, e.g. `mec1-az1..3`) | Subnets are free. Spanning all 3 lets ECS/RDS/ElastiCache recover into whichever AZ survives — in March 2026 only `mec1-az1` did. |
| Public subnets (`/24` ×3) | ALB + NAT gateways only | Nothing with data is internet-addressable. |
| Private app subnets (`/20` ×3) | ECS tasks, **no public IPs** | Tasks egress via NAT; `/20` leaves room for ~4k task ENIs. |
| Private data subnets (`/24` ×3) | RDS, ElastiCache; **route table with no default route** | The data tier can't reach the internet even if an SG is misconfigured. |
| NAT gateway | **Production: 2** (AZ-1, AZ-2); staging: 1 | Egress is mandatory (OpenAI/Meta/Tap/ECR/Secrets). One NAT is an egress single point: a new task couldn't even pull its image. Three is +$35/mo. Exposure of two: app subnet of AZ-3 routes through the AZ-1 NAT, so losing exactly AZ-1+AZ-2 strands AZ-3 (1 of the 3 possible AZ pairs; the March 2026 pair, AZ-2+AZ-3, is survived). ACCEPTED RISK REL-01 in Ziyarati-back/infra/docs/INFRASTRUCTURE-AUDITS.md (Part C); trigger: an SLA/contract needing it, or a second AZ-pair incident. |
| S3 **gateway** endpoint | Yes (free) | S3 traffic and **ECR image layers** (stored in S3) skip NAT data charges. |
| Interface endpoints (ECR, Logs, Secrets, SES, SQS) | **Not in Phase 1** | ~$7.3/mo per endpoint per AZ, so 5 endpoints × 2 AZs ≈ $75/mo, **more than a NAT**, and NAT is still needed for SaaS egress. Trigger: NAT processed-bytes cost > $40/mo, or a compliance requirement for no-internet-path to AWS APIs. |
| Security groups | `alb` ← 443/80 from 0.0.0.0/0 · `api` ← 3000 from `alb` only · `worker` ← nothing · `rds` ← 5432 from `api`,`worker` · `redis` ← 6379 from `api`,`worker` | Chained by SG reference, never CIDR. No 0.0.0.0/0 to any data port. |
| NACLs | Default | SGs + no-default-route on data subnets give the isolation; custom NACLs add operational risk without new protection here. |

#### 2.2 Compute (ECS Fargate)

**Why Fargate:**
- **Lambda — rejected.** The API holds Socket.IO connections for minutes, and the worker runs BullMQ blocking `BRPOPLPUSH`/stream reads plus `setInterval` loops (the outbox relay, the queue monitor).
- **EC2 — rejected.** Patching and capacity management for a small team.
- **EKS — rejected.** Control-plane cost (~$73/mo) and Kubernetes operational overhead with no multi-service need.

AWS patches the Fargate host. We stay responsible for the image, IAM, network and app security.

| | API service | Worker service | Migrate task |
|---|---|---|---|
| Command | image default `node dist/src/main.js` | `node dist/src/worker.js` | `node dist/src/migrate.js run` |
| Size (prod) | **1 vCPU / 2 GB** | **0.5 vCPU / 1 GB** | 0.5 vCPU / 1 GB |
| Why | Node is single-threaded, and the load test showed the API is **CPU-bound on one core** (~101% of one core at 100 it/s). 1 vCPU = exactly one usable core. 2 GB covers xlsx/pdf export spikes. | I/O-bound (Meta/OpenAI/SES waits). Measure and raise if exports/AI batch saturate it. | — |
| Desired / min / max (prod) | 2 / 2 / 6 | 1 / 1 / 3 | on demand |
| Staging | 0.5 vCPU / 1 GB, 1/1/2 | 0.25 vCPU / 0.5 GB → 0.5/1 | same |
| Autoscaling | target-tracking **CPU 60%** (the proven bottleneck; headroom for event-loop latency) | CPU 70% (queue-depth scaling is Phase 2) | — |
| Health | ALB → `GET /api/v1/health` (liveness) | process liveness (ECS restarts on exit) | exit code |
| Deploy | rolling, min 100% / max 200%, **circuit breaker + rollback**, grace 120 s | same, no LB | runs *before* service update |
| Stop timeout | 60 s (≥30 s required by the app) | 90 s (job drain) | — |
| Env | `WORKER_ROLE` **unset** | `WORKER_ROLE=all` (split later) | — |

**Why API and worker are separate services.** They already are separate process roots with different failure modes and scaling signals: HTTP CPU vs queue backlog. Scaling them together would add BullMQ consumers every time HTTP traffic spiked, and each consumer adds DB connections (§4).

`API_CLUSTER_WORKERS` stays **1** on Fargate. More tasks at 1 vCPU each gives the same parallelism with independent failure and no Socket.IO transport caveat. Revisit only if per-task overhead dominates (Phase 3).

#### 2.3 Load balancer, DNS, TLS

- **ALB**, internet-facing:
  - Listener `:80` → 301 to `:443`.
  - Listener `:443` with **ACM** cert for `api.ziyaratech.com`; TLS policy `ELBSecurityPolicy-TLS13-1-2-2021-06`.
  - `drop_invalid_header_fields=true`; idle timeout **120 s** (Socket.IO pings every 25 s; synchronous exports).
- **Target group:**
  - health check `/api/v1/health`: 200, interval 15 s, 2 healthy / 3 unhealthy
  - deregistration delay **30 s**, enough for in-flight AI turns (~7 s)
  - **stickiness `lb_cookie` 1 day**, required for Socket.IO polling (F-4).
- **DNS stays on Vercel DNS.** Terraform *outputs* the records; the operator adds them:

| Record | Type | Value |
|---|---|---|
| `api.ziyaratech.com` | CNAME | ALB DNS name |
| `_<token>.api.ziyaratech.com` | CNAME | ACM validation |
| `<3 tokens>._domainkey.ziyaratech.com` | CNAME | SES Easy DKIM |
| `mail.ziyaratech.com` | MX `10 feedback-smtp.me-central-1.amazonses.com` + TXT `v=spf1 include:amazonses.com ~all` | SES custom MAIL FROM (SPF alignment) |
| `_dmarc.ziyaratech.com` | TXT | `v=DMARC1; p=none; rua=mailto:…` → move to `quarantine` after 2–4 clean weeks |

  Route 53 becomes worthwhile only for health-checked failover DNS (Phase 3 multi-region).
- **Cookie topology fix (F-3):** API `COOKIE_DOMAIN=ziyaratech.com` (bare hostname — the API's Joi `hostname()` check **rejects** a leading dot, so `.ziyaratech.com` would fail env validation and the task would not boot; browsers scope both forms to subdomains alike), `COOKIE_SAMESITE=lax`; frontend `BACKEND_ORIGIN=https://api.ziyaratech.com`, `NEXT_PUBLIC_WS_URL=https://api.ziyaratech.com`. This is the same-origin-proxy topology: every REST body passes through the Next.js host.
- **Direct API routing (residency plan P9, opt-in, Terraform `direct_api_routing = true`):** the browser calls `api.ziyaratech.com` itself and the frontend registers no `/api` rewrite, so Vercel is out of the REST path. Cookie layout changes: API `CSRF_COOKIE_DOMAIN=ziyaratech.com` with `COOKIE_DOMAIN` **unset** — only the readable `csrf_token` hint is shared with the app host; the access/refresh cookies stay host-only on `api.` and are never sent to Vercel. Frontend build: `NEXT_PUBLIC_API_BASE_URL=https://api.ziyaratech.com`, `NEXT_PUBLIC_COOKIE_DOMAIN=ziyaratech.com` (the build fails if they are inconsistent). Keep REST and the realtime gateway on one host. Cutover signs every user out once (old cookies are scoped to the app host). Residual: with a parent-domain cookie any sibling subdomain can *set* `csrf_token` (cookie tossing), which weakens double-submit CSRF against a compromised sibling host; it does not expose a session.
- **Staging must live on a different registrable domain** (e.g. `ziyaratech-staging.com`). With `COOKIE_DOMAIN=ziyaratech.com` in production, **every production auth cookie would be sent to any `*.staging.ziyaratech.com` host**. A staging compromise would then leak production sessions.

---

### 3. Database decision (G): RDS for PostgreSQL

| Criterion | RDS PostgreSQL | Aurora PostgreSQL | Verdict for ZiyaraTech |
|---|---|---|---|
| TypeORM / pg / extensions (`vector`,`btree_gist`,`pg_trgm`) | ✔ | ✔ | tie |
| Workload shape | single writer; booking txn now short (P0 fix); ~4.4 queries/request; read-mostly dashboards | built for high write concurrency & many readers | RDS is enough |
| Connections | `max_connections` set explicitly (300 on t4g.medium) | similar per instance | tie; budget in §4 |
| Failover | Multi-AZ instance: ~60–120 s DNS flip | ~30 s, up to 15 readers | Aurora better, not needed at this SLA |
| Storage | gp3 50 GB, autoscale to 200 GB, 3,000 IOPS baseline | auto-growing, I/O billed per request or I/O-Optimized (+~30%) | RDS cheaper and predictable |
| Minimum production cost (Multi-AZ-equivalent) | t4g.medium ×2 ≈ $95 + storage | writer + reader ≈ same instance cost + I/O or +30% | RDS |
| Serverless | — | Serverless v2 can pause to 0 but cold starts ~15 s | not acceptable for a booking API |
| Exit path | **Create an Aurora read replica of the RDS instance and promote it**: minutes of write downtime | — | RDS keeps Aurora open |

**Phase 1:** RDS PostgreSQL **17**, `db.t4g.medium`, gp3 50 GB (max 200), **Multi-AZ (prod)**.
- Backups 14 days with PITR; deletion protection; final snapshot.
- Encrypted with the env KMS key; `rds.force_ssl=1`.
- Database Insights standard (free 7-day), Enhanced Monitoring 60 s.
- Slow-query log ≥1 s **with `log_parameter_max_length=0`** (F-11) exported to CloudWatch.
- Maintenance window Fri 00:00–01:00 UTC (≈03:00 KSA, lowest clinic traffic), backup window 22:00–23:00 UTC.

**Upgrade path and triggers (measured, not guessed):**

| Step | Trigger (CloudWatch) | Action |
|---|---|---|
| 1 | `CPUUtilization` avg > **20% for 24 h**, or `CPUCreditBalance` trending to 0. **20% is the t4g.medium baseline per vCPU**; above it you're spending burst credits or paying unlimited surplus. | Move to `db.m7g.large` (no credits, 8 GB) |
| 2 | `FreeableMemory` < 15% of RAM sustained, or `ReadIOPS` rising with the working set (cache misses) | Next class up (`m7g.xlarge`) |
| 3 | Connection budget formula (§4) > 80% of `max_connections` at planned max task counts | Bigger class first (max_connections scales with RAM); RDS Proxy only after the pinning measurement (§4) |
| 4 | Read-heavy analytics/reporting > ~30% of DB time in `pg_stat_statements`, or writer CPU > 60% with reads dominant | Add a **read replica** and route analytics/report-export reads to it (small code change: second DataSource) |
| 5 | Need <30 s failover, >1 replica, or storage > 1 TB growth pressure | **Aurora PostgreSQL** via replica-promote |

### 4. PostgreSQL connection budget (enforced in Terraform)

Per-task footprint, from the code:
- **API:** pool `API_DB_POOL_MAX` + 1 dedicated readiness client + 1 transient migration-lock connection at boot.
- **Worker:** `WORKER_DB_POOL_MAX` + 1 migration-lock connection (the worker also migrates on boot).

ECS rolling deploys can run **2× desired** during a deployment (`maximumPercent=200`).

```
budget = api_max × 2 × (API_DB_POOL_MAX + 2)
       + worker_max × 2 × (WORKER_DB_POOL_MAX + 1)
       + 10   (migrate task, psql/admin sessions)
must be ≤ 0.8 × max_connections
```

Production Phase 1:

```
6×2×(10+2) + 3×2×(10+1) + 10 = 144 + 66 + 10 = 220 ≤ 0.8 × 300 = 240   ✔
```

- `API_DB_POOL_MAX=10`: the load test measured pool demand ≤5 at 100 it/s after the P0 self-deadlock fix. More connections don't buy throughput; CPU is the limit.
- `max_connections=300` is set explicitly in the parameter group, so the number is known rather than derived from instance RAM.
- A Terraform `check` block recomputes this on every plan and **fails `terraform plan`** if someone raises `api_max_count` or pool sizes past the budget. Autoscaling cannot exhaust Postgres by configuration drift.
- `DB_MAX_CONNECTIONS=300` is passed to the app so its own `cluster-bootstrap` estimate warns consistently.

**RDS Proxy: not in Phase 1 (explicit decision).**
- The budget fits with 20 connections of margin.
- The app sets `statement_timeout`/`idle_in_transaction_session_timeout` per connection and takes **session-level advisory locks** for migrations. Both are pinning candidates that would erase Proxy's multiplexing.
- **Trigger:** the budget no longer fits at the next instance class, *and* a staging test shows `DatabaseConnectionsCurrentlySessionPinned` < 20% of borrowed connections. A secondary trigger is a need for sub-30 s failover without Aurora.

### 5. Redis / queue decision (H)

**ElastiCache for Valkey 8.x, cluster mode DISABLED.**
- **Valkey** is Redis-compatible (BullMQ, ioredis and `@socket.io/redis-adapter` all support it) and ~20% cheaper per node than ElastiCache for Redis OSS.
- **Cluster mode disabled**, because of the evidence: BullMQ queue keys aren't hash-tagged (`{…}`), and the rate-limiter/lock Lua scripts touch multiple keys. In cluster mode (and in ElastiCache *Serverless*, which is cluster-mode-only) those scripts fail with `CROSSSLOT`.

| | Phase 1 production | Phase 1 staging |
|---|---|---|
| Node | `cache.t4g.small` (1.37 GiB) | `cache.t4g.micro` |
| Topology | primary + 1 replica, **Multi-AZ, automatic failover** | single node |
| Why replica in prod | Delayed/active BullMQ jobs live only in Redis until processed. The DB re-drives them (audit §4), but a failover beats a 1-minute reaper gap plus a cold cache. ElastiCache Valkey has **no AOF**, so a replica is the durability mechanism. | cost |
| Params | `maxmemory-policy=noeviction` (BullMQ must never lose keys); app `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC=true` because ElastiCache blocks `CONFIG GET` | same |
| Security | in-transit TLS (`rediss://`), AUTH token, at-rest KMS, data subnets only | same |
| Snapshots | daily, 7 days | 1 day |

**Failure behaviour:**
- **API:** the throttler falls back to local; readiness goes 503 but the ALB uses liveness, so the service stays up. Realtime fan-out is degraded.
- **Worker:** consumers reconnect (`maxRetriesPerRequest:null`); after a replica promotion `READONLY` triggers a reconnect.
- **Data:** reminders/outbox/email are re-driven from Postgres.

**Metrics & triggers:**

| Signal | Source | Warn | Act |
|---|---|---|---|
| Memory | `DatabaseMemoryUsagePercentage` | 60% | **75%**: with `noeviction`, 100% = **enqueue failures**. Next node size. |
| CPU | `EngineCPUUtilization` | 60% | 80% → larger node |
| Connections | `CurrConnections` | > 2× staging baseline | leak investigation |
| Queue depth / latency / failures / retries / throughput | app Prometheus (`bullmq_queue_depth`, `bullmq_jobs_total`, `worker_heartbeat_timestamp_seconds`) — **Phase 2 into CloudWatch**; Phase 1 via log metric filters on `✗ failed job=` and DLQ depth warnings | — | — |

Dead-letter strategy already exists in-app: 4 DLQ queues plus recovery sweeps. SES feedback uses an SQS DLQ.

### 6. Object storage (S3)

- **Bucket** `zt-<env>-uploads-<account-id>`:
  - Block Public Access ×4
  - Object Ownership `BucketOwnerEnforced` (ACLs off)
  - **SSE-KMS** with the env data key + S3 Bucket Key (fewer KMS calls)
  - **versioning on**
  - policy denies non-TLS and denies any principal outside the account.
- **Lifecycle:** noncurrent versions expire at **30 days** (the accidental-delete recovery window); abort incomplete multipart uploads at 7 days. Current objects are kept; clinical-record retention is a legal policy (see SECURITY §data retention).
- **Flow:** kept as today. **Uploads go through the backend** (multer, 10 MB cap, MIME allow-list, magic-byte check, extension match, SHA-256) → `PutObject`. **Downloads** use a presigned GET, **5 min TTL**, only after `assertKeyBelongsToTenant`.
  - Rejected alternative: presigned **PUT** direct from the browser. It would skip the magic-byte validation and let clients choose content-type; the 10 MB cap keeps backend-mediated upload cheap.
- **Tenant isolation:** key prefix `<tenantId>/` from the **server-side tenant context**, never from the request body. IAM can't enforce per-tenant prefixes because one task role serves all tenants; the enforcement point is the code, and it's covered by tests.
- **Credentials:** ECS task role. Presigned URLs are signed with temporary role credentials and are valid for min(TTL, credential expiry). The SDK refreshes ≥5 min before expiry, so rare URLs may live slightly under 5 min. Acceptable.
- **Malware:** Phase 1 = type allow-list + magic bytes + size caps. **Phase 2 = GuardDuty Malware Protection for S3**, prioritised because guest chat attachments come from unauthenticated users.

### 7. Email (SES)

```mermaid
sequenceDiagram
  participant API
  participant R as Redis (email queue)
  participant W as Worker EmailProcessor
  participant DB as Postgres email_logs
  participant SES
  participant SNS
  participant Q as SQS ses-feedback (+DLQ)
  API->>R: enqueue email.send
  W->>R: take job
  W->>DB: claim email_logs row
  W->>SES: SendEmail (ConfigurationSet)
  alt accepted
    SES-->>W: MessageId → email_logs SENT, provider_ref
  else throttled / 5xx / timeout
    W-->>R: transient → BullMQ backoff retry
  else rejected / unverified
    W-->>DB: FAILED + UnrecoverableError (no retry)
  end
  SES--)SNS: Bounce / Complaint / Delivery events
  SNS--)Q: raw message delivery
  W->>Q: long-poll ReceiveMessage
  W->>DB: campaign recipient → BOUNCED; suppress (tenant) on Permanent bounce/complaint
  W->>Q: DeleteMessage (after success; 5 failures → DLQ)
```

- **Identity:** domain `ziyaratech.com`, Easy DKIM RSA-2048, custom MAIL FROM `mail.ziyaratech.com`, DMARC.
- **Configuration set** `zt-<env>`: reputation metrics on; account-level **suppression for BOUNCE and COMPLAINT**, so transactional mail never re-sends to a bad address.
- **Production access:** new SES accounts start in the **sandbox** (200/day, verified recipients only). Request production access ≥1 week before cutover and state the transactional use case and bounce handling.
- **Auth:** task role `ses:SendEmail` limited to the identity + configuration set. No SMTP credentials exist.
- **Idempotency:** SES has **no idempotency key** (Resend did). The `email_logs` claim prevents re-sends of a `SENT` row. The residual duplicate window is a timeout *after* SES accepted a message. The SDK runs with `maxAttempts=1` and a 10 s timeout, so BullMQ's 30 s lock is never outlived and only one retry layer exists.
- **Why SQS, not an SNS→HTTPS webhook:**
  - no public endpoint to forge or rate-limit
  - no SNS signature/cert-fetch code to maintain
  - retries and a DLQ built in
  - the worker already runs long-lived loops.

### 8. Reliability matrix

| Failure | Detection | Recovery | Data integrity | User-visible |
|---|---|---|---|---|
| API container crash | ALB health, ECS task stopped event | ECS replaces (<1–2 min); other task serves | stateless | brief 502s on that task's in-flight requests; WS reconnect |
| Worker crash | `RunningTaskCount<1` alarm | ECS restart; stalled jobs re-picked after lock expiry | BullMQ at-least-once + DB claims | delayed notifications |
| DB failover (Multi-AZ) | RDS event, 5xx spike | automatic 60–120 s; pg pool reconnects | synchronous standby, **RPO 0** | 1–2 min of errors |
| Redis failover | ElastiCache event | automatic; ioredis reconnect on `READONLY` | async replica: seconds of queue ops; DB re-drives | throttling degraded, realtime blips |
| Bad deployment | circuit breaker, 5xx alarm | automatic rollback to the previous task def | migrations run first; must be backward-compatible | none, or a short blip |
| OpenAI outage | `whatsapp_ai_turn_failures_total`, circuit breaker logs | breaker opens; handover to human | none | AI unavailable message |
| Meta outage | job failures, DLQ depth | BullMQ retries → DLQ → recovery | outbound rows persisted | delayed WhatsApp |
| SES failure | `email_logs FAILED`, job failures | retries; re-drive FAILED rows | claim rows | delayed email |
| S3 errors | 5xx on upload routes | SDK retry; user retries | objects immutable per key | upload error message |
| Webhook storm / Meta retries | WAF/ALB metrics | persisted + queued, idempotency key | dedupe | none |

### 9. Phase 2 (months 4–6, only when triggered) — what changes

```mermaid
flowchart LR
  ALB --> API[API ×3–8]
  API --> RDS[(RDS m7g.large Multi-AZ)]
  RDS -. analytics reads .-> RR[(read replica)]
  WC[worker: critical] & WD[worker: dispatch] --> EC[(Valkey t4g.medium ×2)]
  CWA[CloudWatch agent sidecar<br/>scrapes /metrics] --> CW[queue-depth metrics → worker autoscaling]
  S3 --> GDM[GuardDuty Malware Protection]
  SH[Security Hub + Config]
```

Each item is gated by a trigger in [SCALING-ROADMAP](./SCALING.md). Nothing here changes application contracts.

### 10. Target architecture (Phase 3, only if the business requires it)

- Aurora PostgreSQL (writer + 1–2 readers) or RDS + replicas.
- **Warm standby in a second region:** cross-region read replica, ECR replication, a Terraform-built idle environment, and Route 53 failover records (DNS moves to Route 53 for this).
- ElastiCache larger nodes.
- Graviton tasks.
- Per-tenant cost attribution from the existing `ai_execution_metrics`/usage tables.
- A **bridge model** (dedicated DB) only for an enterprise tenant that contractually needs it. The pooled model stays the default, and silo per tenant isn't justified by any current requirement.

### 11. Other flows

**Deployment:** see [DEPLOYMENT](DEPLOYMENT.md).

**Request flow.**
- **REST:** browser → Vercel (cookies first-party) → WAF → ALB (TLS) → API task. The request passes the tenant AsyncLocalStorage, guards, `TenantContextInterceptor` → service → RDS/Redis.
- **WebSocket:** browser → WAF → ALB (sticky) → API `/ai` gateway. The handshake is checked for Origin and Fetch-Metadata, and the cookie is sent because the API is a sibling subdomain.

**Webhook flow:** Meta → WAF (managed rules scoped *out* of webhook paths) → ALB → API verifies HMAC → persist → enqueue → worker.

**File upload flow:** browser → Vercel → API (auth, tenant from context, size/MIME/magic-byte) → S3 `PutObject` under `<tenantId>/`. Download: API authz + prefix check → presigned GET (5 min) → browser → S3.

**DR flow:** see [DISASTER-RECOVERY](DISASTER-RECOVERY.md).

---

## Part C: AWS service decision matrix and inventory

> **Former file:** `AWS-SERVICES.md`

Legend:
- **M** = mandatory in Phase 1
- **R** = recommended Phase 1 (on by default, can be switched off)
- **P2/P3** = deferred with a trigger
- **✗** = rejected, with the reason

Cost figures are monthly and approximate; see [COST-MODEL](./COST.md) for the assumptions.

### 1. Inventory

| Category | Service | Purpose | Phase | Req. | Dependency | Security impact | Cost impact | Scaling trigger | Future migration |
|---|---|---|---|---|---|---|---|---|---|
| Accounts | AWS Organizations + IAM Identity Center | separate staging/prod accounts, SSO for humans | 1 | M | — | blast-radius isolation, no IAM users | $0 | — | SCPs (P2) |
| Networking | VPC (3 AZ, public/app/data subnets) | isolation | 1 | M | — | data tier has no internet route | $0 | — | — |
| Networking | NAT Gateway | egress to OpenAI/Meta/Tap/AWS APIs | 1 | M | VPC | egress-only | **$33/NAT + $0.045/GB** | NAT bytes cost > $40/mo → interface endpoints | per-AZ NAT |
| Networking | S3 gateway endpoint | S3 + ECR layers without NAT | 1 | M | VPC | traffic stays on AWS network | $0 | — | — |
| Networking | Interface endpoints | private AWS API path | P2 | — | VPC | no internet path to AWS APIs | ~$7.3/endpoint/AZ | see ARCHITECTURE §2.1 | — |
| Compute | ECS (cluster, services) | orchestration | 1 | M | — | task roles | $0 | — | — |
| Compute | Fargate | serverless containers | 1 | M | ECS | AWS patches the host | ~$36/mo per 1 vCPU/2 GB task | CPU 60% target tracking | Graviton (P2), Savings Plan (P2) |
| Registry | ECR | images | 1 | M | — | scan on push, immutable tags | <$2 | — | cross-region replication (P3) |
| Edge | ALB | TLS termination, routing, health | 1 | M | ACM | public entry point | ~$23–30 | LCUs | — |
| Edge | ACM | TLS certs | 1 | M | DNS record | auto-renewal | $0 | — | — |
| Edge | AWS WAF | managed rules, rate limits | 1 | R | ALB | L7 filtering | ~$12–20 | — | Bot Control (P2 if abuse seen) |
| Edge | Shield Standard | L3/4 DDoS | 1 | auto | — | — | $0 | — | Shield Advanced ✗ ($3k/mo) |
| DNS | Route 53 | — | ✗ P1 | — | — | — | — | multi-region failover | P3 |
| DNS | Route 53 **health check** (no hosted zone) | external uptime probe of `api.` from global checkers — **no alarm since 2026-10-15** (alerts live only in eu-central-1; delete or alarm elsewhere is pending) | 1 | R | — | would detect full/regional outage, currently unmonitored | ~$1–2 | — | — |
| Database | RDS PostgreSQL | system of record | 1 | M | data subnets, KMS | encrypted, private, force_ssl | ~$110–135 (Multi-AZ t4g.medium) | see ARCHITECTURE §3 | Aurora via replica promote |
| Database | RDS Proxy | pooling | ✗ P1 | — | — | — | ~$22+ | ARCHITECTURE §4 | — |
| Cache/queue | ElastiCache Valkey | BullMQ, Socket.IO, throttling | 1 | M | data subnets | TLS + AUTH | ~$40–45 (2× t4g.small) | memory 75% | larger node; never cluster mode without app work |
| Storage | S3 | uploads, ALB logs, CloudTrail | 1 | M | KMS | private, versioned | $1–5 | — | CRR (P2 with DR) |
| Email | SES v2 | transactional + campaign email | 1 | M | DNS records | no credentials exist | $0.10/1k mails | quota requests | dedicated IP ✗ until >100k/day |
| Messaging | SNS + SQS (SES feedback) | bounce/complaint → worker | 1 | M | SES | IAM-only, no public webhook | <$1 | — | — |
| Secrets | Secrets Manager | DATABASE_URL, REDIS_URL, app secret JSON | 1 | M | KMS | injected at task start, never in images | ~$1.2 + calls | — | rotation (P2) |
| Secrets | SSM Parameter Store | — | ✗ | — | — | Secrets Manager already needed; one mechanism | — | — | — |
| Keys | KMS (1 data CMK per env) | RDS, S3, ElastiCache, logs, secrets, SNS/SQS | 1 | M | — | key policy, CloudTrail audit of decrypts, crypto-shred | ~$1 + requests | — | split keys per data class (P3) |
| Audit | CloudTrail (multi-region, mgmt events) | API audit trail | 1 | M | S3 + KMS | forensics | ~$1–3 (1st trail free) | — | S3 data events on uploads (P2) |
| Threat detection | GuardDuty | credential misuse, crypto-mining, recon | 1 | M | — | detection | ~$5–25 | — | ECS Runtime + S3 Malware (P2) |
| Posture | IAM Access Analyzer (external access) | detects public/cross-account exposure | 1 | M | — | — | $0 | — | unused-access analyzer (P2, paid) |
| Posture | Security Hub CSPM + AWS Config | continuous controls | P2 | — | Config | — | ~$20–40 | month 4, or before first enterprise/security questionnaire | — |
| Scanning | ECR basic scan on push | CVEs in OS packages | 1 | M | ECR | — | $0 | — | Inspector enhanced (P2) |
| Observability | CloudWatch Logs/Metrics/Alarms/Dashboard | logs, alarms | 1 | M | KMS, SNS | log retention = data minimisation | ~$20–40 | — | EMF app metrics (P2) |
| Observability | Container Insights | task CPU/mem, task counts | 1 | M | ECS | — | ~$3–10 | — | — |
| Observability | X-Ray / ADOT tracing | — | P3 | — | code instrumentation | — | — | p95 regressions not explained by metrics | — |
| Alerting | SNS topic → email | alarm delivery | 1 | M | — | — | ~$0 | — | PagerDuty/Slack (P2) |
| Backups | RDS automated backups + PITR | DB recovery | 1 | M | — | encrypted | included up to DB size | — | — |
| Backups | AWS Backup (cross-region copy) | regional-loss protection | 1 | **R — needs legal decision D-1** | vault in DR region | — | ~$5–15 | — | cross-region read replica (P3) |
| Cost | AWS Budgets | spend alarms | 1 | M | — | — | $0 (2 free) | — | Cost Anomaly Detection (free, P1 R) |
| CI/CD | IAM OIDC provider + deploy roles | keyless GitHub deploys | 1 | M | — | no static keys | $0 | — | — |

### 2. Rejected or deferred (§40)

| Service | Verdict | Reason tied to the workload |
|---|---|---|
| EKS / service mesh | ✗ | 2 process roots, 1 image; ECS covers it with no control-plane fee |
| Lambda | ✗ | long-lived WebSockets, BullMQ blocking consumers, in-process intervals |
| API Gateway | ✗ | ALB already terminates TLS and supports WebSocket; APIGW's 29 s integration timeout and WS model don't fit Socket.IO |
| Aurora | P3 | see ARCHITECTURE §3 |
| DynamoDB | ✗ | all state is relational with FK/EXCLUDE constraints |
| Kafka/MSK, EventBridge, Step Functions | ✗ | BullMQ + transactional outbox already provide ordered, retried, DB-consistent jobs |
| OpenSearch | ✗ | pgvector + pg_trgm cover RAG and fuzzy search |
| CloudFront | ✗ | frontend is on Vercel; the API is dynamic, and presigned S3 GETs are short-lived and private |
| Multi-region active/active | ✗ | single-writer Postgres; warm standby is the P3 ceiling |
| Dedicated tenant infrastructure | ✗ (bridge model on contract only) | pooled model with enforced TenantContext is appropriate |
| ElastiCache Serverless | ✗ | cluster-mode semantics → `CROSSSLOT` for BullMQ/Lua |
| Bedrock / SageMaker | ✗ | no requirement; AI provider is OpenAI with in-app budgets and a circuit breaker |

### 3. The 12 questions, per Phase 1 service

Condensed. "Fails →" is the impact; "Code?" asks whether scaling needs a code change.

| Service | Problem solved / why us | vs alternative | Ops cost & complexity | Security benefit | Fails → | Scaling trigger → upgrade | Code? |
|---|---|---|---|---|---|---|---|
| **ECS Fargate** | run 2 roots + migrate with no hosts | vs EC2: no patching; vs Lambda: WS/BullMQ | low; task defs in TF | per-task IAM role, no SSH | task replaced automatically | CPU 60% → more tasks; API max 6 → raise with DB budget | no |
| **ALB** | TLS, health, WS upgrade, stickiness | vs NLB: need L7 + WAF | low | WAF attachment point, TLS1.3 policy, drops invalid headers | AWS-managed multi-AZ | LCU-based, automatic | no |
| **RDS PostgreSQL** | managed PG with PITR | vs Aurora §3 | low–medium (upgrades, params) | KMS, private, force_ssl, deletion protection | Multi-AZ failover 1–2 min | §3 table | no (replica routing needs a small change) |
| **ElastiCache Valkey** | BullMQ + realtime + throttle state | vs self-hosted: no ops; vs Serverless: CROSSSLOT | low | TLS + AUTH, private | failover ~1 min; DB re-drives | memory 75% → bigger node | no |
| **S3** | private documents | vs R2: IAM roles, KMS, one provider | very low | BPA, SSE-KMS, TLS-only, versioning | regional service, 11×9s durability | none needed | no |
| **SES** | email | vs Resend: IAM role instead of API key, account suppression, same-region | low; DNS + prod-access request | no secret to leak | queued retries, FAILED re-drive | quota increase requests | no |
| **SNS+SQS** | SES feedback | vs HTTPS webhook: no public surface | very low | IAM-only | messages wait in SQS (4 days); DLQ | none | no |
| **Secrets Manager** | inject secrets at start | vs Parameter Store: rotation hooks, JSON keys | low | secrets never in image/git/TF state (except the Redis AUTH token, see TERRAFORM) | task can't start (fail-closed) | — | no |
| **KMS** | customer-managed encryption | vs AWS-owned keys: own key policy + audit | low | decrypt events in CloudTrail; revoke = crypto-shred | regional, managed | — | no |
| **WAF** | known-bad inputs, forwarded-IP rate limits | vs app-only: blocks before compute | medium (tuning; COUNT first) | L7 filtering | fail-open (ALB keeps serving) | tune rules | no |
| **CloudTrail** | who-did-what in AWS | required for forensics | very low | tamper-evident (log file validation) | — | — | no |
| **GuardDuty** | detect stolen creds/compromise | only managed detector with CloudTrail/DNS/flow analysis | very low | detection | — | — | no |
| **CloudWatch** | logs/alarms | vs 3rd-party: native, no egress | low | KMS-encrypted logs, 30-day retention | — | — | no |
| **NAT GW** | egress | vs NAT instance: managed, no patching | very low | egress only | AZ-scoped → 2 NATs | bytes → endpoints | no |
