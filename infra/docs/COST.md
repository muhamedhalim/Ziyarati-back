# AWS cost — model, forensics, optimization and RDS right-sizing

| | |
|---|---|
| **Last revised** | 2026-10-15 (consolidation); sources dated 2026-10-10 … 2026-10-15 |
| **Documentation status** | Consolidated. Part A is current-state and verification; later parts are preserved dated documents. |
| **Scope** | Everything about what the AWS stack costs, why, and what is proposed or committed to reduce it. |
| **Code references** | `infra/terraform/environments/production/terraform.tfvars`, `modules/account-baseline` (budget, anomaly), `modules/{ecs,rds,elasticache}` |

## Contents

- [Part A: Current state and verification](#part-a-current-state-and-verification)
  - [A.1 Headline](#a1-headline)
  - [A.2 Optimization ledger (state per the 2026-10-15 results report)](#a2-optimization-ledger-state-per-the-2026-10-15-results-report)
  - [A.3 Discrepancies and outdated statements](#a3-discrepancies-and-outdated-statements)
  - [A.4 Open items](#a4-open-items)
  - [A.5 Source documents merged into this file](#a5-source-documents-merged-into-this-file)
- [Part B: Cost model (pre-deployment calculator)](#part-b-cost-model-pre-deployment-calculator)
  - [Assumptions (read first)](#assumptions-read-first)
  - [1. Production](#1-production)
  - [2. Staging (same design, smaller; can scale to 0 tasks off-hours)](#2-staging-same-design-smaller-can-scale-to-0-tasks-off-hours)
  - [3. Fixed-ish vs variable vs surprise](#3-fixed-ish-vs-variable-vs-surprise)
  - [4. Unit economics hook](#4-unit-economics-hook)
  - [5. Cost impact of the Well-Architected review fixes (2026-10-05)](#5-cost-impact-of-the-well-architected-review-fixes-2026-10-05)
  - [6. Interface endpoints (residency plan T15) — OFF by default](#6-interface-endpoints-residency-plan-t15--off-by-default)
- [Part C: Cost estimate (measured + scenarios)](#part-c-cost-estimate-measured--scenarios)
  - [Revision — 2026-10-15 (phase 2, verified rates)](#revision--2026-10-15-phase-2-verified-rates)
  - [1. Current expenditure and projection](#1-current-expenditure-and-projection)
  - [2. Pricing methodology](#2-pricing-methodology)
  - [3. Current monthly cost by component (measured, $423)](#3-current-monthly-cost-by-component-measured-423)
  - [4. Scenarios](#4-scenarios)
  - [5. Optional commitment pricing (not recommended yet)](#5-optional-commitment-pricing-not-recommended-yet)
  - [6. Sensitivity](#6-sensitivity)
  - [7. Confidence](#7-confidence)
- [Part D: Cost forensics](#part-d-cost-forensics)
  - [1. Headline](#1-headline)
  - [2. Billing history (Cost Explorer, USD, UnblendedCost)](#2-billing-history-cost-explorer-usd-unblendedcost)
  - [3. Daily gross usage (credits excluded) **[C]**](#3-daily-gross-usage-credits-excluded-c)
  - [4. Where the money goes — usage types, 2026-10-09 → 10-13 (5 days) **[C]**, annualised to 730 h **[E]**](#4-where-the-money-goes--usage-types-2026-10-09--10-13-5-days-c-annualised-to-730-h-e)
  - [5. Findings per cost driver](#5-findings-per-cost-driver)
  - [6. Projected month end (2026-10-31) **[E]**](#6-projected-month-end-2026-10-31-e)
  - [7. Cost controls in place and their gaps **[C]**](#7-cost-controls-in-place-and-their-gaps-c)
  - [8. Unresolved questions](#8-unresolved-questions)
- [Part E: Optimization plan](#part-e-optimization-plan)
  - [Status update — 2026-10-15 (phase 2)](#status-update--2026-10-15-phase-2)
  - [0. The time-critical item (not a saving)](#0-the-time-critical-item-not-a-saving)
  - [1. Prioritized backlog](#1-prioritized-backlog)
  - [2. Things deliberately **not** recommended](#2-things-deliberately-not-recommended)
  - [3. Verification and rollback summary](#3-verification-and-rollback-summary)
- [Part F: Optimization results and status](#part-f-optimization-results-and-status)
  - [1. Where each change stands](#1-where-each-change-stands)
  - [2. Decisions still open (not committed anywhere)](#2-decisions-still-open-not-committed-anywhere)
  - [3. Revised expected monthly cost, before credits](#3-revised-expected-monthly-cost-before-credits)
  - [4. Graviton / ARM64 — evaluation](#4-graviton--arm64--evaluation)
  - [5. NAT gateways — evaluation](#5-nat-gateways--evaluation)
  - [6. Other opportunities examined](#6-other-opportunities-examined)
  - [7. Verification](#7-verification)
  - [8. What still needs your explicit approval](#8-what-still-needs-your-explicit-approval)
  - [9. Blockers and unknowns](#9-blockers-and-unknowns)
- [Part G: RDS right-sizing review](#part-g-rds-right-sizing-review)
  - [1. Decision](#1-decision)
  - [2. Evidence — current instance (7 days, 1-minute resolution unless noted)](#2-evidence--current-instance-7-days-1-minute-resolution-unless-noted)
  - [3. Why the evidence is not enough to approve db.t3.small](#3-why-the-evidence-is-not-enough-to-approve-dbt3small)
  - [4. Mechanics of any class change **[C from Terraform plan + provider docs]**](#4-mechanics-of-any-class-change-c-from-terraform-plan--provider-docs)
  - [5. Validation plan (required before approving db.t3.small, or db.t4g.small at $0.074/h)](#5-validation-plan-required-before-approving-dbt3small-or-dbt4gsmall-at-0074h)
  - [6. Savings, with the two paths kept separate](#6-savings-with-the-two-paths-kept-separate)
  - [7. Open facts that would change the decision](#7-open-facts-that-would-change-the-decision)

---


## Part A: Current state and verification

> Authored in the 2026-10-15 consolidation. Parts B–G are preserved dated documents. Where Part A and a later
> part disagree, **Part A wins**. Money figures are USD and come from the source reports (Cost Explorer /
> Pricing API reads of 2026-10-15); this pass did not re-query AWS.

### A.1 Headline

- **Measured gross run rate ≈ $13.9/day ≈ $423/month** (mean of 2026-10-09 → 10-13) for the live
  `eu-central-1` stack, which went live 2026-10-08. Net charged so far: **$0** — all usage was offset by credits.
- **Credits ($71.81 remaining on 2026-10-15) cover ≈ 5 days**; invoicing starts about 2026-10-19/20.
- **~89 % of the bill is always-on hourly charges** (RDS Multi-AZ 29 %, Fargate vCPU 20 %, NAT 18 %, Valkey 10 %…),
  sized for scale traffic has not reached. No anomaly, orphaned resource or runaway line was found.
- **Billing history is 7 days long**; every run-rate statement rests on that window plus unit-price arithmetic.

### A.2 Optimization ledger (state per the 2026-10-15 results report)

| Change | Saving/mo [E] | Git state | Applied to AWS |
|---|---:|---|---|
| Valkey `cache.t4g.small` → `micro` (2 nodes + failover kept) | −21.0 | merged (PR #18) | **No** |
| API task 1 vCPU/2 GB → 0.5 vCPU/1 GB (min 2 / max 6) | −41.4 | merged | **No** (live `:15` is 1024/2048) |
| Worker task 0.5/1 → 0.25/1 | −8.5 | merged | **No** (live `:13` is 512/1024) |
| Budget $450 gross, anomaly $5, SNS recipients | control | merged | **No** (live budget $650 incl. credits) |
| RDS `db.t3.medium` → `db.t4g.medium`, Multi-AZ kept | −13.9 | PR #19 (merge commit `125ae0c`, **after** the results report was written) | **No** at report time; **Not Verified** since |
| RDS small class (OPT-04b) | −54.8 more | not prepared | Needs a real-traffic baseline + clone test |
| ARM64 Fargate (OPT-05) | −10.6 | not prepared | Pipeline is single-arch x86 |
| NAT gateways 2 → 1 (OPT-06) | −41.6 | not prepared | Decision pending (availability trade-off) |

Expected monthly cost before credits once everything committed is applied: **≈ $338**; alternatives in the
results report go to $231.

### A.3 Discrepancies and outdated statements

| # | Statement | Reality |
|---|---|---|
| D1 | Part B (COST-MODEL) is a pre-deployment calculator anchored to `me-central-1` list prices uplifted 10–20 % | Superseded for measured figures by Parts C–D; `me-central-1` was not the deployed region. Keep only for its assumptions and scenario structure. |
| D2 | Part B/E: NAT saving "$34" | Billed rates give ≈ $41.5 (Part F §5). |
| D3 | Results report §9: "the 2026-10-08 note that `db.t4g.medium` is not orderable conflicts with today's API listing" | Resolved only by the first apply (fails safe). **Not Verified.** |
| D4 | Production Terraform comments state the committed sizes as if current | They are **configuration**, not live state (A.2). |

### A.4 Open items

| Item | Status |
|---|---|
| Approve and run the production apply (includes 53 additions, Valkey change in the Fri 01:00–02:00 UTC window, RDS class change Fri 00:00–01:00 UTC with one failover, three task-definition replacements) | **Pending** |
| CI deploy to push 0.5/0.25 vCPU task sizes into running services | **Pending** |
| Supervised load test (AS-1, see [SCALING.md](./SCALING.md)) before relying on 0.5 vCPU API tasks | **Pending** |
| Decisions OPT-04b, OPT-05, OPT-06 | **Pending** |
| Savings Plan / RI | Not purchased; wait 60–90 days of stable billing |
| Real tenant traffic baseline for DB / API / NAT sizing | **Not Verified** — measured on an idle system |

### A.5 Source documents merged into this file


| Former file (`infra/docs/`) | Now |
|---|---|
| `COST-MODEL.md` | [Part B](#part-b-cost-model-pre-deployment-calculator) |
| `AWS-COST-ESTIMATE.md` | [Part C](#part-c-cost-estimate-measured--scenarios) |
| `AWS-COST-FORENSICS.md` | [Part D](#part-d-cost-forensics) |
| `AWS-COST-OPTIMIZATION-PLAN.md` | [Part E](#part-e-optimization-plan) |
| `AWS-COST-OPTIMIZATION-RESULTS.md` | [Part F](#part-f-optimization-results-and-status) |
| `AWS-RDS-RIGHT-SIZING-REVIEW.md` | [Part G](#part-g-rds-right-sizing-review) |


---

## Part B: Cost model (pre-deployment calculator)

> **Former file:** `COST-MODEL.md`

> **2026-10-15 measurement update.** The stack went live in `eu-central-1` on 2026-10-08. Measured run rate is **≈ $13.9/day ≈ $423/month** (inside the Phase 1 range below). Billing forensics, utilization, and sized scenarios: [Ziyarati-back/infra/docs/COST.md (Part D)](#contents), [Ziyarati-back/infra/docs/COST.md (Part C)](#contents), [Ziyarati-back/infra/docs/COST.md (Part E)](#contents). The tables below remain the pre-deployment calculator model.

### Assumptions (read first)

- Prices are **on-demand, anchored to published us-east-1 list prices, then uplifted ~10–20% for `me-central-1`**, which is typically priced above us-east-1. I didn't verify exact `me-central-1` prices in this session. **Confirm with the AWS Pricing Calculator (region = Middle East (UAE)) before budgeting.** Figures are rounded ranges on purpose; they aren't quotes.
- 730 h/month; USD; excludes tax, support plans, and Vercel/OpenAI/Meta/Tap.
- Traffic assumption for Phase 1: < 5M requests/month, < 100 GB data out, < 50k emails, < 50 GB uploads. **These are assumptions**; replace them with the measurements in CURRENT-STATE-AUDIT §6.

### 1. Production

| Service | Phase 1 (months 0–3) | Phase 2 (4–6, if triggered) | Phase 3 | Major cost driver |
|---|---|---|---|---|
| Fargate API | $80–95 (2× 1 vCPU/2 GB) | $120–190 (3–5 tasks) | $300–600 | task-hours; Savings Plan −20–30% |
| Fargate worker | $20–25 (1× 0.5/1 GB) | $40–60 (critical + dispatch) | $80–150 | task-hours |
| ALB | $23–30 | $30–45 | $50–100 | LCUs (new connections, WS connection-minutes) |
| NAT Gateway ×2 | $70–85 + $0.045–0.05/GB | same + endpoints if triggered | per-AZ ×3 | **hours × count**, then GB processed |
| RDS PG Multi-AZ | $110–140 (t4g.medium, 50 GB gp3 ×2) | $290–340 (m7g.large MAZ) | $600–1,200 (+replica/Aurora) | instance class × 2 (MAZ) |
| RDS backups | $0 (≤ DB size) | $0–10 | $20+ | retention × change rate |
| ElastiCache Valkey | $40–48 (2× t4g.small) | $80–95 (2× t4g.medium) | $200+ | node size × 2 |
| S3 + requests | $2–5 | $5–15 | $30+ | GB stored incl. noncurrent versions |
| SES | $1–5 | $5–20 | $20–100 | $0.10 / 1,000 emails |
| WAF | $12–20 | $15–30 (+Bot Control ~$10+) | $30–60 | rules + $0.60/M requests |
| CloudWatch (logs, alarms, Container Insights, dashboard) | $20–45 | $40–80 (EMF app metrics) | $100–200 | **log GB ingested** ($0.50–0.60/GB) |
| Secrets Manager | $2 | $2–4 | $5 | secrets count |
| KMS | $2–4 | $3–5 | $5–10 | keys + requests (Bucket Key keeps S3 low) |
| CloudTrail | $1–3 | $5–15 (S3 data events) | $15–30 | data events |
| GuardDuty | $5–25 | $15–50 (+Runtime, Malware) | $50–100 | CloudTrail/flow/DNS volume, vCPU monitored |
| Security Hub + Config | — | $20–40 | $40–80 | config items × checks |
| AWS Backup cross-region (if D-1) | $5–15 | $10–25 | — | snapshot GB in DR region + transfer |
| Route 53 health check | $1–2 | $1–2 | $5 (+ hosted zone) | — |
| ECR | $1–2 | $2 | $3 | GB stored |
| Data transfer out | $5–15 | $15–40 | $50+ | GB to internet (API responses, S3 downloads) |
| **Total (range)** | **≈ $420–600** | **≈ $750–1,200** | **≈ $1,800–3,500** | |

### 2. Staging (same design, smaller; can scale to 0 tasks off-hours)

| | Always-on | With ECS at 0 nights/weekends |
|---|---|---|
| Fargate (0.5/1 GB API + worker) | $36–45 | $15–20 (needs a scheduled scale-to-0 — NOT implemented in Terraform; manual today) |
| ALB | $20–25 | same (hourly) |
| NAT ×1 | $35–40 | same |
| RDS t4g.micro single-AZ 20 GB | $15–20 | stop instance (max 7 days at a time) |
| ElastiCache t4g.micro | $9–12 | same |
| WAF, CW, KMS, secrets, GuardDuty | $20–35 | same |
| **Total** | **≈ $135–175** | **≈ $100–130** |

### 3. Fixed-ish vs variable vs surprise

- **Fixed-ish** (you pay even at zero traffic): NAT hours, ALB hours, RDS instance(s), ElastiCache nodes, the minimum Fargate tasks, KMS keys, WAF ACL/rules. **About 80% of the Phase 1 bill.**
- **Variable:** Fargate beyond min, LCUs, NAT GB, S3 GB and requests, SES volume, CloudWatch log GB, WAF requests, data transfer out, GuardDuty volume.
- **Surprise costs — watch these:**
  1. **CloudWatch Logs** from verbose logging. `TYPEORM_LOGGING`/`DB_LOGGING` on → GBs/day. Production refuses `TYPEORM_LOGGING=true`, but `PLATFORM_API_LOG_ENABLED` writes to *Postgres* (DB growth), not CloudWatch.
  2. **NAT GB processed:** large WhatsApp media downloads and OpenAI traffic all pass through NAT. ECR layers do *not* (S3 gateway endpoint).
  3. **Cross-AZ data transfer** ($0.01/GB each way): API ↔ RDS/Redis in different AZs. Unavoidable with Multi-AZ; small at this scale.
  4. **RDS storage autoscaling** grows but never shrinks.
  5. **S3 noncurrent versions** if the app ever rewrites the same keys (it doesn't today: keys are UUIDs).
  6. **t4g unlimited surplus credits** on RDS/ElastiCache if CPU stays above baseline (that's S-08's trigger).
  7. **Interface VPC endpoints** added "for security": about $7/endpoint/AZ, every month.
  8. **GuardDuty** jumps when CloudTrail volume grows (CI deploys, Terraform).
- **Controls in the Terraform:** AWS Budgets (80%/100% email alerts), Cost Anomaly Detection monitor, and `Project/Environment/Component` tags on everything for Cost Explorer grouping.

### 4. Unit economics hook

Per-tenant cost attribution doesn't need AWS tags; tenants share resources. The data already exists in Postgres (`ai_execution_metrics.tenantId`, usage tables). Join monthly AWS cost (by component tag) with per-tenant request/AI/email counts for cost-per-tenant. That analysis is Phase 2 and needs no infrastructure change.

### 5. Cost impact of the Well-Architected review fixes (2026-10-05)

| Added | Estimate / month | Note |
|---|---|---|
| REJECT-only VPC Flow Logs → S3 (90-day expiry) | $1–3 | records only denied connections; S3 storage + PUT |
| CloudTrail S3 **data events** on the uploads bucket | $1–5 | $0.10 per 100k events; scales with document reads — the one line that can grow with usage |
| Infra-events SNS topic + 3 EventBridge rules | ≈ $0 | event volume is a few per month |
| 9 extra CloudWatch alarms | ≈ $1 | $0.10 per standard alarm |
| IaC scan / image-scan gate | $0 | CI minutes; ECR basic scanning is free |

Production Phase 1 therefore moves from ≈ $420–600 to **≈ $425–610** (before §6 below, which is off by default). The `monthly_budget_usd = 650` alarm fires at 80 % (= $520): inside the Phase 1 range, so expect the first budget e-mail early. Raise the budget once the first real bill (not a calculator figure) is known — that is an operator decision, deliberately not changed here.

### 6. Interface endpoints (residency plan T15) — OFF by default

`enable_interface_endpoints = false` is the default in the platform module and both environment roots, so this section is **not** in the totals above. Turning it on adds one PrivateLink endpoint per service, with one ENI in each of the three app subnets.

| Item | Estimate / month | Note |
|---|---|---|
| 8 interface endpoints × 3 AZ × 730 h | **≈ $175** | at the US list price of $0.01 per endpoint per AZ-hour. The price in the target region is **not verified** (`OV`): check the VPC pricing page for that region before enabling |
| Data processed through the endpoints | $0.01 per GB | the app's AWS API traffic is small (queue polls, mail, secret reads); image layers already use the free S3 gateway endpoint |
| NAT data processing avoided | ≈ −$0 to −$5 | $0.045 per GB, only for the same small AWS-API traffic |

The default list is the plan's T15 list. Whether each service is actually called from inside the stack is evidenced as follows, so the list can be trimmed (`interface_endpoint_services`) before paying for it:

| Service suffix | Called by | Evidence |
|---|---|---|
| `ecr.api`, `ecr.dkr` | Fargate image pull | task definitions use the ECR repository (`modules/ecs`) |
| `logs` | `awslogs` log driver | log groups in `modules/ecs` |
| `secretsmanager` | secret injection at task start | `valueFrom` secrets, asserted in `modules/ecs` tests |
| `sqs` | worker SES-feedback consumer | `SQSClient` in `src` |
| `email` | SES API (SESv2 client) | `SESv2Client` in `src`; the exact endpoint service name for the SES API is `OV` for the target region |
| `kms`, `sts` | **no direct caller found in `src`** (`CV`) | KMS is called by Secrets Manager / S3 / RDS themselves; the tasks get credentials from the container metadata endpoint. Kept because the plan lists them; dropping both saves ≈ $44/month |

A trimmed set of the four platform services plus SQS and SES (6 endpoints) is ≈ $131/month at the same price.

What the endpoints do **not** do: they do not change where data is stored or processed (the calls were already addressed to the same region), they do not cover OpenAI, Meta, Tap or tenant integrations (those stay on NAT), and they are not a PDPL control by themselves. The endpoint policy (default on) pins callers to this account; it has not been exercised against a live task start (the staging apply is the first time), which is why `restrict_interface_endpoints_to_account` can be switched off to unblock a failing deploy.

---

## Part C: Cost estimate (measured + scenarios)

> **Former file:** `AWS-COST-ESTIMATE.md`

Audit date: **2026-10-15**. Region `eu-central-1`. All figures USD per month at 730 h (30.4 days), gross of credits, excluding tax (billed tax was $0) and external SaaS (Tap, Meta, OpenAI, Vercel). Supersedes the *measured* parts of [Ziyarati-back/infra/docs/COST.md (Part B)](#contents) (which was a pre-deployment calculator model for `me-central-1`); that file's structure and "surprise cost" list remain valid. Related: [Ziyarati-back/infra/docs/COST.md (Part D)](#contents), [Ziyarati-back/infra/docs/COST.md (Part E)](#contents).

### Revision — 2026-10-15 (phase 2, verified rates)

New verified inputs (Pricing API, `EU (Frankfurt)`, on-demand, per hour): RDS PostgreSQL Multi-AZ `db.t4g.medium` **$0.149**, `db.t4g.small` **$0.074**, `db.t3.small` $0.084, `db.t3.medium` $0.168; Fargate ARM64 **$0.03725**/vCPU-h and **$0.00409**/GB-h; public IPv4 $0.005/h; NAT $0.052/h (billed). GuardDuty usage 2026-10-08 → 10-14 is valued at $0.13 (trial: 24 days left).

| Step (cumulative, before credits) | $/month | Δ | Status |
|---|---:|---:|---|
| Measured run rate | **423** | | live |
| + Valkey micro, API 0.5/1, worker 0.25/1 | **352** | −70.9 | committed & merged (`f847b5c`), unapplied |
| + RDS `db.t4g.medium` | **338** | −13.9 | prepared (`ed5220e`), unapplied |
| *+ NAT 2 → 1* | *297* | *−41.6* | decision pending |
| *+ Graviton ECS tasks* | *286* | *−10.6* | needs CI + validation |
| *+ RDS `t4g.small` instead of `t4g.medium`* | *231* | *−54.8* | conditional on the RDS test plan |

Rows in italics are options, not commitments. Scenario **B+** below (≈ $280) assumed `db.t3.small` and no NAT change; the chain above supersedes it. GuardDuty's post-trial charge is **≈ $0.6/month** at current event volume (was a $5–25 hypothesis in §6).

### 1. Current expenditure and projection

| Measure | Value | Basis |
|---|---:|---|
| Gross usage 2026-10-01 → 10-14 | **$77.30** | Cost Explorer **[C]** |
| Credits applied same period | −$77.30 | Cost Explorer **[C]** |
| Net charged to date | **$0.00** | **[C]** |
| Remaining credits | $71.81 | Free Tier API **[C]** |
| Run rate (mean of complete days 10-09 → 10-13) | **$13.88/day** | **[C]** |
| Projected gross October | ≈ $325 | 77.30 + 11.70 + 17 × 13.88 **[E]** |
| **Projected October invoice (net)** | **≈ $176** (range ≈ $160–195) | gross − $77.30 − $71.81 **[E]** |
| Cost Explorer forecast, October | $101.03 | built from ~7 days of history; understated **[C]** |
| Projected November (no credits) | **≈ $416** (range ≈ $400–450) | 30 × 13.88; GuardDuty paid features start ≈ Nov 7 **[E]** |
| Credits exhausted | ≈ **2026-10-19/20** | 71.81 / 13.88 = 5.2 days **[E]** |

### 2. Pricing methodology

- **Billed rates** (Oct 9–13, region `eu-central-1`) were the primary source: Fargate vCPU $0.04656/h and GB $0.00511/h; NAT $0.052/h and $0.052/GB; ALB $0.027/h + $0.008/LCU-h; public IPv4 $0.005/h; RDS gp3 Multi-AZ $0.274/GB-month; WAF rule $1/month, ACL $5/month, $0.60/M requests.
- **List prices** for options not in the bill were read from the AWS Pricing API (`EU (Frankfurt)`, on-demand): RDS PostgreSQL `db.t3.small` $0.042 single / $0.084 Multi-AZ per hour; `db.t3.medium` $0.084 / $0.168; `db.t3.large` $0.168 / $0.336; `db.t4g.medium` $0.074 / $0.149; `db.m7g.large` $0.200 / $0.401; RDS gp3 $0.137/GB-month single-AZ; ElastiCache Valkey `cache.t4g.micro` $0.0144, `small` $0.0288, `medium` $0.0576 per node-hour; Fargate ARM64 $0.03725/vCPU-h and $0.00409/GB-h.
- Not retrievable: Fargate Spot, Savings Plan/RI discounts, GuardDuty post-trial charges, Compute Optimizer (not opted in), Cost Explorer rightsizing (not opted in). These are excluded or marked.
- Monthly = hourly × 730. Small fixed items (WAF ≈ $14.7, CloudWatch ≈ $4.5, KMS $2.9, Secrets $2.0, other ≈ $3) are carried unchanged between scenarios unless stated.

### 3. Current monthly cost by component (measured, $423)

| Component | $/month | Component | $/month |
|---|---:|---|---:|
| RDS instance (MAZ db.t3.medium) | 122.6 | ALB | 19.9 |
| RDS storage (MAZ gp3 50 GB) | 13.7 | Public IPv4 (5) | 18.2 |
| Fargate API (2 × 1/2) | 82.9 | WAF | 14.7 |
| Fargate worker (0.5/1) | 20.7 | CloudWatch | 4.5 |
| NAT × 2 (+ data ≈ $0.25) | 75.9 | KMS + Secrets + other | 7.9 |
| ElastiCache 2 × small | 42.0 | **Total** | **≈ 423** |

### 4. Scenarios

| | Current | **A — minimum cost, low traffic** | **B — balanced production (recommended)** | **C — high traffic** |
|---|---:|---:|---:|---:|
| API tasks | 2 × 1 vCPU/2 GB | 1 × 0.5/1 | 2 × 0.5/1 (autoscale 2–6) | avg 4 × 1/2 (autoscale 2–6) |
| Worker | 1 × 0.5/1 | 1 × 0.25/1 | 1 × 0.25/1 | 2 × 0.5/1 |
| Fargate total | 103.6 | 32.9 | 53.6 | 207.2 |
| RDS PostgreSQL | MAZ t3.medium 50 GB: 136.3 | **single-AZ** t3.small 50 GB: 37.5 | MAZ t3.medium 50 GB: 136.3 *(B+: MAZ t3.small 75.0)* | MAZ m7g.large 100 GB: 320.1 |
| Valkey | 2 × small: 42.0 | 1 × micro: 10.5 | 2 × micro: 21.0 | 2 × medium: 84.1 |
| NAT | 2: 75.9 | 1: 38.0 | 2: 75.9 | 2: 75.9 + ~500 GB data 26.0 = 101.9 |
| ALB | 19.9 | 19.9 | 19.9 | ≈ 78 (≈ 10 LCU average) |
| Public IPv4 | 18.2 (5) | 14.6 (4) | 18.2 (5) | 18.2 (5) |
| WAF | 14.7 | 14.7 | 14.7 | ≈ 45 (≈ 50 M requests) |
| CloudWatch + KMS + Secrets + other | 12.4 | 10.9 | 12.4 | ≈ 46 |
| **Total** | **≈ 423** | **≈ 179** | **≈ 352** *(B+ with Graviton and t3.small: ≈ 280)* | **≈ 900** |
| Range | ±3 % (measured) | 170–195 | 340–365 *(B+: 265–300)* | 750–1,000 |
| vs current | — | −58 % | **−17 %** *(B+: −34 %)* | +113 % |

Scenario notes:

- **A** is a *price floor for a stack with no paying traffic*, not a production recommendation. It removes API redundancy, DB failover and a second NAT/Redis node. Appropriate for a staging copy or a pre-launch period; unacceptable for live payments/clinical data.
- **B** keeps every availability property of today's design (2 API tasks across AZs, Multi-AZ DB, Redis replica, 2 NATs, WAF, GuardDuty) and trims only measured idle capacity: Redis nodes, API and worker task size. **B+** adds the two changes that need a test first (RDS `db.t3.small` Multi-AZ, −$61.3; Graviton, −$10.6).
- **C** is a planning shape for ~10–50× today's observed peak (sustained ~100 req/s, spikes to ~300 req/s, 100 GB database): it needs the larger RDS class and doubles Valkey memory. At API `max_count = 6` Fargate is $248.7 and the total ≈ $983. Request volume, LCUs and NAT GB are assumptions, not measurements. RDS and ElastiCache sizes are list prices; the *need* for `m7g.large` is **[H]**, not derived from observed load.
- Sizing note: autoscaling means C's average API count is a guess; actual cost tracks load above the floor of 2.

### 5. Optional commitment pricing (not recommended yet)

No Savings Plan or RI has been priced; discounts were not retrievable. Order of magnitude from [Ziyarati-back/infra/docs/COST.md (Part B)](#contents) U9 is −20 to −30 % on the committed compute. Commit only against the *post-B* floor (2 small API tasks + worker + RDS class), after ≥ 60–90 days of stable billing.

### 6. Sensitivity

| Driver | If it changes | Monthly effect |
|---|---|---|
| Real traffic arrives | autoscaling adds API tasks | +$20.7 per 0.5/1 task (B), +$41.4 per 1/2 task (current) |
| Deployments | each rollout runs 2× tasks for minutes | ≈ $0.1–0.2 per rollout |
| GuardDuty trial ends (≈ 2026-11-08) | paid protection plans | **[E]** ≈ +$0.6 at today's CloudTrail/S3 volume; grows with event volume |
| NAT GB | outbound media/AI payloads | +$0.052/GB |
| CloudWatch logs | verbose logging | +$0.50–0.60/GB ingested |
| Pending logging/observability apply | +13 alarms, 14 metric filters, 8 data-protection policies | **[E]** +$2–4 |
| RDS storage autoscale (max 200 GB) | grows, never shrinks | +$0.274/GB-month |

### 7. Confidence

- Current run rate: **high** — five consecutive complete days within ±2 % except 10-13 (+4 %, cause not isolated).
- Scenario B: **high** on arithmetic (billed/list unit rates), **medium** on safety of the 0.5 vCPU API size until the AWS load test is done.
- Scenario A and B+: **medium** (performance not tested at the smaller RDS class).
- Scenario C: **low-medium** (volume assumptions).

---

## Part D: Cost forensics

> **Former file:** `AWS-COST-FORENSICS.md`

Audit date: **2026-10-15**. Account `270370109141`, region `eu-central-1`. Read-only. Companion reports: [Ziyarati-back/infra/docs/COST.md (Part E)](#contents), [Ziyarati-back/infra/docs/COST.md (Part C)](#contents), [Ziyarati-back/infra/docs/INFRASTRUCTURE-AUDITS.md (Part E)](./INFRASTRUCTURE-AUDITS.md).

Labels used throughout: **[C]** confirmed from an AWS API response, **[E]** estimate derived from confirmed figures (arithmetic shown), **[H]** hypothesis, **[U]** not verifiable with the access available.

### 1. Headline

1. **The account has paid $0 net so far, and that is a credit effect, not a low bill.** Usage since the stack went live on 2026-10-08 is **$77.30 gross** through 2026-10-14; **$77.30 of credits** offset all of it (Cost Explorer `RECORD_TYPE` = `Credit`, −$77.2954) **[C]**.
2. **Credits are nearly gone.** The AWS Free Tier API reports `accountPlanRemainingCredits = $71.81` on a `PAID` plan **[C]**. At the measured $13.88/day that is **≈ 5.2 days** of cover, i.e. exhaustion around **2026-10-19/20** **[E]**. Credit expiry dates are not exposed by any API this identity can call **[U]**.
3. **Steady-state gross run rate is ≈ $13.9/day ≈ $420–430/month** **[E]** (average of the five complete days 2026-10-09 → 10-13: $13.88/day; per-day values in §3). From the credit cliff onward this is a real monthly bill.
4. **There is no anomaly.** No orphaned resource, no runaway log/NAT/data-transfer line, no cross-region sprawl. The bill is ~89 % always-on hourly charges for a deliberately highly-available stack, sized for scale that traffic has not reached (§5). It matches the Phase-1 range in [Ziyarati-back/infra/docs/COST.md (Part B)](#contents) ($420–600).

### 2. Billing history (Cost Explorer, USD, UnblendedCost)

| Month | Gross usage | Credits | Net charged | Notes |
|---|---:|---:|---:|---|
| 2025-10 → 2026-07 | 0.00 | 0.00 | 0.00 | no spend recorded **[C]** |
| 2026-08 (partial, from 08-13) | 2.91 | −2.91 | 0.00 | `eu-north-1` t3.micro $1.82, public IPv4 $0.84, gp3 $0.24 **[C]** |
| 2026-09 | 0.67 | −0.67 | 0.00 | `eu-north-1` gp3 volume only **[C]** |
| 2026-10-01 → 10-14 (MTD) | **77.30** | −77.30 | **0.00** | 2026-10-01→10-07: ≈ $0.02/day (the same eu-north-1 volume, gone by 10-06); stack created 2026-10-08 |
| 2026-10 projected | ≈ 325 | ≈ −149 | **≈ 176** | [E] see §6 |

"Latest three complete months" (Jul/Aug/Sep) therefore show essentially nothing; the production stack has **7 days of billing history**. Every conclusion about the production run rate rests on that short window plus unit-price arithmetic, and says so.

**Pre-stack resources (eu-north-1)** were an unrelated test instance and a gp3 volume. The sweep found no EC2, EBS, EIP, NAT, RDS, ALB, ElastiCache, ECS or log groups in `eu-north-1`, `us-east-1/2`, `us-west-2`, `eu-west-1`, `ap-south-1`, `me-central-1`; `me-south-1` could not be queried (endpoint timeout — see Evidence). Daily cost fell to $0 on 2026-10-07 **[C]**.

### 3. Daily gross usage (credits excluded) **[C]**

| Date | USD | | Date | USD |
|---|---:|---|---|---:|
| 10-01 … 10-04 | 0.022 | | 10-11 | 13.72 |
| 10-05 | 0.011 | | 10-12 | 13.77 |
| 10-06 / 10-07 | ~0 | | 10-13 | 14.42 |
| **10-08** (stack created ~13:26 UTC) | 5.60 | | 10-14 | 2.18 *(partial — billing lag)* |
| 10-09 | 13.75 | | **Mean 10-09 → 10-13** | **13.88** |
| 10-10 | 13.74 | | | |

The curve is a flat step: the cost is a function of *what exists*, not of what is used.

### 4. Where the money goes — usage types, 2026-10-09 → 10-13 (5 days) **[C]**, annualised to 730 h **[E]**

| Service / usage type | 5-day USD | Quantity | ≈ $/month | Share |
|---|---:|---|---:|---:|
| RDS Multi-AZ `db.t3.medium` instance | 20.16 | 120 h | 122.6 | 29 % |
| Fargate vCPU-hours | 14.00 | 300.8 h | 85.1 | 20 % |
| NAT Gateway hours (2 NATs) | 12.48 | 240 h | 75.9 | 18 % |
| ElastiCache Valkey `cache.t4g.small` (2 nodes) | 6.91 | 240 h | 42.0 | 10 % |
| ALB hours | 3.24 | 120 h | 19.7 | 5 % |
| Fargate GB-hours | 3.07 | 601.5 GB-h | 18.7 | 4 % |
| Public IPv4 in use (5 addresses) | 3.00 | 600 h | 18.2 | 4 % |
| RDS Multi-AZ gp3 storage (50 GB) | 2.21 | 8.06 GB-mo | 13.7 | 3 % |
| WAF (rules 1.45 + ACL 0.81 + requests 0.17) | 2.43 | — | ≈ 14.7 | 3 % |
| CloudWatch (metrics: Container Insights etc.) | 0.73 | 11.5 metrics | ≈ 4.5 | 1 % |
| KMS keys / Secrets Manager | 0.48 / 0.33 | — | ≈ 2.9 / 2.0 | 1 % |
| NAT data processing | 0.04 | 0.80 GB | ≈ 0.25 | ~0 |
| S3, ECR, CloudTrail, SES, Route 53 | < 0.3 | — | ≈ 3 | 1 % |
| Taxes | 0.00 | — | 0 | — |
| **Total** | **≈ 69.4** | | **≈ 423** | |

By service for 2026-10-01 → 10-14: RDS 24.67, ECS 18.93, EC2-Other (NAT + IPv4) 14.24, ElastiCache 7.72, ELB 3.68, VPC 3.36, WAF 2.69, CloudWatch 0.82, KMS 0.54, Secrets 0.37, Route 53 0.17, S3 0.07, ECR 0.01 **[C]**. 99.7 % of spend is in `eu-central-1`; `global` (Route 53) $0.17.

### 5. Findings per cost driver

Each row: billed amount, evidence, cause (confirmed vs hypothesis), action, saving, confidence. "Previous period" is $0 for every production line because the stack did not exist before 2026-10-08.

#### F-1 RDS Multi-AZ `db.t3.medium` — $136/month (32 %) **[C billed, E monthly]**
- **Resource**: `zt-production-pg`, PostgreSQL 17.9, Multi-AZ (`eu-central-1a`/`b`), gp3 50 GB (3000 IOPS), PI enabled, enhanced monitoring 60 s, 14-day backups, deletion-protected.
- **Evidence (7-day CloudWatch)**: CPU avg 4.74 %, hourly-max peak 52.3 %; `DatabaseConnections` max 14 of 300; FreeableMemory floor 2.98 GB of 4 GB; FreeStorage 49.7 GB; Read/Write IOPS ≤ 14/63; CPU credit balance mean 512, surplus credits max 0.72.
- **Cause [C]**: capacity far above measured demand. The Multi-AZ doubling is a deliberate HA decision (ARCHITECTURE.md), not a mistake.
- **Action**: do **not** change now. After ≥ 14 days of real-traffic metrics, test `db.t3.small` Multi-AZ (list $0.084/h vs $0.168/h) — **−$61.3/month [E]**. `db.t4g.medium` Multi-AZ ($0.149/h) would save only $13.9 and tfvars records it is not orderable in this account.
- **Risk**: 2 GB RAM against `max_connections = 300` and an autoscaling-driven connection budget of up to 220; a Multi-AZ class change is a failover (1–2 min). **Confidence**: medium (needs load test). **Rollback**: modify back to `db.t3.medium` (another failover).
- **Not recommended**: single-AZ (−$68.2/month) — removes automatic failover for a payment/clinical system.

#### F-2 Fargate API 2 × (1 vCPU / 2 GB) — $82.9/month **[C billed, E monthly]**
- **Evidence**: service CPU avg 0.66 % (hourly max 63.6 % — the one-minute spikes at 19:56/23:56 on 10-14 are task start-up), memory avg 7.1 % (Container Insights: 146 MB average, 266 MB max of 2048 MB). Observed ALB traffic averages 0.56 req/s, peak 4.6 req/s; p95 target response 0.03 s.
- **Cause [C]**: `terraform.tfvars` sizes one full Node core per task "because the API is CPU-bound per k6" (≈ 220 req/s per core, SCALING-ROADMAP) and floors at 2 tasks for two-AZ availability. Capacity is ~50× current peak.
- **Action**: 0.5 vCPU / 1 GB → **−$41.4/month [E]**; keep `min_count = 2`. 0.25 vCPU / 0.5 GB would save $62.2 but leaves no start-up headroom and is not recommended.
- **Risk**: start-up CPU spikes (≈ 60 % of 1 vCPU) will take longer; ALB `healthCheckGracePeriod` is 120 s. **Confidence**: high on direction, medium on exact size. **Rollback**: Terraform variable revert, rolling deploy (circuit breaker enabled).

#### F-3 NAT Gateways × 2 — $75.9/month hours + $18.2 IPv4 share **[C]**
- **Evidence**: `nat-013a9506edc2a1b00` (`zt-production-nat-1`) and `zt-production-nat-0`; 240 NAT-hours per 5 days; bytes processed 0.80 GB in 5 days → data charge ≈ $0.04.
- **Cause [C]**: one NAT per AZ pair by design (`nat_gateway_count = 2`). The cost is purely hourly; the data volume is negligible.
- **Action (optional)**: `nat_gateway_count = 1` → **−$38.0/month** (+ $3.65 for the released IPv4) **[E]**. Trade-off: egress for the other AZ (OpenAI, Meta, Tap, SES, ECR API) depends on a single AZ's NAT.
- **Not recommended**: interface endpoints (+~$175/month at the verified $0.01/endpoint-AZ-h shape, COST-MODEL §6) or public-IP Fargate tasks — both cost more or weaken the private-subnet posture.

#### F-4 ElastiCache Valkey 2 × `cache.t4g.small` — $42.0/month **[C billed]**
- **Evidence**: `zt-production-valkey` replication group (-001 in `eu-central-1a`, -002 in `1c`), Multi-AZ + automatic failover. DatabaseMemoryUsagePercentage max 2.73 % (~37 MB of ~1.37 GB), EngineCPU max 1.43 %, Evictions 0, connections max 328.
- **Action**: 2 × `cache.t4g.micro` ($0.0144/h, verified list) keeps HA → **−$21.0/month [E]**. A single micro would save $31.5 but loses failover.
- **Risk**: micro has ~0.5 GB and a lower network baseline; BullMQ runs `noeviction`, so memory headroom matters if retention grows. Peak NetworkBytesIn ≈ 52 KB/s is far below baseline. **Confidence**: high. **Rollback**: modify node type back (brief failover).

#### F-5 Fargate worker 1 × (0.5 vCPU / 1 GB) — $20.7/month **[C billed]**
- **Evidence**: CPU avg 3.15 %, memory avg 17 % (max 281 MB of 1024 MB); hourly-max CPU 100 % occurs once (start-up).
- **Action**: 0.25 vCPU / 1 GB → **−$8.5/month [E]** (0.25/0.5 GB saves $10.4 but leaves 281 MB peak in 512 MB). Graviton (ARM64) saves a further ~20 % of Fargate list price (vCPU $0.03725 vs $0.04656) — see optimization plan.

#### F-6 Structural fixed charges — ALB $19.7, IPv4 $18.2, WAF ≈ $14.7, KMS/Secrets ≈ $4.9, CloudWatch ≈ $4.5 **[C billed]**
- No action recommended. WAF is in `count` mode (observation only) and costs the same in block mode. Dropping the third ALB AZ would save one IPv4 ($3.65) for a 3-AZ → 2-AZ resilience loss — not worth it.

#### F-7 Items that are **not** cost drivers (verified)
- Data transfer: `DataTransfer-Regional-Bytes` 3.4 GB → $0.03; internet egress negligible.
- CloudWatch Logs: 10 groups, largest 29.5 MB (WAF), Container Insights 26.5 MB, API 5.2 MB; retention 7–30 days **[C]**. Log ingestion is not material today.
- EBS/snapshots: 0 volumes, 0 manual snapshots; 7 automated RDS snapshots (free ≤ DB size).
- S3: uploads 6.2 MB, ALB logs 43.9 MB, CloudTrail 28.2 MB, flow logs 7.6 MB.
- ECR: 17 images, lifecycle policy present (30 images / untagged 7 d).
- Interface VPC endpoints: **none** (only the free S3 gateway endpoint).
- Default VPC `vpc-06113002e589d2e36` (172.31.0.0/16) exists and is empty (no cost; hygiene item).
- Taxes: $0; no support plan or marketplace charges.

### 6. Projected month end (2026-10-31) **[E]**

| Item | USD |
|---|---:|
| Gross usage through 10-13 (complete days) + 10-14 partial | 77.30 |
| Remainder of 10-14 (13.88 − 2.18) | 11.70 |
| 10-15 → 10-31, 17 days × 13.88 | 235.96 |
| **Projected gross October** | **≈ 325** |
| Credits applied to date | −77.30 |
| Credits remaining (Free Tier API) | −71.81 |
| **Projected net October invoice** | **≈ 176** (± ~15) |

Cost Explorer's own forecast is **$101.03** for October **[C]**; it is built from ~7 days of history and is lower than the arithmetic above. Treat $176 as the planning number. **November (no credits, 30 days): ≈ $416 gross = ≈ $416 net** unless more credits are granted.

### 7. Cost controls in place and their gaps **[C]**

| Control | State | Gap |
|---|---|---|
| Budget `zt-production-monthly` | $650/month; alerts at 80 % **actual** ($520) and 100 % **forecast** | Budget includes credits, so *actual* stays $0 until the credits end. At $420–430/month the 80 % alert ($520) **never fires**; only the forecast alert would. The limit is ~55 % above the current run rate. Budget e-mail recipient type is `EMAIL`; address not read (see Evidence). |
| Cost Anomaly Detection | monitor `zt-production-services` (SERVICE), daily digest, $20 threshold, `alerts@ziyaratech.com` CONFIRMED | Absolute $20 threshold is above the whole daily bill ($13.9) — it can only catch a >2× day. |
| SNS alert topics | `zt-production-alerts` and `-infra-events` have **one** confirmed e-mail subscriber: `mohamedhalemm40@gmail.com` | Terraform expects `alerts@ziyaratech.com`; `terraform plan` shows those subscriptions as "will be created". `zt-production-alerts-external` (us-east-1, Route 53 health-check alarm) has **no subscribers** — the external health alarm notifies nobody. |
| CloudWatch alarms | 52 alarms, 50 OK, 2 in ALARM | The 2 are autoscaling `AlarmLow` target-tracking alarms (expected when load < target). |
| Cost allocation tags | `Project`, `Environment`, `Component` on resources | Cost Explorer tag grouping not verified. |

### 8. Unresolved questions

1. When do the remaining $71.81 of credits expire, and are more coming? **[U]** (Billing console only.)
2. Is the 0.56 req/s average real tenant traffic? A 5-minute-window sample of ALB access logs (3,944 requests) was 70 % HTTP→HTTPS 301s and 17 % 404 from one automated client, Route 53 health checks (312) and internet scanners; no evidence of clinic traffic **[C for the sample, U for the whole week]**.
3. GuardDuty was enabled 2026-10-08 with many protection plans (CloudTrail, DNS, flow logs, S3 data events, EKS audit, EBS malware, RDS login, others). Usage is $0 during the 30-day trial; **the charge starts ≈ 2026-11-07** and its size cannot be read yet. COST-MODEL estimates $5–25 **[H]**.
4. RDS and Fargate commitment pricing for this account was not queried (no baseline yet).

---

## Part E: Optimization plan

> **Former file:** `AWS-COST-OPTIMIZATION-PLAN.md`

Audit date: **2026-10-15**. **Proposal only — nothing in this plan has been applied.** Each change goes through the existing reviewed Terraform workflow ([TERRAFORM.md](TERRAFORM.md)) and needs your approval first. Savings are against the measured run rate of **$13.88/day ≈ $423/month** gross ([Ziyarati-back/infra/docs/COST.md (Part D)](#contents)). Prices are AWS list prices read from the Pricing API for `EU (Frankfurt)` on 2026-10-15 or unit rates derived from the October bill; savings are **[E]** estimates, not guarantees.

Related: [Ziyarati-back/infra/docs/COST.md (Part C)](#contents), [Ziyarati-back/infra/docs/SCALING.md (Part C)](./SCALING.md), [Ziyarati-back/infra/docs/COST.md (Part B)](#contents), [Ziyarati-back/infra/docs/SCALING.md (Part B)](./SCALING.md).

### Status update — 2026-10-15 (phase 2)

Details and evidence: [Ziyarati-back/infra/docs/COST.md (Part F)](#contents), [Ziyarati-back/infra/docs/COST.md (Part G)](#contents). **Nothing below has been applied to AWS.**

| ID | Item | State | Saving /mo |
|---|---|---|---:|
| OPT-00b/c | gross-usage budget, anomaly $5, alert routing | **Committed + merged** (`f847b5c`, PR #18); unapplied | control |
| OPT-01 | Valkey → `cache.t4g.micro` | **Committed + merged**; unapplied (applies in maintenance window) | −21.0 |
| OPT-02 | API → 0.5 vCPU/1 GB | **Committed + merged**; unapplied; reaches tasks on next CI deploy | −41.4 |
| OPT-03 | Worker → 0.25 vCPU/1 GB | **Committed + merged**; unapplied; next CI deploy | −8.5 |
| OPT-04a | RDS `db.t3.medium` → `db.t4g.medium` (Multi-AZ kept) | **Prepared, committed locally** (`ed5220e`, branch `infra/cost-optimization-phase2`); unapplied | −13.9 |
| OPT-04b | RDS `db.t3.small` / `db.t4g.small` | **Conditional** — test plan in RDS review §5; no Terraform prepared | −61.3 / −68.6 (vs today) |
| OPT-05 | Graviton ECS | **Not ready** — CI builds single-arch; ARM64 saves $10.6 at current sizes | −10.6 |
| OPT-06 | NAT 2 → 1 | **Decision pending** — −$41.5 net; availability trade-off | −41.6 |
| OPT-07 | Savings Plan / RI | Wait for 60–90 days of baseline | — |

Corrections to this document's original text (below): the tfvars note that `db.t4g.medium` was not orderable is superseded by the current `DescribeOrderableDBInstanceOptions` result; the "$38.0 (+$3.65 IPv4)" NAT saving is $41.6 in total; GuardDuty post-trial cost is ≈ $0.6/month (measured usage), not "unknown".

### 0. The time-critical item (not a saving)

**Credits end in ≈ 5 days.** $71.81 remain at ≈ $13.9/day gross; from about 2026-10-19/20 every dollar is billed. Before then:

| ID | Action | Effort | Risk |
|---|---|---|---|
| OPT-00a | Decide funding of ≈ $420/month and confirm the payment method on the account; check credit expiry in the Billing console | 15 min | none |
| OPT-00b | Re-base alerts: add a budget on **gross usage excluding credits** at ≈ $450 with 50/80/100 % actual + forecast alerts; lower the anomaly threshold from $20 to ≈ $5/day absolute | 30 min | none |
| OPT-00c | Subscribe `alerts@ziyaratech.com` (the Terraform value) and at least one human to the SNS alert topics (`zt-production-alerts-external` in us-east-1 was removed 2026-10-15) | 15 min | none |

OPT-00b/c are Terraform-managed (`monthly_budget_usd`, `alert_emails`); they can be done through the same PR path as the remaining logging changes.

### 1. Prioritized backlog

Ranked by (savings × confidence) / (risk × effort). "Production impact" is during the change.

| Rank | ID | Change | Saves /mo **[E]** | Confidence | Effort | Risk | Production impact |
|---:|---|---|---:|---|---|---|---|
| 1 | OPT-01 | ElastiCache: 2 × `cache.t4g.small` → 2 × `cache.t4g.micro` (keeps replica + failover) | **$21.0** | High | 30 min | Low | one primary failover (seconds) per node change |
| 2 | OPT-02 | API task 1 vCPU/2 GB → 0.5 vCPU/1 GB, keep `min_count = 2` | **$41.4** | Med-High | 1 h + validation | Low-Med | rolling deploy, no downtime (min healthy 100 %, circuit breaker) |
| 3 | OPT-03 | Worker task 0.5 vCPU/1 GB → 0.25 vCPU/1 GB | **$8.5** | High | 30 min | Low | worker restart; jobs are at-least-once |
| 4 | OPT-04 | RDS `db.t3.medium` → `db.t3.small` Multi-AZ, **after** a 14-day real-traffic baseline and a connection/memory test | **$61.3** | Medium | 1 day | Med | Multi-AZ failover ≈ 1–2 min |
| 5 | OPT-05 | Graviton (ARM64) for API + worker (needs multi-arch image and bcrypt/native-module test) | **$10.6** at B sizes ($20.7 at today's sizes) | Medium | 1–2 days | Med | image/CI change |
| 6 | OPT-06 | NAT Gateways 2 → 1 | **$38.0** (+$3.65 IPv4) | High (cost) | 30 min | Med | egress for one AZ routes cross-AZ; single-AZ egress SPOF |
| 7 | OPT-07 | Commitments (Compute Savings Plan for Fargate; RDS Reserved Instance) | **after baseline** | — | — | Commitment | none |

Order of execution: OPT-00 → OPT-01 → OPT-03 → OPT-02 (after one AWS load test, AS-1 in the autoscaling review) → observe 14 days → OPT-04/05 → decide OPT-06/07 with traffic data.

#### Detail

**OPT-01 — Redis micro nodes.** Evidence: memory 2.73 % max (~37 MB), engine CPU 1.43 % max, evictions 0, connections max 328, network in max ≈ 52 KB/s. Dependencies: alarms `redis-memory-*`/`redis-cpu-*` thresholds are percentages and rescale automatically; `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC` must stay true. Verification: `DatabaseMemoryUsagePercentage` < 30 %, no `Evictions`, BullMQ queue depth normal, WS adapter reconnects. Rollback: `node_type = cache.t4g.small` and apply (another failover). Note the RDS-style "burstable credits" exist on t4g: watch `CPUCreditBalance`.

**OPT-02 — API 0.5 vCPU / 1 GB.** Evidence: CPU avg 0.66 %, memory 266 MB max; API is single-threaded (`API_CLUSTER_WORKERS = 1`) so a 0.5 vCPU task still delivers ~half a core (~110 req/s at the documented per-core rate) against a 4.6 req/s observed peak. Autoscaling target (60 %) continues to work and reaches 6 tasks = 3 vCPU. Verification: deploy to production under the existing circuit breaker, then watch start-up time, p95 `TargetResponseTime`, and `RunningTaskCount`; run the AS-1 load test before/after. Dependencies: task memory must stay above the V8 heap limit; check any `--max-old-space-size` in the image **[U]**. Rollback: revert Terraform variable, redeploy.

**OPT-03 — Worker 0.25 vCPU / 1 GB.** Evidence: CPU 3 % avg, memory 281 MB max. Keep 1 GB: 0.25 vCPU/0.5 GB leaves ≈ 55 % memory at peak for only $1.9 extra saving. Risk: heavy campaign batches; autoscaling max 3 still applies.

**OPT-04 — RDS `db.t3.small` Multi-AZ.** Evidence of headroom: CPU avg 4.7 %, connections 14 of 300, 3 GB freeable of 4 GB. Concerns that need a test, not an assumption: (a) `max_connections = 300` and the Terraform connection budget (≤ 240) were sized for the 4 GB class; 2 GB RAM cannot safely hold 220 PG backends under a scale-out; (b) shared_buffers derives from RAM; (c) burst credits: t3.small earns fewer credits/hour. If the test fails, the fallback is `db.t4g.medium` Multi-AZ (−$13.9/mo; tfvars records it was not orderable here — re-test). Verification: `pg_stat_activity`, `FreeableMemory` floor > 600 MB at load, `CPUCreditBalance` stable. Do **not** reduce storage: gp3 volumes cannot shrink in place; at $13.7/mo it is not worth a migration.

**OPT-05 — Graviton.** Fargate ARM64 is $0.03725/vCPU-h and $0.00409/GB-h vs x86 $0.04656 and $0.00511 (≈ −20 %). Requires: multi-arch image (buildx), CI change, `bcrypt`/native modules rebuilt for arm64, a staging smoke test (SCALING-ROADMAP U8). Not available for the migrate task until the same image is multi-arch.

**OPT-06 — one NAT.** Real saving is mostly hourly ($38.0). Data-processing is $0.25/month today. Counter-risk: NAT in one AZ failing blocks egress for all tasks (Tap webhook callbacks are inbound via ALB, but outbound Tap/OpenAI/Meta/SES API calls and ECR API pulls go through NAT). Take this only if the business accepts a single-AZ egress dependency; otherwise leave. Never replace with interface endpoints at this traffic (≈ +$175/mo).

**OPT-07 — commitments.** Do not buy until ≥ 60–90 days of steady billing exist and OPT-02/04 have settled. A Compute Savings Plan applies to Fargate; RDS needs a Reserved Instance for the final class. Both are 1-year commitments; discounts for this account were not queried.

### 2. Things deliberately **not** recommended

| Idea | Why not |
|---|---|
| Single-AZ RDS (−$68/mo) | removes automatic failover for payment/clinical data; recovery from backup is hours, not minutes |
| `min_count = 1` for the API | one task = no AZ resilience and deploys have no spare capacity during rollout (min healthy 100 %) |
| Fargate Spot for API/worker | interruptions during deploy/rollback or jobs in flight; Spot price was not retrievable from the Pricing API in this session **[U]** |
| Dropping WAF / GuardDuty / CloudTrail / flow logs | security controls; WAF ≈ $14.7, GuardDuty is $0 until ≈ 2026-11-07 then unknown |
| Disabling Container Insights (≈ −$4.5/mo) | removes the only per-service CPU/memory history used in this audit and by the S-02/S-03 alarms |
| Cutting RDS backup retention below 14 days | storage ≤ DB size is free; no saving |
| Shrinking RDS storage | not supported in place |

### 3. Verification and rollback summary

| Change | Verify | Rollback |
|---|---|---|
| OPT-01 | memory %, evictions, queue depth, WS reconnect, no `LOADING` errors | revert `node_type`, apply |
| OPT-02/03 | `RunningTaskCount`, CPU/memory, p95 latency, 5xx, deployment circuit breaker | revert variables, redeploy (or ecs-deploy rollback with previous image tag) |
| OPT-04 | connections, memory floor, CPU credits, slow-query log, failover time | modify class back; restore from the pre-change snapshot as last resort |
| OPT-05 | smoke tests on arm64 in staging, login/bcrypt, upload, WhatsApp webhook | flip `cpu_architecture` back |
| OPT-06 | outbound calls from both AZs, NAT `ErrorPortAllocation` alarm | `nat_gateway_count = 2` |

Every step: take a manual RDS snapshot and note the current task-definition revisions first; change one thing at a time; wait one full billing-day before the next.

---

## Part F: Optimization results and status

> **Former file:** `AWS-COST-OPTIMIZATION-RESULTS.md`

Updated **2026-10-15**. Account `270370109141`, `eu-central-1`. **No Terraform apply, deployment or AWS modification was performed in either phase.** Related: [plan](#contents), [estimate](#contents), [RDS review](#contents), [forensics](#contents), [evidence](./INFRASTRUCTURE-AUDITS.md).

### 1. Where each change stands

| Change | Commit | Git state | Applied to AWS? | Saving /mo **[E]** |
|---|---|---|---|---:|
| Valkey `cache.t4g.small` → `micro`, 2 nodes + failover kept | `f847b5c` | merged to `master` (PR #18, `5536f60`) | **No** — live node type still `cache.t4g.small` | −21.0 |
| API task 1 vCPU/2 GB → 0.5 vCPU/1 GB (min 2 / max 6) | `f847b5c` | merged | **No** — live revision `:15` is 1024/2048 | −41.4 |
| Worker task 0.5 vCPU/1 GB → 0.25 vCPU/1 GB | `f847b5c` | merged | **No** — live revision `:13` is 512/1024 | −8.5 |
| Gross-usage budget ($450, 50/80/100 % actual + forecast), anomaly $5, SNS recipients | `f847b5c` | merged | **No** — live budget still $650 incl. credits; one SNS subscriber | 0 (control) |
| **Subtotal already committed** | | | | **−70.9** |
| RDS `db.t3.medium` → `db.t4g.medium`, Multi-AZ kept | `ed5220e` | branch `infra/cost-optimization-phase2`, **local only (not pushed)** | **No** | −13.9 |
| **Subtotal prepared in this phase** | | | | **−13.9** |

Live state was re-read on 2026-10-15 after the merge: ECS API `:15` 1024/2048, worker `:13` 512/1024, RDS `db.t3.medium` available Multi-AZ, Valkey `cache.t4g.small` (2 members), budget `650.0` with credits included **[C]**. A merge to `master` triggers only the read-only plan job; `deploy-aws.yml` ignores `infra/**`.

### 2. Decisions still open (not committed anywhere)

| ID | Option | Saving /mo **[E]** | Decision | Why it is not prepared |
|---|---|---:|---|---|
| OPT-04b | RDS `db.t3.small`/`db.t4g.small` Multi-AZ | −61.3 / −54.8 more than `t4g.medium` (−68.6 vs today) | **Conditionally recommended** | No real-traffic baseline; 2 GiB cannot hold the 220–300 connection ceiling; exact test plan in the RDS review §5 |
| OPT-05 | ECS API + worker to ARM64 (Graviton) | −10.6 at the reduced sizes (−20.7 at the old sizes) | **Not ready** | Pipeline builds single-arch x86; see §4 |
| OPT-06 | NAT gateways 2 → 1 | −41.6 gross (−41.5 net of cross-AZ) | **Pending your decision** | Availability trade-off; see §5 |

### 3. Revised expected monthly cost, before credits

| State | $/month | Notes |
|---|---:|---|
| Measured today (2026-10-09 → 10-13 mean $13.88/day × 30.4) | **423** | billed rates, `eu-central-1` |
| After the merged PR is applied and CI deploys the new task sizes | **352** | −70.9 (committed) |
| + `db.t4g.medium` applied | **338** | −13.9 (prepared) — **the expected cost once everything committed or prepared is applied** |
| + NAT 2 → 1 (if approved) | 297 | −41.6 |
| + Graviton ECS (if approved and validated) | 286 | −10.6 |
| + RDS small class instead of `t4g.medium` (only after passing tests) | 231 | −54.8 |

The first three rows are the expected result of work that exists in git; the last three are alternatives that need a decision and, for RDS/Graviton, validation first. They are never added into the committed totals above. Credits ($71.81 remaining) are separate: they only defer the invoice until about 2026-10-19/20.

### 4. Graviton / ARM64 — evaluation

| Check | Result |
|---|---|
| Rates (Pricing API, Frankfurt, Fargate) | ARM64 **$0.03725**/vCPU-h and **$0.00409**/GB-h vs x86 **$0.04656** and **$0.00511** → −20 % **[C]** |
| Saving at the committed sizes | API 2 × (0.5 vCPU/1 GB): $41.4 → $33.2 (−8.2); worker (0.25/1): $12.2 → $9.8 (−2.4); **−10.6 total** **[E]** |
| `bcrypt` 6.0.0 | `prebuilds/linux-arm64/bcrypt.musl.node` is shipped in the package **[C, file listing]**; not executed on arm64 |
| Other native modules | none found in `package.json` dependencies besides `bcrypt` (`pdfkit` is JS) **[C]** |
| Docker base | `node:24.16.0-alpine3.22` (multi-arch upstream); `Dockerfile` comment states arm64-musl "is NOT verified yet — keep ECS tasks on X86_64" |
| CI | `deploy-aws.yml` runs `docker build` on `ubuntu-latest` (x86) and pushes one tag; scan gate and `verify-deployed-image.sh` compare a **single** image digest; no `buildx`/QEMU/arm runner |
| Terraform | `cpu_architecture` is one variable shared by api, worker and migrate task definitions; flipping it while the registry image is x86 makes every task fail with `exec format error` until an arm64 image is deployed |
| Local verification | not possible without pulling the arm64 base image (not pulled; ask-first) |

**Decision: not implemented.** The pipeline cannot produce or verify a multi-arch image today, and a mismatched flip would stall every deploy until the circuit breaker rolls back. Validation plan if you want it: (1) add a `buildx` multi-arch (or arm64) job and make the digest verifiers manifest-list aware; (2) run `docker run --platform linux/arm64 … node -e "require('bcrypt')"` plus the unit and e2e suites under arm64; (3) deploy to one canary: a temporary additional API service on ARM64 behind a second target group at weight 5 %, 24 h, compare p95/5xx/CPU; (4) flip `cpu_architecture` only after the registry holds a manifest list with both platforms; rollback = flip back and redeploy the same tag. Effort ≈ 1–2 days for −$10.6/month; low priority.

### 5. NAT gateways — evaluation

| Fact | Value |
|---|---|
| Gateways | `nat-0d979127a0219d730` (eu-central-1c, serves app subnets in `c` and `b`), `nat-013a9506edc2a1b00` (eu-central-1a, serves the app subnet in `a`) **[C]** |
| Current task placement | API in `b` and `c`, worker in `c` — **nothing runs in `a` today**, so that gateway is currently unused though billed **[C]** (ECS AZ rebalancing may place tasks there on scale-out) |
| Hourly rate (billed) | $0.052/h → $37.96/month each; EIP $0.005/h → $3.65/month |
| Data processed | 0.80 GB in 5 days ≈ 4.9 GB/month → ≈ $0.25; unchanged by gateway count |
| Cross-AZ transfer if only one gateway | ≈ $0.01/GB each way on the share that crosses; ≈ $0.05–0.10/month |
| **Net saving** | **≈ $41.5/month** (the earlier "$34" figure does not match billed rates) |
| Dependents on outbound NAT | ECR API/DKR (layers use the free S3 gateway endpoint), CloudWatch Logs, Secrets Manager, SQS, SES API, OpenAI, Meta/WhatsApp Graph, Tap, Resend/other tenant integrations **[C by env/secret names and module]** |

Failure behaviour with one gateway (AZ-`c`, the survivor): an AZ-`c` outage removes **all** outbound access — new tasks cannot start (Secrets Manager, ECR), AI, WhatsApp sends, Tap calls and SES stop; inbound traffic via the ALB still reaches running tasks in `a`/`b`, and awslogs runs non-blocking. With today's two gateways an AZ-`c` outage still strands AZ-`b` (it routes through `c`), so the present topology already has a partial dependency. **Decision pending**: take it only if a regional-outage-class egress dependency is acceptable for a payment/clinical workload; a middle path is moving the AZ-`b` route table to the AZ-`a` gateway (no cost change, true per-AZ independence) before deciding on removal.

### 6. Other opportunities examined

| Item | Finding |
|---|---|
| GuardDuty post-trial charge | free trial has **24 days** left (to ≈ 2026-11-08); 7-day usage valued at $0.13 (CloudTrail $0.119, S3 logs $0.013) → **≈ $0.6/month** at today's volume — replaces the earlier $5–25 hypothesis **[C/E]** |
| WAF | 9 rules (3 managed + 6 rate-based) ≈ $14.7/month, count mode; keep |
| CloudWatch | metrics ≈ $4.5, alarms 52 (+13 pending IaC) ≈ $1–3; Container Insights kept |
| Secrets Manager | 5 secrets; `bootstrap-super-admin-password` is a leftover candidate (−$0.40, hygiene) |
| ALB 3-AZ / IPv4 | −$3.65 per dropped AZ; not worth resilience loss |
| Interface endpoints | none; adding them would cost more than the NAT at 4.9 GB/month |
| Commitments (Savings Plan / RI) | not purchased; wait 60–90 days of stable billing |
| Storage/backups/logs | at floor; no savings without weakening controls |

### 7. Verification

| Check | Result |
|---|---|
| `terraform fmt -check -recursive` | pass |
| `terraform validate` (production root) | pass |
| `terraform test` modules `rds` 3/3, `platform` 19/19 (this phase); `account-baseline` 3/3, `elasticache` 3/3, `ecs` 6/6 (phase 1) | pass |
| `terraform plan -lock=false` on `infra/cost-optimization-phase2` | exit 0, **`53 to add, 8 to change, 3 to destroy`** — baseline from merged `master` is `53/7/3`; the one added change is `aws_db_instance.this` `instance_class` in place; the 3 "destroy" are task-definition replacements that already existed in the baseline plan |
| Replacement / destructive review | no RDS replacement, no ElastiCache replacement, no security-group or KMS change; budget/anomaly/SNS changes are in place |
| IaC security scan (Trivy), SCP and production-gate tests | **not run locally** (Docker image pull not performed); they run in CI on the PR |
| Commit hygiene | `ed5220e` contains only `terraform.tfvars` (one setting); lock files and test artefacts reverted |

### 8. What still needs your explicit approval

1. **Applying anything**: the merged PR and `ed5220e` are all unapplied. The apply (manual `workflow_dispatch`, `infra-production` reviewers) will include the **entire** pending plan — 53 additions of logging/observability IaC, SNS subscriptions, the budget change, the Valkey node change (maintenance window Fri 01:00–02:00 UTC), the RDS class change (Fri 00:00–01:00 UTC, one failover) and three task-definition replacements. Review the full plan before dispatching.
2. **A CI deploy** (`deploy-aws.yml`) to push the new 0.5 / 0.25 vCPU task sizes into running services.
3. **Pushing** `infra/cost-optimization-phase2` and opening its PR.
4. Whether to attempt RDS `db.t3.small`/`db.t4g.small` (needs the clone test bed and approval to create a temporary instance), Graviton (CI work) or the single NAT.
5. Supervised AWS load test (AS-1) before relying on the 0.5 vCPU API size.

### 9. Blockers and unknowns

- No real tenant traffic baseline; DB, API and NAT sizing is measured on an idle system.
- The 2026-10-08 "not orderable" note for `db.t4g.medium` conflicts with today's API listing; the first apply will settle it (fails safely).
- Credit expiry date unknown; invoice starts about 2026-10-19/20 regardless.
- `alerts@ziyaratech.com` will receive SNS confirmation mails once applied; the mailbox must be monitored.

---

## Part G: RDS right-sizing review

> **Former file:** `AWS-RDS-RIGHT-SIZING-REVIEW.md`

Review date: **2026-10-15**. Account `270370109141`, `eu-central-1`. Read-only analysis; **nothing was applied or modified in AWS**. Related: [Ziyarati-back/infra/docs/COST.md (Part D)](#contents) F-1, [Ziyarati-back/infra/docs/COST.md (Part E)](#contents) OPT-04, [Ziyarati-back/infra/docs/COST.md (Part F)](#contents). Labels: **[C]** confirmed from AWS output, **[E]** estimate derived from confirmed figures, **[U]** unverified.

### 1. Decision

| Change | Classification | One-line reason |
|---|---|---|
| `db.t3.medium` → **`db.t3.small`** (Multi-AZ kept) | **2 — Conditionally recommended. Not prepared in Terraform.** | The database is idle today, but that proves nothing about peak: there has been no real tenant traffic on this stack, no peak DB CPU/memory measurement exists on any instance class, and the 2 GiB class cannot hold the connection ceiling the platform is designed to reach (220 budgeted, 300 configured). |
| `db.t3.medium` → **`db.t4g.medium`** (Multi-AZ kept) | **1 — Safe to prepare. Prepared and committed (`ed5220e`), not applied.** | Same 2 vCPU / 4 GiB / credit model, so none of the memory or CPU concerns above apply; Graviton is 11 % cheaper. This is the original architecture's class. |
| Storage 50 GB gp3 + autoscaling to 200 GB | **Unchanged** | gp3 cannot be shrunk in place; $13.7/month; autoscaling is a safety net, not a cost. |

Nothing here weakens Multi-AZ, deletion protection, 14-day backups, KMS encryption, forced TLS, Performance Insights, enhanced monitoring or log exports.

### 2. Evidence — current instance (7 days, 1-minute resolution unless noted)

Instance: PostgreSQL **17.9**, `db.t3.medium` (2 vCPU, 4 GiB), Multi-AZ (`eu-central-1a`/`b`), gp3 50 GB / 3000 IOPS, `max_connections = 300` (user override), `shared_preload_libraries = pg_stat_statements`, parameter group `zt-production-pg17`, maintenance window Fri 00:00–01:00 UTC, backups 22:00–23:00 UTC **[C]**.

| Metric | Result | Source |
|---|---|---|
| CPU utilization | mean 4.72 %, p99 7.32 %, **max 52.3 %** (one minute, 2026-10-08 17:31 +03, the initial data load) | CloudWatch, 9,123 points |
| DB load (Performance Insights AAS, 6 days) | average **0.001**, max day 0.002; all CPU wait | `pi get-resource-metrics` |
| Database connections | mean 4.4, p99 10, **max 14** (2026-10-09 15:48 +03) | CloudWatch |
| FreeableMemory | min **2.77 GiB** of 3.86 GiB total; mean 2.83 | CloudWatch |
| Swap | max 0.5 MiB | CloudWatch |
| CPU credits | balance min 0 (launch), mean 516, 576 = cap; surplus credits charged 0 | CloudWatch |
| IOPS | read max 14, write max 63 (initial load) | CloudWatch |
| Latency | read max 4 ms, write max 97 ms (p99 38 ms) | CloudWatch |
| Disk queue depth | max 0.17 | CloudWatch |
| Storage | 49.7 GB free of 50; WAL 2.1 GiB | CloudWatch |
| Enhanced Monitoring (at the 14-connection sample) | total 3,863 MB; free 111–132 MB; cached 2.9 GB; **active 1.78 GB**; RDS agent processes 502 MB; OS processes 211 MB; each client backend ≈ 31 MB RSS (an upper bound — RSS includes shared pages touched) | `RDSOSMetrics` |

Application-side limits **[C]** (task definitions, tfvars): API pool 10 per process × `API_CLUSTER_WORKERS=1`, worker pool 10, autoscaling API 2–6 and worker 1–3; Terraform's plan-time check `6×2×(10+2) + 3×2×(10+1) + 10 = 220 ≤ 240 (80 % of 300)`. Observed use: 14.

Repo load-test evidence (local lab, **not RDS**): one API process peaks at ~223 req/s with ~4.4 DB queries per request (≈ 1,000 queries/s); under writes the booking transaction holds a pool connection across ~15–20 round trips, so connections, not CPU, fill first (`tests/load/reports/FINAL_REPORT.md`). No report records PostgreSQL CPU or memory at that load.

### 3. Why the evidence is not enough to approve `db.t3.small`

1. **No real-traffic baseline.** The 2026-10-14 access-log sample was ~70 % redirects, health checks and scanners from one automated client **[C]**; there is no week of tenant traffic, no reminder/campaign burst, no end-of-month report, no AI batch. Low averages on an unused system say nothing about peaks (the ask: do not infer safety from a short or bot-heavy sample).
2. **Memory headroom does not scale down linearly.** A 2 GiB host keeps roughly the same fixed overhead (RDS agent + OS ≈ 0.71 GB measured) but shared_buffers halves (RAM/4 by the parameter formula). **[E]** For `db.t3.small`: ≈ 1.9 GB usable − 0.71 GB fixed − ≈ 0.4 GB shared_buffers ≈ **0.8 GB** left for client backends and page cache. At 8–31 MB per backend that is **≈ 25–100 connections** before the cache is squeezed to nothing and memory pressure/OOM appears. The current design permits 220 (budget) to 300 (parameter).
3. **`max_connections = 300` is above AWS's own default for the class.** The engine default is `DBInstanceClassMemory/9531392`; for a 2 GiB class that is ≈ 170–190 **[E]**. Running 300 on `t3.small` is only safe if the connection count never approaches it, which autoscaling to 6 API tasks plus rolling deploys (2× tasks) can do.
4. **Working set not measured.** Active memory is already 1.78 GiB on the 4 GiB host; part is reclaimable cache and part shared_buffers, and the split was not obtainable. The database is tiny today (≈ 0.3 GB on disk **[E]**), but production data migration volume and growth are **[U]**.
5. **Burst credits are the same on both classes** (both 20 % baseline per vCPU, 24 credits/h, cap 576), so CPU credit behavior is not the differentiator — but with half the RAM, cache misses turn into more IO and more CPU, and a credit-throttled `t3` under a booking burst is the failure the roadmap's S-08 card warns about. Today's balance (576) means this is untested, not disproven.
6. **Failover and rollback are fine, which is why this is "conditional", not "not recommended".** The change is an in-place `instance_class` modify (no replacement), rollback is the same operation in reverse, and PITR/snapshots exist.

### 4. Mechanics of any class change **[C from Terraform plan + provider docs]**

- `aws_db_instance.this` → `~ instance_class` in place; **no replacement, no destroy** (verified with `terraform plan` on branch `infra/cost-optimization-phase2`: `Plan: 53 to add, 8 to change, 3 to destroy`, the three destroys being the pre-existing task-definition replacements).
- `apply_immediately = false` → applied in the next maintenance window (Fri 00:00–01:00 UTC); Multi-AZ upgrades the standby, fails over, then upgrades the old primary. Expect one interruption of roughly 60–120 s **[E, AWS-documented range]**; the app reconnects (TLS, pool retries).
- Parameter group family unchanged (`postgres17`); `max_connections` is `pending-reboot` and unaffected by the modify.
- Storage, KMS key, backups, deletion protection, PI, enhanced monitoring, log exports: untouched by the plan.
- Rollback: set the class back and apply (another failover, same window or immediate), or restore from the pre-change manual snapshot / PITR as last resort.

### 5. Validation plan (required before approving `db.t3.small`, or `db.t4g.small` at $0.074/h)

Prerequisites: (a) ≥ 14 days of real tenant traffic on this stack, **or** an agreed synthetic profile; (b) a manual RDS snapshot; (c) approval to create one temporary single-AZ clone (≈ $0.04/h + ≈ $0.2/day storage, deleted afterwards).

**Test bed.** Restore the latest snapshot to a temporary `db.t3.small` (single-AZ) in the same private data subnets with the same parameter group and security group. Drive it from inside the VPC with a one-off Fargate task (the `zt-production-psql` task already carries the official postgres image, which includes `pgbench`) and with the repo's k6 scenarios pointed at an API task configured to the clone via a temporary task definition.

| # | Test | Duration | Load |
|---|---|---|---|
| T1 | Baseline on the **current** `db.t3.medium` clone, same scripts | 30 min | production-like mix at 1× peak measured in prerequisite (a); booking-write mix at 50 it/s |
| T2 | Same on `db.t3.small` | 30 min each | 0.5×, 1×, 2× measured peak, then booking write storm 50 → 110 it/s |
| T3 | Connection ramp | 15 min | open 50 → 100 → 150 → 220 concurrent sessions (matches the Terraform ceiling) holding each for 5 min, plus 20-way parallel report queries |
| T4 | Soak | 2 h | 1× peak, to drain/replenish CPU credits |
| T5 | Maintenance contention | 20 min | `VACUUM (ANALYZE)` and a `pg_dump` of the largest tables during T2's 1× load |
| T6 | Failover rehearsal | one run | `reboot --force-failover` on a Multi-AZ staging copy under 1× load |

**Pass criteria (all must hold on `db.t3.small`; thresholds are the evidence for the decision):**

| Metric | Threshold |
|---|---|
| `FreeableMemory` | minimum ≥ **400 MiB** during T2/T3 (the existing `critical-rds-freeable-memory` alarm is 256 MB) |
| `SwapUsage` | < **100 MiB** and not growing |
| Postgres log | zero `out of memory`, `terminated by signal 9`, `could not fork new process` |
| `CPUUtilization` | 1-min p95 < **60 %**, max < **85 %** at 1× peak |
| `CPUCreditBalance` | never < **100** across T4; `CPUSurplusCreditsCharged` = 0 |
| `DBLoad` (AAS) | p95 < **1.0** (2 vCPU) |
| `DatabaseConnections` | the ceiling used in production must be ≤ the highest count that passed T3 with the memory criteria met — **this sets `max_connections`** (expect ≈ 150–170) and the autoscaling/pool budget |
| Latency | DB-bound endpoint p95 within **+20 %** of T1; `ReadLatency` p99 < 5 ms, `WriteLatency` p99 < 20 ms |
| Errors | 0 5xx, 0 `timeout exceeded when trying to connect`, 0 deadlocks attributable to pool starvation |
| Failover (T6) | interruption ≤ **120 s**, app recovers with no manual action, no task restarts |

Fail = any threshold missed → keep `db.t4g.medium` (a larger class costs more than today's, so there is nothing further to test).

**If it passes**, the production change is two lines in `terraform.tfvars` (`db.instance_class = "db.t4g.small"` or `"db.t3.small"`, and `db.max_connections` to the value proven by T3), plus lowering API `max_count`/pool sizes only if the Terraform connection-budget check demands it. Apply in the Friday 00:00–01:00 UTC window; watch `FreeableMemory`, connections and p95 latency for 72 h; keep the pre-change snapshot until then.

### 6. Savings, with the two paths kept separate

| Path | Multi-AZ instance $/mo | + 50 GB MAZ gp3 | Total | vs today ($136.3) | Status |
|---|---:|---:|---:|---:|---|
| Today `db.t3.medium` | 122.6 | 13.7 | 136.3 | — | live |
| `db.t4g.medium` | 108.8 | 13.7 | 122.5 | **−13.9** | committed `ed5220e`, not applied |
| `db.t3.small` | 61.3 | 13.7 | 75.0 | −61.3 | conditional (this review) |
| `db.t4g.small` | 54.0 | 13.7 | 67.7 | −68.6 | conditional (same tests) |

Rates: Pricing API `EU (Frankfurt)` on-demand PostgreSQL Multi-AZ per hour — t3.medium $0.168, t4g.medium $0.149, t3.small $0.084, t4g.small $0.074; × 730 h. gp3 Multi-AZ $0.274/GB-month (billed). Savings are list-price estimates; Savings Plans/RIs do not apply to this comparison.

### 7. Open facts that would change the decision

- Real tenant traffic profile and peak concurrent connections (**[U]**; first measurable after DNS cutover).
- `SHOW shared_buffers`, `pg_stat_database.blks_read/blks_hit` and database size on the production instance (need a DB session; not available to this read-only audit).
- Whether `db.t4g.medium` is orderable for this specific account: the API lists it, the 2026-10-08 note said otherwise; the modify call fails fast and harmlessly if not.
