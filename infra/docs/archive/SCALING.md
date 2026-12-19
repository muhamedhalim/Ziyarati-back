# Scaling — roadmap and autoscaling review

| | |
|---|---|
| **Last revised** | 2026-10-15 (consolidation); sources dated 2026-09-24 and 2026-10-15 |
| **Documentation status** | Consolidated. Part A is current-state and verification; later parts are preserved dated documents. |
| **Scope** | Capacity thresholds, scaling triggers and the live autoscaling configuration of the AWS stack. |
| **Code references** | `infra/terraform/modules/ecs` (scalable targets, policies), `environments/production/terraform.tfvars` |

## Contents

- [Part A: Current state and verification](#part-a-current-state-and-verification)
  - [A.1 Where things stand](#a1-where-things-stand)
  - [A.2 Open items](#a2-open-items)
  - [A.3 Source documents merged into this file](#a3-source-documents-merged-into-this-file)
- [Part B: Scaling roadmap](#part-b-scaling-roadmap)
  - [0. How the thresholds were chosen](#0-how-the-thresholds-were-chosen)
  - [1. Scaling decision matrix (§27)](#1-scaling-decision-matrix-27)
  - [2. Phase 2 evaluation (after month 3) — upgrade cards (§26)](#2-phase-2-evaluation-after-month-3--upgrade-cards-26)
  - [3. Scaling without rewrite (§28)](#3-scaling-without-rewrite-28)
- [Part C: Autoscaling review (2026-10-15)](#part-c-autoscaling-review-2026-10-15)
  - [1. Answer first](#1-answer-first)
  - [2. What is deployed **[C]**](#2-what-is-deployed-c)
  - [3. Historical evidence (7 days, 2026-10-08 → 10-14) **[C]**](#3-historical-evidence-7-days-2026-10-08--10-14-c)
  - [4. Assessment against the requested checklist](#4-assessment-against-the-requested-checklist)
  - [5. Gaps and risks (ranked)](#5-gaps-and-risks-ranked)
  - [6. Recommendations](#6-recommendations)
  - [7. What would change this conclusion](#7-what-would-change-this-conclusion)

---


## Part A: Current state and verification

> Authored in the 2026-10-15 consolidation. Part B is the pre-deployment roadmap; Part C is the live review.
> Where Part A and a later part disagree, **Part A wins**.

### A.1 Where things stand

- **Autoscaling exists and is deployed** — ECS service auto scaling (target tracking on average CPU: API 60 %,
  worker 70 %) since 2026-10-08. API min/desired/max 2/2/6, worker 1/1/3. There is **no EC2 Auto Scaling Group**;
  nothing runs on EC2.
- **It is unproven.** Zero scale-out events in the activity history; scale-in is structurally impossible while
  desired = min. Verdict recorded: *configured and deployed correctly; unproven under load; pinned at the floor.*
- **Utilisation is far below capacity**: API CPU average 0.66 %, memory max 266 MB, peak 4.6 req/s; worker CPU
  average 3 % (Terraform comments citing the forensics report). Real-traffic sizing remains **Not Verified**.
- **In-task clustering is deliberately off** (`API_CLUSTER_WORKERS = "1"`); scaling is by tasks.
  Background: [`Ziyarati-back/docs/PERFORMANCE.md`](../../../docs/archive/performance-cost/PERFORMANCE.md) Part G.
- Queue-depth-based worker scaling is not implemented (worker scales on CPU).

### A.2 Open items

| Item | Status |
|---|---|
| Supervised AWS load test (AS-1) to prove scale-out and scale-in | **Pending** |
| Queue-depth autoscaling for the worker (P2) | **Pending** |
| Re-check thresholds in Part B once real traffic exists | **Not Verified** |

### A.3 Source documents merged into this file


| Former file (`infra/docs/`) | Now |
|---|---|
| `SCALING-ROADMAP.md` | [Part B](#part-b-scaling-roadmap) |
| `AWS-AUTOSCALING-REVIEW.md` | [Part C](#part-c-autoscaling-review-2026-10-15) |


---

## Part B: Scaling roadmap

> **Former file:** `SCALING-ROADMAP.md`

### 0. How the thresholds were chosen

- Each threshold comes from:
  - an AWS service property (e.g. the t4g burst baseline),
  - an application property found in the audit (e.g. `noeviction` makes 100% Redis memory a write outage), or
  - the k6 load test (single API process is CPU-bound; ~220 req/s peak on one core; DB pool demand ≤5 connections at 100 it/s).
- Where a number is a judgement call, it says so.
- **Rule for every upgrade:** apply it in staging first, re-run the relevant k6 scenario (`tests/load/`), then change production through Terraform. Never change instance classes in the console.

### 1. Scaling decision matrix (§27)

| # | Metric (CloudWatch) | Phase 1 expected | Warning | Critical | Action | Next step |
|---|---|---|---|---|---|---|
| S-01 | **HTTP 429 rate on the global throttler** (log filter on `429`, ALB `HTTPCode_Target_4XX`) | ~0 | any sustained 429 from normal users | 429s correlated with peak hours | **Application change** (spec 009): key the default throttler on authenticated user/tenant, not `req.ip`. The ALB/Vercel make `req.ip` a shared proxy address, so 300/min/route is a **platform-wide** ceiling. | Owned by the app, not infra. **Likely the first ceiling you hit.** |
| S-02 | ECS API `CPUUtilization` (service avg) | 10–30% | 60% for 15 min (autoscaler target) | 85% for 10 min at `max_count` | autoscaling adds tasks; at max, raise `api_max_count` **after** the DB budget check | Fargate size to 2 vCPU + `API_CLUSTER_WORKERS=2` only if per-task overhead dominates |
| S-03 | ECS API `MemoryUtilization` | 30–50% | 75% | 90% | find the cause (exports/pdf); raise task memory | — |
| S-04 | ECS `RunningTaskCount` vs desired | = desired | < desired for 5 min | API < min, worker = 0 for 5 min | investigate crash loop (stopped reason) | — |
| S-05 | ALB `TargetResponseTime` p95 | < 300 ms | > 1 s for 10 min | > 3 s for 10 min | correlate with DB CPU / pool-waiting logs; scale the bottleneck | read replica for analytics |
| S-06 | ALB `HTTPCode_Target_5XX` / `RequestCount` | < 0.1% | > 1% for 5 min | > 5% for 5 min (min 50 req) | incident; check deploy, DB, Redis | — |
| S-07 | RDS `DatabaseConnections` | < 60 | > 180 (60% of 300) | > 240 (80%) | find leak/burst; confirm budget | bigger class (raises safe max_connections) → RDS Proxy test |
| S-08 | RDS `CPUUtilization` | < 20% | > 20% avg 24 h (**t4g.medium baseline**) or `CPUCreditBalance` < 50 | > 80% for 15 min | → `db.m7g.large` | `m7g.xlarge`, read replica |
| S-09 | RDS `FreeStorageSpace` | > 80% | < 20% | < 10% | storage autoscaling (max 200 GB) should act; raise `max_allocated_storage` | archive old `api_logs`/`webhook` logs |
| S-10 | RDS `ReadIOPS+WriteIOPS` | ≪ 3000 | > 2400 (80% of gp3 baseline) for 30 min | throttled (`DiskQueueDepth` > 5) | provision gp3 IOPS (independent of size) | larger class |
| S-11 | RDS `FreeableMemory` | > 1 GB | < 600 MB | < 256 MB | bigger class | — |
| S-12 | ElastiCache `DatabaseMemoryUsagePercentage` | < 10% | 60% | **75%** (noeviction → enqueue failures at 100%) | find retention bloat (completed/failed job retention), then `cache.t4g.medium` | `m7g` node |
| S-13 | ElastiCache `EngineCPUUtilization` | < 10% | 60% | 80% | larger node | — |
| S-14 | Queue depth (`bullmq_queue_depth`, **Phase 2 metric**) | ~0 | notifications/email > 100 waiting for 10 min | > 1000 or oldest > 15 min | add worker tasks (queue-depth autoscaling P2) | split `WORKER_ROLE=critical/dispatch` |
| S-15 | Job latency (enqueue → complete) | seconds | reminder lateness > 2 min | > 10 min | same as S-14 | — |
| S-16 | Failed jobs (`✗ failed job=` log filter) | ~0 | > 10 / 5 min | > 50 / 5 min | read failedReason; external outage vs code | — |
| S-17 | Worker `CPUUtilization` | < 30% | 70% (autoscaler target) | at max_count | raise max (DB budget!) | split roles |
| S-18 | S3 `BucketSizeBytes` | < 50 GB | +50%/month growth | — | review lifecycle (Intelligent-Tiering for objects > 128 KB) | — |
| S-19 | SES sends/24h vs quota (`Max24HourSend`) | small | 70% of quota | 90% | request a quota increase (takes days — ask early) | — |
| S-20 | SES `Reputation.BounceRate` / `ComplaintRate` | < 1% / < 0.02% | 2.5% / 0.05% | **5% / 0.1%** (AWS review level) | stop the campaign, clean the list | — |
| S-21 | NAT `BytesOutToDestination` cost | < $5 | > $40/mo | — | add interface endpoints for the top talker (ECR/Logs) | — |
| S-22 | Monthly AWS cost (Budgets) | see COST-MODEL | 80% of budget | 100% | Cost Explorer by service tag | Savings Plan once steady |

### 2. Phase 2 evaluation (after month 3) — upgrade cards (§26)

Evaluate monthly. **Do nothing unless the trigger fired.**

| Upgrade | Current | Trigger | Action | Benefit | Cost Δ/mo | Risk | Rollback |
|---|---|---|---|---|---|---|---|
| U1 DB class | t4g.medium MAZ | S-08 warning for a week | `db_instance_class = db.m7g.large` (Multi-AZ switch ≈ failover blip) | no burst-credit cliff, 2× RAM | +$150–180 | 1–2 min failover during modify | modify back |
| U2 API ceiling | max 6 | S-02 critical at max | raise max to 8–10, **with** pool 8 or DB class bump so the TF budget check passes | throughput | per task ~$36 | DB connections — guarded by TF check | lower max |
| U3 Worker split | 1 service `all` | S-14/S-15 on critical queues during campaigns | second service `WORKER_ROLE=dispatch`; main → `critical` | campaigns can't delay reminders | +$18–36 | duplicate registration — code guards cron to critical/all | back to `all` |
| U4 App metrics | logs only | need S-14/S-15 | CloudWatch agent sidecar scraping `/metrics` (token from Secrets Manager) → EMF; worker autoscaling on queue depth | real queue autoscaling | +$10–25 (custom metrics) | metric cardinality | remove sidecar |
| U5 Redis size | t4g.small ×2 | S-12 warning | `cache.t4g.medium` | memory headroom | +$40 | brief failover | modify back |
| U6 Security Hub + Config | off | month 4 or first security questionnaire | enable FSBP standard | continuous controls | +$20–40 | noise | disable |
| U7 GuardDuty ECS Runtime + S3 Malware | off | month 4 (guest uploads exist) | enable; app checks the object tag before serving (small code change) | runtime threat detection, malware | +$10–30 | scan latency on fresh uploads | disable |
| U8 Graviton | x86 | after an arm64 bcrypt build test passes | `cpu_architecture = ARM64`, multi-arch image | −20% compute | −$20–40 | native module | flip back |
| U9 Compute Savings Plan | on-demand | 3 months of steady baseline | 1-yr no-upfront plan covering the min task count | −~20–30% | negative | commitment | — |
| U10 Read replica | none | analytics/report > 30% DB time | replica + second DataSource for reporting | offload writer | +$50–100 | replica lag in reports | drop replica |
| U11 JSON logs + PII scrubber | text | before any log-based analytics | Nest `json:true` + redaction | queryable logs, lower PHI risk | ~0 | log format change breaks filters — update both | revert |
| U12 VPC Flow Logs | off | security review / incident | REJECT-only to S3 | forensics | +$5–15 | — | disable |

### 3. Scaling without rewrite (§28)

| Change | Mechanism | App contract impact |
|---|---|---|
| 1 → 2 → 5 API tasks | autoscaling (`desired` within min/max) | none: sessions are cookies/JWT; Socket.IO fan-out via the Redis adapter; throttler/rate limits in Redis; polling pinned by ALB stickiness |
| Workers scale independently | separate ECS service, own autoscaling | none: `SKIP LOCKED` outbox, repeatable jobs dedup, reap lock, BullMQ at-least-once with DB claims |
| RDS larger | `db_instance_class` in TF; Multi-AZ modify = failover | none (same endpoint DNS) |
| Redis larger | `node_type` in TF; replica-first modify | none (same primary endpoint) |
| ALB | automatic | none |
| S3 / SES | regional services, no capacity units | none (SES: quota request) |
| RDS → Aurora | replica promote, swap `DATABASE_URL` secret, redeploy | none |
| Region move (KSA region at GA) | new env root with `aws_region` changed + the Railway→AWS migration runbook | none |

Hard limits to remember:
- DB connections are guarded by the TF `check`.
- The global throttler (S-01) is app-side.
- Redis memory is a hard stop under `noeviction`.

---

## Part C: Autoscaling review (2026-10-15)

> **Former file:** `AWS-AUTOSCALING-REVIEW.md`

Audit date: **2026-10-15**. Account `<account-id>`, `eu-central-1`. Read-only; no scaling test was run (no instances created or terminated). Labels: **[C]** confirmed from AWS API output, **[E]** derived, **[H]** hypothesis, **[U]** unverified. Related: [Ziyarati-back/infra/docs/SCALING.md (Part B)](#contents), [Ziyarati-back/infra/docs/COST.md (Part D)](./COST.md).

### 1. Answer first

| Question | Answer |
|---|---|
| EC2 Auto Scaling Group? | **No.** `autoscaling describe-auto-scaling-groups` → `[]`; `ec2 describe-instances` → `[]` **[C]**. Nothing runs on EC2. |
| Equivalent mechanism? | **Yes: ECS service auto scaling on Fargate** via Application Auto Scaling target tracking, deployed and active since 2026-10-08 **[C]**. |
| Capacity (min / desired / max) | **API 2 / 2 / 6**, **worker 1 / 1 / 3** **[C]** |
| Proof that scale-out works | **None.** Zero scale-out events in the activity history **[C]**. |
| Proof that scale-in works | **None, and structurally impossible today**: desired = min, so there is nothing to remove **[C]**. |
| Verdict | Configured and deployed correctly; **unproven under load**; currently pinned at the floor. |

### 2. What is deployed **[C]**

| | API (`zt-production-api`) | Worker (`zt-production-worker`) |
|---|---|---|
| Launch | Fargate (`FARGATE` capacity provider, no Spot), awsvpc, private subnets, `assignPublicIp = DISABLED` | same |
| Task size / arch | 1 vCPU / 2 GB, X86_64 | 0.5 vCPU / 1 GB, X86_64 |
| Scalable target | min 2, max 6 | min 1, max 3 |
| Policy | `zt-production-api-cpu`, TargetTracking, `ECSServiceAverageCPUUtilization` = **60 %** | `zt-production-worker-cpu`, **70 %** |
| Cooldowns | scale-out 60 s, scale-in 300 s, `DisableScaleIn = false` | same |
| Scheduled actions | none | none |
| Deployment | min healthy 100 %, max 200 %, circuit breaker + rollback on | same |
| Health | ALB target group `/api/v1/health`, interval 15 s, healthy 2, unhealthy 3, timeout 5 s; ECS grace 120 s; container health check **none** | container health check on the metrics port `/healthz`, grace 0 |
| Shutdown | `stopTimeout` 60 s; target-group deregistration delay 30 s | `stopTimeout` 90 s |
| Env scaling knobs | `API_CLUSTER_WORKERS=1`, `API_DB_POOL_MAX=10`, `DB_MAX_CONNECTIONS=300` | `WORKER_ROLE=all`, `WORKER_DB_POOL_MAX=10` |

Terraform source: `infra/terraform/modules/ecs/main.tf` (`aws_appautoscaling_target.this`, `aws_appautoscaling_policy.cpu`; services use `ignore_changes = [task_definition, desired_count]`, correct for an autoscaled service whose task definition is rolled by CI). The deployed configuration matches the module and `terraform.tfvars` exactly.

### 3. Historical evidence (7 days, 2026-10-08 → 10-14) **[C]**

| Signal | Result |
|---|---|
| Scaling activities (API) | one entry: `minimum capacity was set to 2` at 2026-10-08 18:14 +03:00 |
| Scaling activities (worker) | one entry: `minimum capacity was set to 1` |
| API `RunningTaskCount` | min 2, p95 3, **max 4** — the 3–4 are **rolling deployments** (200 % max, 14 task-definition revisions in 7 days), not scale-out |
| API CPU (service avg, hourly) | mean 0.66 %, p95 1.03 %; hourly *max* peaks 60–64 % are single-minute task start-ups |
| API memory | mean 7.1 %, max 13 % |
| Worker CPU / memory | mean 3.2 % / 17 %; hourly max 100 % once (start-up) |
| Target tracking alarms | `AlarmHigh` OK; `AlarmLow` **ALARM** for both services (load far under target; nothing to remove at min) |
| ALB | 2,034 req/h mean, 0.56 req/s; peak hour 16,505 (4.6 req/s); 5xx target responses in 4 of 151 hours (3–23 each) |
| Target group | HealthyHostCount min 2 throughout; UnHealthy 0 |

Conclusion **[C]**: the load never approached the 60 % trigger, so the policy has not been exercised. Peak load seen in the window (4.6 req/s) is about 2 % of the single-core capacity quoted in SCALING-ROADMAP (~220 req/s).

### 4. Assessment against the requested checklist

| Item | Status |
|---|---|
| Autoscaling exists in Terraform | **Yes [C]** — `modules/ecs/main.tf` |
| Deployed to AWS | **Yes [C]** — 2 scalable targets, 2 policies, 4 alarms |
| Min / desired / max | **2/2/6** and **1/1/3 [C]** |
| Scale-out / scale-in policies | CPU target tracking only; no step policy, no request-count or latency signal, no queue-depth signal **[C]** |
| Signals | CPU only. ALB `RequestCountPerTarget`, `TargetResponseTime` and BullMQ queue depth are not used. The worker scales on CPU while its work is queue-bound (SCALING-ROADMAP S-14 / U4 note this is open) |
| Warm-up / cooldown / health | cooldowns 60/300 s; ECS grace 120 s (API); ALB 15 s × 2 healthy ≈ 30 s to receive traffic; no target-group slow start (`slow_start = 0`) |
| Capacity decreases at low traffic | **No** — already at the floor; the floor is the cost problem, not the policy |
| Capacity increases on spikes | **Unverified [U]** — never triggered |
| Startup / graceful shutdown | SIGTERM handler present in `src/main.ts` and `src/cluster-bootstrap.ts` (`app.close()` on SIGTERM) — **code-read only; not exercised on AWS**. Task `stopTimeout` (60 s) exceeds the 30 s deregistration delay, which is the correct ordering |
| Database limit | Budget check in Terraform: 6×2×(10+2) + 3×2×(10+1) + 10 = **220 ≤ 240 (80 % of 300)**. Observed connections: max 14. A connection ceiling exists and is enforced at plan time **[C]** |
| Redis limit | memory 2.7 %, connections max 328, `noeviction` — not a scaling limit today |
| Background jobs | worker is a single `WORKER_ROLE=all` service; concurrent workers rely on DB claims / BullMQ at-least-once (design docs); duplicate-processing safety was **not** re-tested here **[U]** |
| ALB stickiness | `stickiness.enabled = true` — keeps a Socket.IO polling client on one task, but skews load after scale-out (new tasks only get new sessions) and lengthens scale-in drains |
| Model fit | ECS-on-Fargate with target tracking **is the right model** for this stateless, containerised API. An EC2 ASG would add instance management and idle host cost with no benefit. |

### 5. Gaps and risks (ranked)

1. **Never load-tested on AWS** **[C]**. The k6 results quoted in the roadmap come from the Docker lab. First real spike is the first test. *Do:* a scheduled, supervised k6 run against production-shaped AWS during a quiet window, watching scale-out latency, DB connections and 5xx.
2. **Floor = ceiling at idle** **[C]**: min 2 × 1 vCPU/2 GB is paid 24×7 at 0.66 % CPU (cost: [AWS-COST-FORENSICS F-2](./COST.md)). Reducing task size, not the count, preserves two-AZ availability.
3. **CPU-only target tracking on a single-threaded runtime**: one Node process saturates one core; on 1 vCPU, CPU % tracks load well, but on 0.5 vCPU the signal remains valid. Latency (`TargetResponseTime`) or `RequestCountPerTarget` would protect against I/O-bound saturation that CPU does not show **[H]**.
4. **Worker scales on CPU while bound by queue depth** **[C by design docs]**: a backlog can sit unprocessed at 3 % CPU. Already tracked as U4 in SCALING-ROADMAP.
5. **Start-up spike vs 60 % target**: each deployment produces one-minute 60 % service-average readings. Target tracking averages 3 datapoints, so a single spike does not scale out, but a slow boot after a task-size reduction could **[H]**.
6. **No container-level health check on the API task**: failures are caught only by the ALB (≈ 45 s to mark unhealthy). Acceptable; noted.
7. **Scale-in with stickiness and long idle timeout (120 s)** may extend drains; deregistration delay is only 30 s — long-lived WebSocket clients are cut at 30 s on scale-in/deploy and must reconnect (client behavior not verified) **[H]**.

### 6. Recommendations

| # | Change | Effort | Risk | Note |
|---|---|---|---|---|
| AS-1 | Run one supervised AWS load test (ramp 5 → 100 req/s) and record scale-out time, connections, errors | 0.5 day | low | Needed before any right-sizing is trusted; test creates tasks, so it needs your approval |
| AS-2 | Add ALB `RequestCountPerTarget` (e.g. 300–1000/target) as a second target-tracking policy for the API | 1 h | low | Scale-out wins; scale-in needs both low |
| AS-3 | Right-size task CPU/memory before changing counts (see optimization plan OPT-03/04) | 1 h | low–med | Re-run AS-1 afterwards |
| AS-4 | Queue-depth autoscaling for the worker (needs `bullmq_queue_depth` metric, roadmap U4) | 2–3 days | med | Only once a backlog is observed |
| AS-5 | Consider a scheduled scale-in (e.g. API min 1 outside clinic hours) **only** if you accept single-task availability at night | 1 h | med | Not recommended for payments traffic; listed for completeness |
| AS-6 | Leave `max_count` at 6 / 3: the DB budget check ties it to `max_connections=300` | — | — | Raise only with a DB class change |

### 7. What would change this conclusion

- A real traffic spike or load test showing a scale-out event, its latency and a clean scale-in would upgrade "configured, unverified" to "verified".
- Traffic evidence (§3 shows ~0.56 req/s, mostly non-user) that clinics are not yet on this stack would make the floor sizing a day-one decision, not a response to demand.
