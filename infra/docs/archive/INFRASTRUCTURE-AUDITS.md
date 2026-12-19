# Infrastructure audits and reviews

| | |
|---|---|
| **Last revised** | 2026-10-15 (consolidation); sources dated 2026-09-24 … 2026-10-15 |
| **Documentation status** | Consolidated. Part A is current-state and verification; later parts are preserved dated documents. |
| **Scope** | The four infrastructure-level audits of the platform: pre-migration state, Well-Architected design review, live AWS audit, and the evidence/reproduction record. |

## Contents

- [Part A: Current state and verification](#part-a-current-state-and-verification)
  - [A.1 The four documents and what each one is](#a1-the-four-documents-and-what-each-one-is)
  - [A.2 Where the verdicts stand](#a2-where-the-verdicts-stand)
  - [A.3 Open items](#a3-open-items)
  - [A.4 Source documents merged into this file](#a4-source-documents-merged-into-this-file)
- [Part B: Current-state audit (pre-migration, 2026-09-24)](#part-b-current-state-audit-pre-migration-2026-09-24)
  - [1. What runs today](#1-what-runs-today)
  - [2. External dependency map](#2-external-dependency-map)
  - [3. Webhook inventory](#3-webhook-inventory)
  - [4. Queue state is DB-authoritative (this decides the Redis migration)](#4-queue-state-is-db-authoritative-this-decides-the-redis-migration)
  - [5. Findings that shape the AWS design](#5-findings-that-shape-the-aws-design)
  - [6. Missing measurements (and how to get them)](#6-missing-measurements-and-how-to-get-them)
- [Part C: Well-Architected review (2026-10-05)](#part-c-well-architected-review-2026-10-05)
  - [0. Verdict first](#0-verdict-first)
  - [1. Scorecard (50.7)](#1-scorecard-507)
  - [2. Findings matrix (50.8 / 50.9)](#2-findings-matrix-508--509)
  - [3. Cost (50.5)](#3-cost-505)
  - [4. Trade-off review (50.10)](#4-trade-off-review-5010)
  - [5. Terraform review (50.11) — dangerous-pattern sweep](#5-terraform-review-5011--dangerous-pattern-sweep)
  - [6. Accepted risks (50.13) — first three months](#6-accepted-risks-5013--first-three-months)
  - [7. Application / infrastructure boundary (50.12)](#7-application--infrastructure-boundary-5012)
  - [8. Fixes applied and verification (50.14 — second review)](#8-fixes-applied-and-verification-5014--second-review)
  - [9. Required final gate (50.13)](#9-required-final-gate-5013)
- [Part D: Live AWS infrastructure audit (2026-10-15)](#part-d-live-aws-infrastructure-audit-2026-10-15)
  - [1. What runs where](#1-what-runs-where)
  - [2. Deployed resources and Terraform mapping](#2-deployed-resources-and-terraform-mapping)
  - [3. Configuration drift **[C]**](#3-configuration-drift-c)
  - [4. CI/CD review](#4-cicd-review)
  - [5. Security and reliability observations (relevant to cost work)](#5-security-and-reliability-observations-relevant-to-cost-work)
- [Part E: Audit evidence and reproduction (2026-10-15)](#part-e-audit-evidence-and-reproduction-2026-10-15)
  - [1. Scope and identity](#1-scope-and-identity)
  - [2. Commands executed (all read-only)](#2-commands-executed-all-read-only)
  - [3. Key evidence values](#3-key-evidence-values)
  - [4. Traffic sample](#4-traffic-sample)
  - [5. Access limitations (what prevents definitive conclusions)](#5-access-limitations-what-prevents-definitive-conclusions)
  - [6. Terraform plan details](#6-terraform-plan-details)
  - [7. Validation of the audit itself](#7-validation-of-the-audit-itself)

---


## Part A: Current state and verification

> Authored in the 2026-10-15 consolidation. Parts B–E are four different audits made at different times; they are
> kept whole because each carries distinct evidence. Where Part A and a later part disagree, **Part A wins**.

### A.1 The four documents and what each one is

| Part | Date | What it audits | Evidence basis |
|---|---|---|---|
| B — Current-state audit | 2026-09-24 | The **pre-migration** system (Railway, R2, Resend) at `Ziyarati-back@90a0ba7` | Code and config reading |
| C — Well-Architected review | 2026-10-05 | The **designed** AWS stack (Terraform, workflows, scripts) | `terraform fmt/validate`, mocked `terraform test`, Trivy; **nothing applied** at that time |
| D — AWS infrastructure audit | 2026-10-15 | The **live** account `<account-id>`, `eu-central-1` | Read-only AWS API + `terraform plan` |
| E — Audit evidence | 2026-10-15 | How to reproduce every finding in D and the cost/autoscaling reports | Commands, windows, identity |

### A.2 Where the verdicts stand

- **Part C verdict: NOT PRODUCTION READY** (0 Critical, 1 High open: REL-03 region-loss RPO decision D-1). It was
  written **before** the stack went live (2026-10-08); the stack nevertheless runs production traffic path.
  Conditions it named for flipping the verdict — D-1/D-2/D-3 decided, a real staging apply, the live checklist
  (§8.3), one timed restore drill — are **not recorded as done** anywhere in this set: **Pending / Not Verified**.
- **Part D (live)** found: no console-created resources outside Terraform; configuration drift of
  `Plan: 50 to add, 4 to change, 3 to destroy` (committed observability IaC never applied; 3 task-definition
  replacements); alerts SNS topics subscribed to a personal mailbox instead of `alerts@ziyaratech.com`; the
  us-east-1 `zt-production-alerts-external` topic has no subscribers; AWS Backup plans 0; no cross-region DR copy;
  no interface VPC endpoints; not in an AWS Organization (org guardrails not applicable yet).
- Fixed since Part C was written (verified present in the tree, not in the live account): app throttler IP
  keying (`TRUST_PROXY_HOPS = "1"` fixed in the platform module), structured logs with redaction
  ([`Ziyarati-back/LOGGING.md`](../../../docs/archive/logging/LOGGING.md)).

### A.3 Open items

| Item | Status |
|---|---|
| Apply committed IaC (50 additions) — see [COST.md](./COST.md) A.4 | **Pending** |
| Fix alert routing (SNS subscriptions, us-east-1 topic) | **Pending** |
| Restore drill; first measured RTO/RPO | **Pending** (all RTO/RPO are design targets) |
| Staging environment | **Pending** |
| Live checklist from Part C §8.3 | **Not Verified** |

### A.4 Source documents merged into this file


| Former file (`infra/docs/`) | Now |
|---|---|
| `CURRENT-STATE-AUDIT.md` | [Part B](#part-b-current-state-audit-pre-migration-2026-09-24) |
| `WELL-ARCHITECTED-REVIEW.md` | [Part C](#part-c-well-architected-review-2026-10-05) |
| `AWS-INFRASTRUCTURE-AUDIT.md` | [Part D](#part-d-live-aws-infrastructure-audit-2026-10-15) |
| `AWS-AUDIT-EVIDENCE.md` | [Part E](#part-e-audit-evidence-and-reproduction-2026-10-15) |


---

## Part B: Current-state audit (pre-migration, 2026-09-24)

> **Former file:** `CURRENT-STATE-AUDIT.md`

**Date:** 2026-09-24 · **Scope:** `Ziyarati-back` @ `90a0ba7` (clean tree), `Ziyarati-font` config
**Method:** read the code and the deployment configuration. Where earlier audits
disagreed with the code, the code won. Every claim below cites a path.

---

### 1. What runs today

| Layer | Today | Evidence |
|---|---|---|
| Frontend | Next.js on Vercel, `https://www.ziyaratech.com` | `Ziyarati-font/next.config.ts` |
| REST path | Browser → **Vercel rewrite** `/api/:path*` → `BACKEND_ORIGIN` | `next.config.ts:46-54` |
| WebSocket path | Browser → **directly** to `NEXT_PUBLIC_WS_URL` (rewrites cannot proxy `Upgrade`) | `next.config.ts:28-45` |
| Backend | One Docker image, two long-running roots on Railway: API (`dist/src/main.js`) and worker (`dist/src/worker.js`); a third one-shot root `migrate.js` | `Dockerfile`, `DEPLOYMENT.md §1` |
| Database | Railway PostgreSQL, needs extensions `vector`, `btree_gist`, `pg_trgm`; 185 migrations | `src/migrations/*` |
| Queue/cache | Railway Redis; BullMQ (≈30 queue names, 21 processors), Socket.IO Redis adapter, Redis-backed throttler, rate limiter, locks, cache | `src/queue/*`, `src/worker/processors/*` |
| Object storage | Cloudflare R2 through **AWS SDK v3** `S3Client` with a custom endpoint | `src/modules/storage/storage.service.ts` |
| Email | Resend over HTTPS, behind an `EmailProvider` interface; **0 emails ever delivered** (domain unverified at Resend) | `src/modules/email/providers/*`, memory of the 2026-09 incident |
| DNS | Nameservers are Vercel DNS | 2026-09 email incident notes |
| CI | GitHub Actions: only the AI-audit suite (`.github/workflows/ai-audit.yml`); **no build/deploy pipeline** — Railway builds from GitHub | `.github/workflows/` |

#### 1.1 Things already production-ready (the migration must not break them)

- **Image:** multi-stage Dockerfile, non-root `node`, `tini` PID 1, `TZ=UTC`, liveness `HEALTHCHECK`.
- **Graceful shutdown** on both roots (`app.close()` → BullMQ drain). The clustered API waits up to 25 s. The platform must give **≥30 s** of stop grace.
- **Migrations** run under a Postgres advisory lock from every root, plus an explicit `migrate.js run` command (`src/config/run-migrations-with-lock.ts`).
- **Fail-fast env validation** in production (`src/config/env.validation.ts`): the DB needs a TLS CA (`DB_SSL_CA`/`DB_SSL_CA_CERT`, `rejectUnauthorized:true`), synchronize is refused, the Meta config is all-or-nothing, Moyasar is required unless `noop`, and the email sender is validated.
- **Redis profiles** (`src/queue/redis.config.ts`): `rediss://` + AUTH parsed from the URL; `reconnectOnError` on `READONLY` (failover-aware); a separate fail-fast profile for KV, rate-limiter and cache. It already names ElastiCache as a target.
- **Redis safety audit at boot:** the app refuses to boot unless `maxmemory-policy=noeviction` and `maxmemory>0`, **or** `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC=true` (for managed Redis where `CONFIG GET` is blocked — ElastiCache blocks it).
- **Horizontal-scale readiness:**
  - Socket.IO `RedisIoAdapter`
  - Redis Lua presence
  - the payment idempotency `UNIQUE`
  - the outbox relay uses `FOR UPDATE SKIP LOCKED` (`src/worker/outbox-relay.service.ts:107`)
  - repeatable jobs dedupe by repeat key
  - the `notifications.reap` sweep takes a distributed lock
  - `API_CLUSTER_WORKERS` (in-task Node cluster) is built and validated but off.
- **SSRF guard for tenant-configured outbound URLs** blocks all of `169.254.0.0/16`, which covers the ECS task-credentials endpoint `169.254.170.2`. It DNS-resolves and pins the target (`src/modules/platform/webhook-url-guard.ts`, `integration-platform/providers/integration-url-guard.ts`). **This matters more on AWS than on Railway.**
- **Tenant isolation in storage:** keys are `<tenantId>/<docType>/<uuid>.<ext>`, and every read/delete calls `assertKeyBelongsToTenant` (`storage.service.ts:141`).
- **Readiness probe** uses a *dedicated* pg client, so it doesn't queue behind a saturated pool. It returns `busy`/`degraded` with HTTP 200 and 503 on DB/Redis down (`src/health/health.controller.ts`).

---

### 2. External dependency map

| Dependency | What it does | Modules | Sync/async | On failure | Retries | Idempotency | Sensitive data | Private networking? | AWS replacement | Code change? |
|---|---|---|---|---|---|---|---|---|---|---|
| **PostgreSQL** | System of record for everything, including queue-authoritative rows (outbox, notifications, email_logs, webhook events) | all | sync | **Total outage** — the only dependency whose loss takes the app down | pool `connectionTimeoutMillis`, `statement_timeout` 30 s API / 120 s worker | DB constraints (`appointments_no_overlap` gist EXCLUDE, payment `UNIQUE`) | **Yes — PHI, PII, financial** | **Yes** | **RDS for PostgreSQL** | No (URL + CA bundle only) |
| **Redis** | BullMQ state, Socket.IO fan-out, throttler, rate limiters, locks, cache | queue, ai-realtime, auth, throttler | sync (short) + async | API keeps serving (throttler degrades to local), **readiness 503s**, jobs pause; state is DB-recoverable (§4) | ioredis reconnect/backoff | BullMQ job ids; DB claims | job payloads contain ids, some PII (emails) | **Yes** | **ElastiCache for Valkey** (cluster mode *disabled*) | No (URL only) |
| **Cloudflare R2** | Private tenant documents, WhatsApp media, AI attachments, report exports, avatars | storage + 14 consumers | sync (upload through API), presigned GET for downloads | Upload/download 500, rest of the app unaffected | SDK default | random UUID keys | **Yes — clinical documents** | Preferable | **S3** (private, SSE-KMS) | **Small:** endpoint/credentials become optional, IAM role |
| **Resend** | Transactional + campaign email | email, notifications, campaigns | **async via `email` queue on the worker** | Job fails → `email_logs=FAILED`; permanent errors → `UnrecoverableError` | BullMQ backoff | `Idempotency-Key` header + `email_logs` claim | recipient addresses, names, links with tokens | No | **SES v2 API** | **Yes:** new provider adapter + bounce/complaint consumer |
| **Meta WhatsApp Cloud API** | Outbound messages, inbound webhooks, media | whatsapp, notifications, campaigns | outbound async (queues); inbound webhook → persisted → queued | Outbound jobs retry; inbound persisted then retried | BullMQ + DLQ `whatsapp.dlq` | webhook `idempotency_key`; message ids | **Yes — patient conversations** | No (public SaaS) | none — stays external, egress via NAT | No |
| **OpenAI** (+ optional Anthropic/Azure keys) | AI chat (**inline in the API over WebSocket**, not queued), embeddings, batch jobs | ai, ai-orchestrator, ai-memory | chat sync-streamed; batch/embeddings async | Circuit breaker (`AI_CIRCUIT_BREAKER_*`) → user-visible error; rest of the app unaffected | `OPENAI_PROVIDER_MAX_RETRIES`, timeout `OPENAI_REQUEST_TIMEOUT_MS` | tool-call idempotency index `uq_ai_tool_call_idem` | **Yes — prompts may contain patient text** | No | none — egress via NAT | No |
| **Moyasar** | Payments + recurring billing | payments, subscription-billing | sync create + async webhook + reconcile sweep | See reliability audit REL-002/005 (go-live gate) | reconcile job `payments.reconcile` | event-id dedupe + `UNIQUE` | card tokens (never PAN), amounts | No | none | No |
| **Tenant integration endpoints** | Outbound webhooks and generic REST integrations configured by tenants | integration-platform, workflow | async (`webhooks.deliver`) | Retry → DLQ `webhooks.dlq` | configurable | delivery rows | tenant-chosen payloads | **Must never reach private ranges** | none | No (SSRF guard already correct) |
| **Vercel** | Frontend + REST reverse proxy | — | — | frontend outage | — | — | cookies transit it | — | **kept** | env vars only |

**Egress is unavoidable:** OpenAI, Meta and Moyasar are internet SaaS endpoints, so the private subnets need a NAT gateway regardless of which AWS services get VPC endpoints.

---

### 3. Webhook inventory

| Webhook | Route | Authentication | Replay / idempotency | Processing | Gaps |
|---|---|---|---|---|---|
| Meta WhatsApp | `POST /api/v1/whatsapp/webhooks/events` (+ `GET` verify handshake) | HMAC-SHA256 `X-Hub-Signature-256` over raw body with `META_APP_SECRET`; fail-closed | `idempotency_key` on the persisted `whatsapp_webhooks` row | **Async**: persist → `whatsapp-webhook` queue → worker; media in its own queue | none found |
| Moyasar | `POST /api/v1/payments/webhooks/moyasar` | Shared-secret compare (`x-moyasar-token` or body `secret_token`) — Moyasar's scheme, not an HMAC | event-id dedupe + DB `UNIQUE` | **Sync** update of the payment row | REL-002/005 (reliability audit): ambiguous-outcome and in-memory side effects — **payments go-live gate, not an infra issue** |
| Resend bounce/complaint | `POST /api/v1/public/email/webhooks/resend` | HMAC `x-resend-signature: sha256=<hex>` | forward-only state + `ON CONFLICT DO NOTHING` | Sync, small | **Real Resend signs with Svix** (`svix-*` headers); this verifier implements a different scheme, so it was very likely never able to accept a real Resend event. Irrelevant after SES (replaced by an SQS consumer, §SES) |
| Integration inbound | `integration-platform/inbound/*` | per-endpoint secret | persisted events | async `integration.inbound` queue | none found |

---

### 4. Queue state is DB-authoritative (this decides the Redis migration)

Checked because a fresh Redis at cutover could silently drop future reminders:

- **Reminders:** a `SCHEDULED` notification row is the source of truth. `notifications.reap` runs every minute under a lock and re-queues every `SCHEDULED` row with `scheduled_at <= now()` (`notifications.processor.ts:81`, `reapAndRequeue`). A lost delayed job is re-driven at most ~1 minute late.
- **Reminder creation:** written to `outbox_jobs` in the booking transaction (`appointment.service.ts:621`); stuck `PUBLISHING` rows are recovered by the relay.
- **Email:** `email_logs` claim row; `FAILED` rows are re-claimable.
- **Inbound WhatsApp:** persisted rows, `processed=false` retryable.
- **Repeatable jobs:** re-registered by `ScheduleRegistrarService` on every worker boot.

**Consequence:** Redis can be **drained and replaced**. Its contents don't need migrating (see `Ziyarati-back/infra/runbooks/railway-to-aws-migration.md (Part B)`).

---

### 5. Findings that shape the AWS design

| # | Finding | Evidence | Consequence |
|---|---|---|---|
| F-1 | **The global throttler buckets all users together behind any proxy.** `default` = 300 req/min keyed on `req.ip` per route handler; `trust proxy` is deliberately unset, so `req.ip` is the proxy's address (Railway edge today, ALB node tomorrow; REST additionally arrives from Vercel egress IPs). | `app.module.ts:130`, `security-headers.ts:43`, `marketplace-throttler.guard.ts` comment | **This is the first platform-wide ceiling, and infrastructure cannot raise it.** It already exists on Railway. Tracked as scaling trigger S-01 with an application fix, not changed here (it's a security-sensitive decision owned by spec 009). |
| F-2 | WAF IP rate limiting on the ALB would see Vercel egress IPs for REST. | traffic path §1 | WAF rate rules must key on the forwarded client IP, or be scoped to direct-to-ALB paths (see `SECURITY.md §WAF`). |
| F-3 | The production WebSocket fails today because the API is on `*.up.railway.app`, cross-site from the app. | `project_prod_ws_cookie_topology` | **The AWS move fixes it for free:** `api.ziyaratech.com` + `COOKIE_DOMAIN=.ziyaratech.com`. |
| F-4 | With >1 API task, the Socket.IO **polling** fallback needs session affinity (websocket-only is forced only when `API_CLUSTER_WORKERS>1`). | `redis-io.adapter.ts`, frontend `transports:['websocket','polling']` | ALB target-group **stickiness ON**. |
| F-5 | Liveness vs readiness: readiness 503s on a Redis-only outage (REL-020). | `health.controller.ts` | **ALB health check → liveness** `/api/v1/health`. Using readiness would make ECS kill every API task during a Redis blip. |
| F-6 | **No deploy pipeline**, no image registry. | `.github/workflows` | Build GitHub OIDC → ECR → ECS. |
| F-7 | DB TLS is mandatory with CA validation; there is no escape hatch. | `database-ssl.ts` | Bake the **RDS CA bundle** into the image and set `DB_SSL_CA=/app/certs/rds-global-bundle.pem`. |
| F-8 | The Nest console logger emits ANSI colour codes unless `NO_COLOR` is set; logs are plain text, not JSON. | Nest `ConsoleLogger` | Set `NO_COLOR=1`. Phase 1 metric filters match text patterns (`✗ failed job=`). JSON logging is Phase 2. |
| F-9 | `QueueMonitor` logs `failedReason` verbatim; provider error strings can contain recipient addresses. | `queue-monitor.service.ts:69` | 30-day log retention, KMS-encrypted log groups, restricted read. Scrubbing is a Phase 2 app task. |
| F-10 | Prometheus `/metrics` exists (queue depth, db pool, HTTP histogram, heartbeats) but nothing scrapes it on AWS. | `metrics.service.ts` | Phase 1 uses AWS-native + log metrics. Phase 2 adds a CloudWatch agent sidecar to scrape it → queue-depth autoscaling. |
| F-11 | **Postgres query logging can leak PHI** through bind parameters. | RDS `log_min_duration_statement` logs the `DETAIL: parameters:` line | Parameter group sets `log_parameter_max_length=0`. |
| F-12 | The Dockerfile comment says `bcryptjs` / pure JS, but the code now uses native `bcrypt@6` (prebuilt for linux-x64 musl, verified 2026-09-04). **ARM64 musl prebuilds are unverified.** | `package.json`, P1.2 notes | Phase 1 uses **X86_64 Fargate**; Graviton is a Phase 2 cost task after an arm64 build test. |
| F-13 | Railway Postgres/Redis **versions are not recorded anywhere** in the repo. | — | Migration pre-check: `SELECT version()` and `INFO server`. RDS major ≥ source major. |
| F-14 | R2 bucket CORS/lifecycle settings live in the Cloudflare dashboard and aren't visible in code. | — | Migration pre-check: export R2 CORS and replicate only if presigned URLs are fetched cross-origin. |

### 6. Missing measurements (and how to get them)

| Missing | Why it matters | How to obtain |
|---|---|---|
| Real traffic (req/s peak, p95) | API task count, WAF thresholds | Railway metrics now; ALB `RequestCount` after cutover |
| DB size, growth/month, `pg_stat_statements` top queries | instance class, storage, IOPS | `SELECT pg_database_size(current_database())`, `pg_stat_statements` on Railway |
| Redis `used_memory` peak, ops/s | node size | `INFO memory`, `INFO stats` via `railway ssh` |
| Email volume/month | SES quota request | `SELECT date_trunc('month',created_at), count(*) FROM email_logs GROUP BY 1` |
| Upload volume and bytes | S3 cost, lifecycle | `rclone size r2:<bucket>` |
| Current Railway CPU/RAM per service | Fargate sizing | Railway dashboard |

Until these exist, the Phase 1 sizing is based on the k6 load-test results (single process: CPU-bound, ~220 req/s peak on one core; pool demand ≤5 connections at 100 it/s).

---

## Part C: Well-Architected review (2026-10-05)

> **Former file:** `WELL-ARCHITECTED-REVIEW.md`

Review date 2026-10-05. Scope: every file under `infra/terraform` (bootstrap, 16 modules, `platform` composition, staging/production roots), `.github/workflows/{terraform,deploy-aws}.yml`, `infra/scripts/ecs-deploy.sh`, the `Dockerfile`, and `infra/docs`. References: the six AWS Well-Architected pillars and the SaaS Lens (tenant isolation, noisy-neighbour, tiering). Pricing statements carry the assumptions in [Ziyarati-back/infra/docs/COST.md (Part B)](./COST.md).

> **Evidence boundary.** Nothing here has been planned or applied against a real AWS account (no credentials exist on this machine). "Verified" below means: `terraform fmt`/`validate`, mocked-provider `terraform test`, a `trivy config` scan, and code reading. Anything that needs a live account is marked **UNVERIFIED**, never passed.

### 0. Verdict first

| | |
|---|---|
| **Final decision** | **NOT PRODUCTION READY** (see §9) |
| Critical findings | **0** |
| High findings still open | **1** — REL-03 (region-loss RPO, decision D-1: needs your decision, deliberately not made in code). SEC-02 is fixed in the backend (follow-up below); SEC-01 and SEC-03 are fixed (SEC-01 leaves a Medium residual) |
| Fixed in this pass (Terraform/CI) | 11 findings (SEC-01 partially), each asserted by a mocked `terraform test`, a scan, or both (§8) |
| What flips it | D-1/D-2/D-3 decided (or D-1 acceptance signed), SEC-02's Vercel follow-up done or consciously deferred, one real staging apply + the live checklist in §8.3 green, one restore drill timed |

The infrastructure design is better than the average first Terraform: security groups chain by reference, the data tier has **no default route**, every data store is KMS-encrypted and private, secrets never enter state or images (except the Valkey token, SEC-09), the plan fails if autoscaling could exhaust Postgres connections, OIDC replaces keys, and the ALB check is deliberately liveness-only. The findings are gaps around that design, not defects in it.

---

### 1. Scorecard (50.7)

Scale: 0 not addressed · 1 weak · 2 partial · 3 acceptable · 4 strong · 5 production-grade. Integers only; a pillar is capped by its worst open High.

| Pillar | Before fixes | After fixes | Major strengths | Major weaknesses | Critical | Recommended improvements | Phase / priority |
|---|---|---|---|---|---|---|---|
| Operational Excellence | 2 | **3** | Everything in code; env roots are thin; OIDC deploy; rollback runbook; liveness/readiness split; alarm catalogue mapped to a scaling doc | failovers/rollbacks were silent; apply approved before the plan was visible; one placeholder mailbox, no paging; nothing has run on a real account | none | real on-call mailbox now; paging + queue-depth metric in Phase 2 | NOW / P2 |
| Security | 3 | **3** (SEC-02 fixed in code but not live-verified, so not raised) | private data tier, SG chaining, KMS everywhere, Block Public Access + TLS-only + account-deny on S3, task roles without wildcard actions, ops role split from deploy role, WAF with webhook carve-outs | app throttler keys on a shared proxy IP (High, app-side); no secret rotation; plan role was over-trusted; no object-read audit | none | spec 009 throttler; rotation runbook | NOW / P2 |
| Reliability | 3 | **3** | Multi-AZ RDS + Valkey + ECS from day one (deliberate, region-specific), circuit breaker + rollback check for both services, DLQ on SES feedback, reapers re-drive Redis loss from Postgres, deletion protection + final snapshot | every RTO/RPO is a design target, none measured; region loss = unbounded RPO until D-1; SES sandbox | none | decide D-1; run the restore drill | NOW |
| Performance Efficiency | 3 | **3** | API and worker are separate services scaling independently; plan-time DB connection budget; S3 gateway endpoint; presigned downloads; sized from k6 not guesses | shared throttler ceiling (SEC-02); worker scales on CPU not queue depth; x86 only | none | queue-depth autoscaling (P2, U4) | P2 |
| Cost Optimization | 4 | **4** | no interface endpoints, no Aurora/Fargate-Spot guesses, ALB logs 30 d, ECR lifecycle, budgets + anomaly detection, cost tags | prices unverified for `me-central-1`; budget will alarm early; staging scale-to-zero is only a claim | none | verify with the pricing calculator; first real bill | NOW |
| Sustainability | 3 | **3** | right-sized tasks, autoscaling with a 300 s scale-in cooldown, bounded log/flow/ALB/ECR retention, multi-stage slim image | staging runs 24×7; worker never idles (needed for reminders) | none | scheduled staging scale-down | OPTIONAL |
| **Overall (mean)** | **3.0** | **3.2** | | | | | |

The overall score does **not** mean "ready": the open D-1 decision and the unrun-on-AWS state hold the decision at *not ready* regardless of the mean.

---

### 2. Findings matrix (50.8 / 50.9)

Severity: Critical / High / Medium / Low / Info. Phase: **FIX NOW**, **FIX IN PHASE 2**, **FIX IN PHASE 3**, **OPTIONAL**, **ACCEPTED RISK**. "Status" is after this pass. Resource = Terraform address (file) — only findings supported by the actual code are listed; one candidate from the first draft (an undocumented task-definition rollout gap) was **dropped** because `DEPLOYMENT.md` already documents it, and one (a third NAT) was **downgraded to an accepted risk** after reading `ARCHITECTURE.md`.

#### 2.1 Security

| ID | Finding | Pillar | Sev | AWS resource | Current behaviour | Risk | Recommended fix | Phase | Status | $ | App change? | TF change? |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| SEC-01 | WAF rate rules key on the **first** `X-Forwarded-For` entry | Security | High → **Medium residual** | `aws_wafv2_web_acl.this` rules `rate-auth`, `rate-public`, `rate-global-forwarded` (`modules/waf/main.tf`) | A client calling `api.<domain>` directly controls that value (ALB appends, WAF reads first); omitting it = `NO_MATCH` = never counted. The only source-IP rule is count-only | `/auth/*` credential stuffing from one source is not rate-limited at the edge | **Done:** new `rate-auth-source-ip` (IP-keyed, follows `waf_mode`, default 1500/5 min). **Not closed:** origin verification (secret header injected by the Vercel rewrite and required by a WAF rule) — needs a Vercel + app change | FIX NOW (done) / residual P2 | Partially fixed | ≈ $1 | Residual: yes | Yes (done) |
| SEC-02 | App throttler keyed on `req.ip`; `trust proxy` unset, so behind the ALB `req.ip` was the load balancer's own address for EVERY caller | Security | High → **fixed (backend); Vercel follow-up open** | none (app: `src/main.ts`, `src/common/throttler`, `src/config/trust-proxy.ts`) | One platform-wide 300/min/route bucket | One abuser exhausts a route for everyone | **Done:** `TRUST_PROXY_HOPS` (0|1, a hop COUNT, never `true`) makes Express trust exactly the ALB; ALB `xff_header_processing_mode = "append"` is pinned in Terraform so the last X-Forwarded-For entry is AWS-written and unforgeable; Terraform sets `TRUST_PROXY_HOPS=1`. Direct callers (WS, Meta/Tap/SES webhooks, API keys) now get their real address. Browser REST through the Vercel rewrite is keyed on Vercel's egress address — honest, unspoofable, **not per-user**. Per-user is available only behind an opt-in proof: `EDGE_PROXY_TOKEN` + `X-ZT-Edge-Token` (constant-time compare, requires hops=1, falls back on any doubt). No limit values changed; 009's auth limiters never used an address and are untouched | FIX NOW (done) | Fixed in backend / per-user needs Vercel step | 0 | Done | Yes (done) |
| SEC-03 | `tf-plan` role trusted `repo:*` (any ref), carried `ReadOnlyAccess` (= every object and log read) and state write; PR-supplied Terraform runs under it | Security | High | `aws_iam_role.tf_plan` (`bootstrap/main.tf`) | A PR could read patient-document objects and application logs, and write state | Data exfiltration / state tampering from an unreviewed PR | **Done:** trust = `pull_request` + `refs/heads/master`; state **read-only** (plans use `-lock=false`); explicit deny on `s3:GetObject` outside the state bucket and on log content reads | FIX NOW | Fixed | 0 | No | Yes (done) |
| SEC-04 | No account-level S3 Block Public Access, EBS default encryption, IAM password policy | Security | Medium | `modules/account-baseline` | Per-bucket protection only | A future bucket/volume/IAM user is unprotected by default | **Done:** `hardening.tf` | FIX NOW | Fixed | 0 | No | Yes (done) |
| SEC-05 | No audit trail of **reads** of patient documents | Security | Medium | `aws_cloudtrail.this` (management events only) | Only the app log says who fetched a document | Cannot answer "who accessed this record" after an incident | **Done:** S3 data events on the uploads bucket only (`audited_bucket_arns`) | FIX NOW | Fixed | $1–5 | No | Yes (done) |
| SEC-06 | No network flow visibility | Security | Medium | `aws_vpc.this` | No record of denied connections | Probes at the data tier are invisible | **Done:** REJECT-only flow logs → private S3, 90-day expiry (`modules/network/flow_logs.tf`) | FIX NOW | Fixed | $1–3 | No | Yes (done) |
| SEC-07 | Execution roles' `kms:Decrypt` not bound to Secrets Manager | Security | Low | `data.aws_iam_policy_document.execution_secrets`, `.ops_execution_secrets` (`modules/ecs/iam.tf`) | Role could decrypt anything the key encrypts if the session were abused | Wider blast radius for a leaked execution session | **Done:** `kms:ViaService = secretsmanager.<region>` | FIX NOW | Fixed | 0 | No | Yes (done) |
| SEC-08 | No IaC scanner; no image-vulnerability gate; actions pinned by tag | Security | Medium | `.github/workflows/*` | ECR scans on push but nothing reads the result | A CRITICAL CVE ships silently | **Done:** `trivy config` (HIGH/CRITICAL fail, 4 scoped accepted findings in `.trivyignore.yaml`); deploy blocks a **new** image with CRITICAL findings (rollbacks never blocked). **Not done:** SHA-pinning — I cannot resolve SHAs offline and will not invent them | FIX NOW (done) / pinning P2 | Mostly fixed | 0 | No | Yes (done) |
| SEC-09 | No rotation for DB app password, JWT secrets, `CREDENTIALS_ENCRYPTION_KEY`, Redis AUTH; the Valkey token also sits in Terraform state | Security | Medium | `modules/secrets`, `random_password.auth` (`modules/elasticache`) | Static for the life of the environment | A leak is permanent until a human notices | Rotation runbook; Redis `auth_token_update_strategy = ROTATE` already allows it. State is KMS-encrypted, versioned, TLS-only, and now unreadable to the plan role | FIX IN PHASE 2 | Open (documented) | 0 | Partly | No |
| SEC-10 | The CI deploy role can register task definitions and `RunTask` under the app roles | Security | Low | `aws_iam_role.deploy` (`modules/github-deploy`) | Compromise = run any image from the account's ECR with the app task role (all-tenant S3, SES) | Tenant-data exposure if the **production** GitHub Environment is compromised | Gated by required reviewers; PassRole excludes the ops role. Tighten with a task-definition family condition later | ACCEPTED RISK | Accepted | 0 | No | Later |
| SEC-11 | `tf-apply` role has `AdministratorAccess` | Security | Medium | `aws_iam_role_policy_attachment.tf_apply_admin` (`bootstrap/main.tf`) | Whole-environment builder | Compromise of `infra-<env>` Environment = account takeover | Only the protected Environment can assume it; add an SCP / permissions boundary when Organizations exists (D-3) | ACCEPTED RISK → P2 | Accepted | 0 | No | Later |
| SEC-12 | Tasks may egress 443 to the whole internet | Security | Low | `aws_vpc_security_group_egress_rule.tasks_https` | No egress allow-list | Exfiltration path after an RCE | Needed (OpenAI, Meta, Tap, tenant integrations); SSRF is guarded in-app. Network Firewall rejected on cost (≈ $290/mo) | ACCEPTED RISK | Accepted | 0 | No | No |
| SEC-13 | Plain-text logs can contain request detail; no PII scrubber | Security | Medium | `aws_cloudwatch_log_group.this` (api/worker) | RDS bind values are off (`log_parameter_max_length=0`), WAF redacts cookie/authorization, ALB logs 30 d; app logs are unredacted text | Patient data in logs | JSON logs + redaction (U11) | FIX IN PHASE 2 | Open | 0 | **Yes** | No |
| SEC-14 | Security Hub / Config / GuardDuty runtime & malware protection off | Security | Info | `modules/account-baseline` | GuardDuty basic only | Fewer detections | Enable at month 4 or first questionnaire (U6/U7) | FIX IN PHASE 2 | Open | $30–70 | No | Yes |
| SEC-15 | One KMS key for all data classes | Security | Low | `aws_kms_key.data` | Separation of duties not possible | A key-policy mistake affects every store | Split per class at scale | FIX IN PHASE 3 | Accepted | $3 | No | Yes |

**Patient-data / tenant review (SaaS Lens).** *IDOR / cross-tenant:* S3 object keys are `<tenantId>/<docType>/<uuid>`; the bucket cannot express per-tenant IAM (one task role), so isolation is enforced by `StorageService.assertKeyBelongsToTenant` — correct layer, and the bucket now denies everything that could bypass it (public access, ACLs, plaintext, other accounts, wrong key). Presigned GETs are short-lived. *Privilege escalation:* ECS Exec is off in production, the `psql` break-glass task uses a separate execution role that the deploy role cannot pass. *Public file access:* every bucket has Block Public Access at bucket level and now account level.

#### 2.2 Reliability

| ID | Finding | Pillar | Sev | AWS resource | Behaviour | Risk | Fix | Phase | Status | $ | App? | TF? |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| REL-01 | 2 NAT gateways serve 3 app subnets; AZ-3 routes through the AZ-1 NAT | Reliability | Low | `aws_route.app_default` (`modules/network/main.tf`) | Losing exactly AZ-1+AZ-2 strands AZ-3 (no egress, no image pull, no secret read). Single AZ loss and the observed March 2026 pair (AZ-2+AZ-3) are survived | 1 of 3 possible AZ pairs | `nat_gateway_count = 3` (+$35–45/mo) — a one-line change | ACCEPTED RISK | Accepted | +$35–45 | No | trivial |
| REL-02 | Worker had no health signal; deploy script verified only the API revision | Reliability | Medium | `aws_ecs_task_definition.worker`, `ecs-deploy.sh` | ECS noticed a worker only if the process **exited**; a wedged event loop left reminders silently unprocessed; a worker rollback ended "stable" | Missed reminders/e-mail with green deploy | **Done:** container `healthCheck` against the existing `/metrics` listener (any HTTP reply = alive, no token), `startPeriod 90`; script now fails if the worker revision rolled back | FIX NOW | Fixed | 0 | No | Yes (done) |
| REL-03 | Region loss = **unbounded RPO** until D-1 sets `dr_backup_region`; every RTO/RPO is unmeasured | Reliability | **High** (decision) | `module.backup` (count = 0), `DISASTER-RECOVERY.md` | No cross-region copy by default | A repeat of March 2026 at region scope loses data indefinitely | **No region is predefined anywhere**, and the choice is a legal residency question (PDPL) — so it was NOT chosen. Docs now state "D-1 OPEN" with options A/B/C; Terraform rejects a DR region equal to the primary. Applying the decision is one tfvars line | **FIX NOW (decision)** | **OPEN — needs your decision** | $5–15 | No | Validation added |
| REL-04 | A restore has never been performed | Reliability | Medium | `aws_db_instance.this` | Backups exist (14 d PITR, final snapshot, deletion protection) | Untested backup | Quarterly drill into the **production** account (never staging), time it, record the measured RTO | **FIX NOW (operator)** | Open | ≈ $2 | No | No |
| REL-05 | SES account starts in the sandbox | Reliability | Medium | `aws_sesv2_email_identity.domain` | 200/day, verified recipients | Production e-mail silently limited at launch | Production-access request is a support case, takes days — file it first (MIGRATION M1 step 4) | **FIX NOW (operator)** | Open | 0 | No | No |
| REL-06 | Valkey loss | Reliability | Info | `aws_elasticache_replication_group.this` | Multi-AZ; total loss recovers from Postgres (reaper, outbox relay, repeatables) | ≤ 1 min reminder lateness | None — design is correct | ACCEPTED RISK | Accepted | 0 | No | No |

**Phase 1 accepted single-point/single-region risks** are tabulated in §6 with Risk / Reason / Impact / Probability / Mitigation / Upgrade trigger. Multi-AZ is **not** a recommendation I am adding: it is already in the design for RDS, Valkey and ECS, and the review's job was to check that the business stage justifies it. It does — the region lost two of three AZs this year.

**Failure-mode walk-through.** *ECS task:* replaced automatically; ALB drains 30 s; `stopTimeout` 60/90 s. *Bad deploy:* circuit breaker + both-service revision check. *AZ:* RDS/Valkey fail over (1–2 min), ECS rebalances. *Redis:* queue state re-driven from Postgres. *S3/SES/Tap/OpenAI/Meta outage:* the API stays up, outcomes stay "unknown" not "failed" (Tap), SES bounces queue to a DLQ, BullMQ retries. *DNS:* DNS is on Vercel, a **dependency outside AWS** — a Vercel DNS outage takes `api.` and the ACM renewal CNAME with it (now alarmed, OPS-02). *Webhook failure:* Meta/Tap callbacks are HMAC/secret-verified in the app; Tap settles via return-page verify and a 10-minute sweep.

#### 2.3 Operational Excellence

| ID | Finding | Sev | Resource | Behaviour → Risk | Fix | Phase | Status | $ |
|---|---|---|---|---|---|---|---|---|
| OPS-01 | Failovers and failed deploys were silent | Medium | `modules/monitoring` | An RDS failover or circuit-breaker rollback emitted no notification | **Done:** 3 EventBridge rules (RDS failover/failure/low-storage/availability/recovery/deletion, ECS `SERVICE_DEPLOYMENT_FAILED`, abnormal **service** task stop — one-off migrate tasks excluded) → CMK-encrypted `infra-events` topic | FIX NOW | Fixed | ≈ 0 |
| OPS-02 | Alarm catalogue omitted ACM expiry, NAT port exhaustion, worker CPU/memory/errors, SES queue age, RDS credit balance, disk queue | Medium | `aws_cloudwatch_metric_alarm.simple` | The cert validation CNAME lives on Vercel DNS: a lapse = silent outage at renewal | **Done:** 8 alarm types added (flags, not apply-time values, key the `for_each`) | FIX NOW | Fixed | $1–2 |
| OPS-03 | The apply job approved a plan nobody had seen | Medium | `.github/workflows/terraform.yml` | Reviewers approve a blank cheque | **Done:** read-only `preview` job writes the change list to the run summary **before** the gate; the gated job re-plans and refuses to apply if `Plan: x to add…` differs. No saved plan artifact (it would hold the Valkey token) | FIX NOW | Fixed | 0 |
| OPS-04 | One placeholder mailbox, SNS e-mail needs a click-through, no paging | Medium | `aws_sns_topic_subscription.email` | A real incident at 3 a.m. may reach nobody | Set real mailboxes and confirm; PagerDuty/Slack in Phase 2 | **FIX NOW (operator)** / P2 | Open | 0 |
| OPS-05 | `ALLOW_RED_UNIT_TESTS` can disable the unit-test gate | Low | `deploy-aws.yml` | A permanent exception | Keep visible; remove once the known red tests are fixed | FIX IN PHASE 2 | Open | 0 |
| OPS-06 | Bootstrap state is local | Low | `bootstrap/` | Lose the laptop, lose the bootstrap state (holds no secrets; resources are importable) | Keep a sealed copy | OPTIONAL | Accepted | 0 |
| OPS-07 | Log-derived metrics match literal text (`ERROR`, `"failed job="`, Tap lines) | Low | `aws_cloudwatch_log_metric_filter.*` | A log-format change silently disables an alarm | Strings are pinned by `tap-alert-log-lines.spec.ts`; move to EMF metrics in Phase 2 (U4) | FIX IN PHASE 2 | Open | 0 |

*Does each operational component reduce or increase risk?* Reduces: alarms, the connection-budget precondition, the preview gate, the infra-event rules. **Neutral-to-risky and therefore not added:** Config, Security Hub, a second alert system, a metrics sidecar (all deferred with a written trigger). Net new resources from this review: 1 SNS topic, 3 EventBridge rules, 1 flow log + bucket, ~9 alarms, 3 account singletons — no new service families.

#### 2.4 Performance Efficiency, Cost, Sustainability

| ID | Finding | Pillar | Sev | Resource | Fix | Phase | Status |
|---|---|---|---|---|---|---|---|
| PERF-01 | One shared throttler bucket caps the whole platform | Performance | High (= SEC-02) | app | see SEC-02 | NOW | Fixed in backend (per-user behind Vercel needs the edge step) |
| PERF-02 | Worker autoscales on CPU, not queue depth | Performance | Low | `aws_appautoscaling_policy.cpu["worker"]` | Needs the metrics sidecar (U4) | FIX IN PHASE 2 | Accepted |
| PERF-03 | x86 Fargate | Performance/Cost | Low | `cpu_architecture` | −20 % compute once bcrypt on arm64-musl is proven (U8) | FIX IN PHASE 2 | Accepted |
| PERF-04 | Uploads (≤ 10 MB) stream through ECS; downloads are presigned direct-from-S3 | Performance | Info | `StorageService` | Acceptable at this size; presign PUT if limits rise | OPTIONAL | Accepted |
| PERF-05 | 24 h ALB stickiness skews load after scale-out | Performance | Low | `aws_lb_target_group.api` | Required for Socket.IO polling; revisit if WS-only | OPTIONAL | Accepted |
| COST-01 | Cost figures are us-east-1 list + guessed uplift | Cost | Info | `Ziyarati-back/infra/docs/COST.md (Part B)` | Confirm in the pricing calculator (UAE) | FIX NOW (operator) | Open |
| COST-02 | Budget `650` alarms at 80 % ($520), inside the Phase 1 range | Cost | Low | `aws_budgets_budget.monthly` | Reset after the first real bill | FIX NOW (operator) | Open |
| COST-03 | Staging "scale to 0 off-hours" was claimed but never implemented | Cost/Sustainability | Low | `Ziyarati-back/infra/docs/COST.md (Part B)` | Doc corrected; add `aws_appautoscaling_scheduled_action` if wanted (≈ $30/mo) | OPTIONAL | Open |
| COST-04 | No S3 tiering | Cost | Info | `aws_s3_bucket.this` | Intelligent-Tiering once > 50 GB (S-18) | FIX IN PHASE 3 | Accepted |
| SUS-01 | Staging runs 24×7; the worker never idles | Sustainability | Low | ECS staging / worker | Reminders need the worker; schedule staging | OPTIONAL | Accepted |

**Scaling path.** Vertical: Terraform variables (`db.instance_class`, `redis.node_type`, task `cpu/memory`); a Multi-AZ RDS class change is a failover blip. Horizontal API: autoscaling 2→6 on CPU 60 %, guarded by the plan-time precondition `220 ≤ 240` connections. Worker independence: separate service, own scaling; `WORKER_ROLE` split is the next step (U3). DB: bigger class → RDS Proxy test → read replica → Aurora (a swap of one secret). Redis: node size, **never** cluster mode (BullMQ/Lua CROSSSLOT). No cache is added — none has a defined key/TTL/invalidation/failure behaviour, so none was proposed. *Network hops:* the S3 gateway endpoint keeps S3/ECR layers off the NAT; interface endpoints stay off (≈ $75/mo, more than a NAT) until NAT bytes exceed $40/mo.

---

### 3. Cost (50.5)

Assumptions: on-demand, us-east-1 list prices uplifted 10–20 % for `me-central-1` (**not verified**), 730 h, USD, no tax/support/Vercel/OpenAI/Meta/Tap. Ranges are deliberate. Source: [Ziyarati-back/infra/docs/COST.md (Part B)](./COST.md) §1–§5.

| | Phase 1 (months 0–3) | Phase 2 | Phase 3 |
|---|---|---|---|
| Production total | **≈ $425–610** | ≈ $750–1,200 | ≈ $1,800–3,500 |
| Staging total | ≈ $135–175 (≈ $100–130 only if you script scale-to-0) | same | same |

Biggest components (production, Phase 1): RDS Multi-AZ $110–140; Fargate API $80–95; NAT ×2 $70–85 + $0.045–0.05/GB; Valkey $40–48; ALB $23–30; CloudWatch $20–45; Fargate worker $20–25; WAF $12–20. About **80 % is fixed** (NAT/ALB/RDS/Valkey/min tasks/KMS/WAF).

*Is it required in the first 3 months?* Every expensive item is either a security/reliability requirement (Multi-AZ, NAT, WAF, KMS) or already deferred (Security Hub/Config, interface endpoints, GuardDuty add-ons, Savings Plans, read replica, DR copy pending D-1). Nothing was deployed "because it's good practice". **Scaling risks:** CloudWatch Logs ingest per GB (verbose logging), NAT GB (WhatsApp media, OpenAI), CloudTrail data events (now scale with document reads), RDS storage that autoscales but never shrinks. **Controls in place:** Budgets (80 %/100 %), Cost Anomaly Detection ($20/day), cost tags, retention on every log group (30 d; Container Insights 7 d; flow logs 90 d; ALB logs 30 d; CloudTrail 365 d), ECR keep-N, S3 noncurrent expiry.

---

### 4. Trade-off review (50.10)

| Decision | Chosen | Rejected | Why | Costs / risks | Scaling limit | Migration path | Reconsider when |
|---|---|---|---|---|---|---|---|
| Compute | **ECS Fargate** | EC2 ASG; EKS | No hosts to patch, per-task billing, 1 vCPU = one Node core | ~20–30 % pricier than EC2 at steady state; no GPU/privileged | task-size ceiling 16 vCPU | same image → EC2 capacity provider | steady > ~15 tasks 24×7 (Savings Plan first) |
| Database | **RDS PostgreSQL 17, Multi-AZ** | Aurora PG; single-AZ | Cheaper at this size, plain Postgres, same extensions the app uses | failover 1–2 min; storage never shrinks; t4g burst cliff | writer ≈ one instance (m7g.xlarge+) | read replica → Aurora via replica promote + one secret | replica lag matters or > 1 TB |
| Cache/queue | **ElastiCache Valkey, cluster mode OFF**, noeviction, 1 primary + 1 replica | cluster mode; Serverless; MemoryDB | BullMQ keys/Lua scripts would CROSSSLOT | single shard; 100 % memory = failed enqueues (alarmed 60/75 %) | vertical only | bigger node, then hash-tag keys + cluster (app change) | memory alarm sustained |
| Object storage | **S3, private, KMS, versioned**, app-enforced tenant prefix | per-tenant buckets/roles; R2 | One task role can't express per-tenant IAM; account-level controls instead | isolation depends on app code | none | per-tenant prefixes + ABAC if tenants demand it | enterprise tenant requires BYOK/isolated bucket |
| E-mail | **SES v2** + SNS→SQS feedback | Resend; public webhook | In-account, no secret in a third party, nothing public to forge | sandbox until approved; reputation is yours | quota requests | dedicated IPs at volume | > ~100k mails/month |
| Load balancer | **ALB** + 24 h stickiness | NLB; API Gateway | WebSocket + path routing + WAF | LCU cost with long WS; uneven load after scale-out | auto | NLB only if non-HTTP | WS-only (drop stickiness) |
| WAF | **WAF regional**, count 14 d then block | none; CloudFront+WAF | Webhook carve-outs, rate limits | XFF-trust limits (SEC-01); count mode is not protection | rule/WCU quotas | CloudFront + WAF when static assets move to AWS | Bot Control needed |
| Egress | **NAT ×2** + S3 gateway endpoint | NAT ×1; ×3; interface endpoints; Network Firewall | HA for the observed failure pair at ≈ $70–85 | REL-01; GB charge | per-AZ NAT 55 Gbps | ×3 (one line) | SLA or AZ-pair incident |
| VPC endpoints | **S3 gateway only** | ECR/Logs/Secrets/SQS interface | Interface ≈ $75/mo > a NAT, NAT still needed | AWS API traffic crosses NAT | — | add per top talker | NAT bytes > $40/mo or no-internet-path rule |
| Availability | **Multi-AZ everywhere, single region** | single-AZ; multi-region | March 2026 lost 2 of 3 AZs | region loss = REL-03 | — | DR copy → pilot light → warm standby | D-1 decided; paying SLA |
| RDS scaling | vertical + connection budget at plan | RDS Proxy now | Budget proves safety; Proxy adds a hop | class change = blip | 300 connections on t4g.medium | m7g.large → Proxy | S-07/S-08 warnings |
| Redis scaling | node size | cluster | CROSSSLOT | brief failover on resize | single node memory | see above | S-12 |
| Accounts | **account per environment** in code, Organizations pending (D-3) | one shared account | blast radius, billing, SCPs | two bootstraps | — | AWS Organizations + SCPs | D-3 decision |
| Frontend | **Vercel** | CloudFront+S3/Amplify | existing, fast; `api.` is its own origin | DNS + frontend are outside AWS; XFF trust boundary | Vercel plan | CloudFront+WAF in front of the same origin | Vercel cost/SLA or residency |

---

### 5. Terraform review (50.11) — dangerous-pattern sweep

| Pattern | Hits | Disposition |
|---|---|---|
| `0.0.0.0/0` | ALB 80/443 ingress; task/worker 443 egress; public & NAT default routes | Intended. Only the ALB accepts it inbound; every backend SG references another SG. Test `only_the_alb_is_open_to_the_internet` asserts it |
| `publicly_accessible` | `= false` (RDS) | Pass. ElastiCache has no public option; data subnets have no default route at all |
| `"*"` actions | none | Pass. `"*"` **resources** only on actions with no resource-level support (ECR auth token, `ssmmessages`, `logs:DescribeLogGroups`, ECS register-task-def) |
| Hard-coded credentials / plaintext secrets | none | Pass. Secret containers only; values arrive via `put-secret-value`. `random_password.auth` is the one in-state secret (SEC-09) |
| Disabled encryption | none (ALB-log and flow-log buckets use SSE-S3 — the only/accepted option) | Pass with 4 scoped, written exceptions in `.trivyignore.yaml` |
| Disabled backups | none | RDS 14 d, `delete_automated_backups = false` |
| Public S3 | none | Block Public Access ×5 buckets + account level |
| Deletion protection | RDS + ALB `var.deletion_protection` (true in both roots); final snapshot; `force_destroy=false` | Pass |
| Missing log retention | every group sets it (Container Insights pinned to 7 d) | Pass |
| Missing health checks | ALB target group (liveness), API Docker health check, worker container check (new) | Pass |
| Autoscaling limits | min/max on both services, plan-time connection budget | Pass |
| Alarms | 40 → 49 (production, 2 NATs) | Pass; SES/ACM/NAT/worker gaps closed |
| Provider / state | `~> 6.0`, lock files committed, S3 native lockfile, KMS, versioned, `allowed_account_ids` on every provider | Pass |
| Tagging | provider `default_tags` + `Component` | Pass |

---

### 6. Accepted risks (50.13) — first three months

| Risk | Reason | Business impact | Probability | Mitigation | Upgrade trigger |
|---|---|---|---|---|---|
| REL-01: AZ-1+AZ-2 lost strands AZ-3 (2 NATs) | +$35–45/mo for 1 of 3 AZ pairs; March 2026 pair is survived | API on AZ-3 tasks keeps serving but cannot reach OpenAI/Tap/Secrets; new tasks cannot start | Low | alarms, one-line change, runbook DR-2 | SLA/contract, or a second AZ-pair incident |
| Single region (until D-1) | residency decision belongs to the business, not to Terraform | region loss = wait for AWS | Low | DR module exists and is off; documented | D-1 decided, or paid SLA |
| SEC-10 deploy role can run tasks under app roles | CI must deploy | tenant data exposure if the `production` GitHub Environment is compromised | Low | required reviewers, PassRole excludes ops role | second maintainer / SOC 2 |
| SEC-11 `tf-apply` is Administrator | Terraform builds IAM, KMS, VPC | account takeover via `infra-<env>` Environment | Low | protected Environment, OIDC only | Organizations + SCP (D-3) |
| SEC-12 open 443 egress | integrations are tenant-configured | exfiltration after RCE | Low | in-app SSRF guard, WAF/GuardDuty | regulated tenant demands egress allow-list |
| Valkey is a single shard, noeviction | BullMQ/Lua constraint | memory exhaustion fails enqueues | Low | alarms 60/75 %, Postgres re-drive | S-12 sustained |
| t4g burstable RDS | cost; credit alarm added | CPU throttle under sustained load | Medium | `CPUCreditBalance` + CPU alarms, U1 card | credit alarm fires for a week |
| WAF in count mode for 14 days | avoid blocking real users | managed rules do not block in that window (KnownBadInputs does) | Medium | switch to `block` after 14 clean days | day 15 |
| Staging 24×7, single-AZ | synthetic data only | none | — | — | cost review |

---

### 7. Application / infrastructure boundary (50.12)

Correct layering: authentication, authorization, **tenant isolation** (`assertKeyBelongsToTenant`), idempotency, payment-webhook signature verification (Tap HMAC, Meta verify token), validation and body-size limits live in the app; network isolation, encryption, IAM, TLS, WAF, capacity and monitoring live in Terraform. The infra deliberately does **not** try to enforce per-tenant S3 prefixes in IAM (it cannot) and instead removes every bypass.

Misplaced or leaking responsibilities:
1. **Rate limiting is split across three layers with inconsistent identity** — WAF (XFF), app throttler (`req.ip`), Redis limiter. SEC-02 put the fix in the app (a verified one-hop proxy trust, with ALB `append` pinned in infra); infra rate-limits per source as a backstop. Moving per-user limits into WAF would be the wrong direction.
2. **Origin trust**: WAF assumes "traffic comes through Vercel"; nothing enforces it. Needs a shared secret header (Vercel rewrite → WAF rule), a small cross-layer change.
3. **Log hygiene** (SEC-13) is an app responsibility the infra can only mitigate with retention and encryption.
4. **Secret rotation** needs app cooperation (dual-key JWT verify, re-encryption of `CREDENTIALS_ENCRYPTION_KEY`) — infra can only supply the rotating mechanism.

---

### 8. Fixes applied and verification (50.14 — second review)

#### 8.1 Fix register

| Previous finding | Applied fix | Verification method | Verification result | Remaining risk |
|---|---|---|---|---|
| SEC-01 WAF XFF bypass | `rate-auth-source-ip` rule, mode-driven (`modules/waf`) | `terraform test` `modules/waf` (rule exists, `IP` key, count vs block); `trivy config` | waf test 2/2 pass; trivy exit 0 | Distributed/XFF-rotating abuse of `/public/*` and global rules; origin verification still open (Medium) |
| SEC-02 shared app throttler | `trust-proxy.ts` + `TRUST_PROXY_HOPS` in `main.ts`; edge-aware tracker in `MarketplaceThrottlerGuard`; env validation; ALB `xff_header_processing_mode=append`; Terraform `TRUST_PROXY_HOPS=1` | jest: real-Express proof that `req.ip` = last XFF entry and spoofed left entries are ignored (32 new tests across 3 specs); `terraform test` platform asserts hops=1 + append | pass (see §8.2) | **Not live-verified:** the real ALB append behaviour and Vercel's forwarded-for semantics are UNVERIFIED; per-user keying behind Vercel needs the Vercel step (send `X-ZT-Edge-Token`) |
| SEC-03 plan role | trust narrowed, state read-only, content-read denies (`bootstrap`) | `terraform validate` bootstrap; read of rendered policy; **cannot** assume the role here | validate pass | Behaviour of the deny + `ReadOnlyAccess` combination UNVERIFIED until a real PR plan runs |
| SEC-04 account guardrails | `hardening.tf` (S3 BPA, EBS default, password policy) | validate; platform test | platform test 5/5 pass (incl. `review_fixes_are_wired`); validate pass | Account singletons — a second root in the same account would collide |
| SEC-05 object-read audit | CloudTrail data events on uploads bucket | validate; platform test wires `audited_bucket_arns` | platform test 5/5 pass (incl. `review_fixes_are_wired`); validate pass | Cost scales with reads; CloudTrail partial-delivery delays |
| SEC-06 flow logs | REJECT-only flow log + private S3 | `terraform test` network (REJECT, BPA×4, 90-day expiry, disable switch) | network test 5/5 pass | S3 delivery bucket policy UNVERIFIED against a real delivery |
| SEC-07 KMS ViaService | condition on both execution roles | validate; ecs test | ecs test 5/5 pass; validate pass | If Secrets Manager injection needed another service principal, tasks would fail to start — **first staging apply must prove it** |
| SEC-08 CI scans | `trivy config` step, image gate, `.trivyignore.yaml` | ran trivy 0.57.1 locally against `infra/terraform` | trivy exit 0 | Action SHAs unpinned (P2); ECR basic scan only |
| REL-02 worker health | container `healthCheck`; deploy script worker check | `terraform test` ecs; `bash -n` of the script | ecs test 5/5 pass; validate pass | Health command UNVERIFIED in the real image; a >90 s synchronous job would be killed (BullMQ stalled-job recovery re-runs it) |
| OPS-01 silent events | 3 EventBridge rules → encrypted topic | validate; platform plan | platform test 5/5 pass (incl. `review_fixes_are_wired`); validate pass | Event patterns UNVERIFIED (no live event); topic subscribers must confirm e-mail |
| OPS-02 alarm gaps | 8 alarm types | platform test asserts names and 2 NAT alarms | platform test 5/5 pass (incl. `review_fixes_are_wired`); validate pass | Thresholds are estimates, untuned |
| OPS-03 blind approval | preview job + drift check | YAML read; workflow cannot run locally | not run | UNVERIFIED until first dispatch; needs `tf-plan` to trust `refs/heads/master` dispatches (it does) |
| REL-01 NAT | **reverted** to 2 after reading `ARCHITECTURE.md`; recorded as an accepted risk | — | — | accepted |
| REL-03 | decision NOT made (no predefined region; legal question); DR docs corrected; same-region DR now rejected | `terraform test` platform `dr_region_must_differ_from_primary` | pass | **open — your decision** |
| SEC-08 (SHA pinning) | not done: no pinned SHA exists in the repo and no `gh`/network lookup was used; guessing is not acceptable | — | — | Phase 2 |
| REL-04, REL-05, OPS-04, COST-01/02 | operator/business actions | — | — | open |

#### 8.2 Re-run results (Docker `hashicorp/terraform:1.16.4`, mocked AWS provider)

| Check | Result |
|---|---|
| `terraform fmt -check -recursive` | pass |
| `terraform validate` — `bootstrap`, `environments/staging`, `environments/production` | pass ×3 |
| `terraform test` — network 5/5, rds 2/2, elasticache 2/2, s3-uploads 1/1, ecs 5/5, **waf 2/2 (new)**, platform 5/5 | **22 runs, 0 failed** (7 of them new for this review) |
| `trivy config` 0.57.1, HIGH/CRITICAL, with `.trivyignore.yaml` | exit 0; 4 distinct findings (public ALB, ALB-log SSE-S3, flow-log SSE-S3, us-east-1 alert topic) are accepted in writing, scoped by path |
| `bash -n infra/scripts/ecs-deploy.sh` | syntax OK |
| Backend jest | not run — no backend code and no log-line pattern changed |
| `terraform plan` / `apply`, connectivity, ECS/ALB health, autoscaling, alarm firing, RTO | **UNVERIFIED — no AWS account** |

#### 8.3 Not verifiable here — the go-live checklist

Run on a real **staging** account before production; each box is a gate in §9.

- [ ] `terraform plan` clean on both roots with `-lock=false` as the `tf-plan` role from a PR (proves SEC-03 policy is sufficient)
- [ ] `terraform apply` staging; ACM validates; ALB target healthy; API task starts (proves the execution-role `ViaService` condition, SEC-07)
- [ ] Application → Postgres over TLS with the RDS CA (`DATABASE_URL` without `sslmode`), → Valkey (`rediss://`), → S3 put/get/presign, → SES send from the sandbox to a verified address
- [ ] Worker container reports healthy (REL-02) and the `/healthz` request returns an HTTP status
- [ ] Force an RDS failover and a bad deploy; the `infra-events` e-mails arrive (OPS-01); circuit breaker rolls back and `ecs-deploy.sh` fails
- [ ] Autoscaling: drive CPU, watch 2→n tasks and the connection count stay under 240
- [ ] Restore the latest snapshot into the **production** account, time it → measured RTO (REL-04)
- [ ] Fire one alarm of each family into the confirmed mailbox (OPS-04)

---

### 9. Required final gate (50.13)

**Well-Architected score** — Operational Excellence **3/5** · Security **3/5** (capped) · Reliability **3/5** · Performance Efficiency **3/5** · Cost Optimization **4/5** · Sustainability **3/5** · **Overall 3.2/5**

**Blocking issues (Critical and High)**
1. **REL-03 — High (decision):** region loss has unbounded RPO until D-1 is decided or explicitly accepted in writing.
2. **Unproven on AWS:** no plan/apply has ever run; the first staging apply is a gate, not a formality.

(SEC-01, SEC-02 and SEC-03 were High and are now fixed — SEC-01 with a Medium residual, SEC-02 with an opt-in per-user step still to do on the Vercel side.) **Critical: none.**

**Recommended improvements**
- *Phase 1 (before go-live):* D-1/D-2/D-3; set `EDGE_PROXY_TOKEN` in `zt/<env>/app`, add it to `app_secret_keys`, and have the Vercel rewrite send `X-ZT-Edge-Token` (per-user throttling behind Vercel); real alert mailboxes (OPS-04); SES production access (REL-05); restore drill (REL-04); verify pricing (COST-01) and reset the budget (COST-02); staging apply with the §8.3 checklist; WAF `count`→`block` after 14 clean days.
- *Phase 2 (after measurable growth):* origin-verification header (SEC-01 residual); secret-rotation runbook (SEC-09); JSON logs + redaction (SEC-13); pin Actions to SHAs; Security Hub/Config and GuardDuty runtime (U6/U7); queue-depth autoscaling (U4); Graviton (U8); paging; remove `ALLOW_RED_UNIT_TESTS`.
- *Phase 3:* per-class KMS keys; SCPs/Organizations; S3 Intelligent-Tiering; read replica / Aurora; warm standby.

**Architecture changes required (exact)**
- *Application (done):* verified proxy hop count + opt-in edge proof (`src/config/trust-proxy.ts`). *Still to do:* the Vercel side sending the token, and a WAF/origin rule requiring it (SEC-01 residual).
- *Terraform (done):* `modules/waf` (`rate-auth-source-ip`), `bootstrap` (`tf_plan` trust/state/deny), `modules/account-baseline` (`hardening.tf`, data events), `modules/network` (`flow_logs.tf`), `modules/monitoring` (alarms, `infra_events`), `modules/ecs` (worker `healthCheck`, `ViaService`), `modules/github-deploy` (`ecr:DescribeImageScanFindings`), `modules/platform` (wiring), workflows (`terraform.yml` preview/drift gate + IaC scan, `deploy-aws.yml` image gate), `scripts/ecs-deploy.sh`.
- *Terraform (operator choice):* `dr_backup_region`, `nat_gateway_count = 3`, `monthly_budget_usd`, real `alert_emails`.

**Accepted risks:** §6.

**Final decision: NOT PRODUCTION READY.** It becomes **PRODUCTION READY WITH ACCEPTED RISKS** when D-1/D-2/D-3 are decided (or D-1 acceptance is signed), and every box in §8.3 is green on staging. Not before — an architecture reviewed only through mocks cannot be called ready.

---

## Part D: Live AWS infrastructure audit (2026-10-15)

> **Former file:** `AWS-INFRASTRUCTURE-AUDIT.md`

Audit date: **2026-10-15**. Account `<account-id>` (not in an AWS Organization; no account alias), region `eu-central-1`, environment `production`. Read-only audit as IAM user `ziyarati-terraform`. Labels: **[C]** confirmed from AWS/Terraform output, **[E]** derived, **[H]** hypothesis, **[U]** unverified. Related: [Ziyarati-back/infra/docs/SCALING.md (Part C)](./SCALING.md), [Ziyarati-back/infra/docs/COST.md (Part D)](./COST.md), [ARCHITECTURE.md](../ARCHITECTURE.md), [TERRAFORM.md](../TERRAFORM.md).

### 1. What runs where

| Component | Location | Evidence |
|---|---|---|
| API (NestJS) + worker (BullMQ, outbox) | **AWS** ECS Fargate cluster `zt-production` (2 + 1 tasks) | `ecs describe-services` **[C]** |
| PostgreSQL 17.9 | **AWS** RDS `zt-production-pg`, Multi-AZ | **[C]** |
| Redis (BullMQ, throttling, Socket.IO adapter) | **AWS** ElastiCache Valkey 8.0.1 replication group | **[C]** |
| Edge | **AWS** ALB `zt-production-api` + WAFv2 `zt-production-api` (count mode) + Route 53 health check on `api.ziyaratech.com` | **[C]** |
| Uploads, logs, state | **AWS** S3 (5 buckets) | **[C]** |
| Email | **AWS** SES (config set + SNS→SQS feedback) | task env `EMAIL_PROVIDER`/`SES_*`, SNS topic `zt-production-ses-feedback` **[C]** |
| Frontend (`www`, `book`) | **Not AWS** (Vercel per design docs) | no CloudFront/Amplify/S3-website found **[C]**; platform itself **[U]** |
| Payments (Tap), WhatsApp (Meta), AI (OpenAI) | external SaaS via NAT | task secrets/env names **[C]** |
| Hosted zone `ziyaratech.com` | **Not in this account's Route 53** (0 hosted zones) | `route53 list-hosted-zones` → 0 **[C]**; DNS host **[U]** |
| Railway (legacy backend) | external, migration runbooks exist | `infra/runbooks/*` **[C]**; live state **[U]** |

### 2. Deployed resources and Terraform mapping

All of the following were enumerated through the AWS API and map to `infra/terraform/environments/production` → `modules/platform` → child modules.

| Area | Deployed (identifier) | Terraform module |
|---|---|---|
| Network | VPC `vpc-011cbf7b238620b72` 10.20.0.0/16, 3 public + 3 app + 3 data subnets (AZ `euc1-az1/2/3`), 2 NAT gateways, 5 EIPs, S3 gateway endpoint, flow logs (REJECT → S3) | `network` |
| Load balancer | ALB (3 AZ, internet-facing, deletion protection, access logs → S3), HTTPS 443 + HTTP→HTTPS redirect, TG `zt-production-api` (IP, stickiness on) | `alb` |
| Compute | ECS cluster (Container Insights on), services API/worker, task defs `zt-production-api:15`, `zt-production-worker:13`, migrate task, 41 active task-definition revisions, ECR `ziyaratech/backend` (17 images, scan-on-push, lifecycle policy) | `ecs`, `ecr` |
| Autoscaling | 2 scalable targets + 2 target-tracking policies | `ecs` |
| Data | RDS (db.t3.medium MAZ, gp3 50→200 GB, 14-day backups, PI, enhanced monitoring, deletion protection, SSL forced, encrypted), ElastiCache Valkey 2× t4g.small (AUTH, 7-day snapshots, slow log) | `rds`, `elasticache` |
| Storage | S3: uploads, alb-logs, cloudtrail, flowlogs, tfstate (versioned; state lock via `use_lockfile`) | `s3-uploads`, `alb`, `account-baseline`, `log-protection` |
| Security | WAFv2 ACL, GuardDuty detector (1), CloudTrail `zt-production-trail` (multi-region), KMS keys `data/cloudtrail/tfstate`, Secrets Manager (5 secrets) | `waf`, `account-baseline`, `kms`, `secrets` |
| Observability | 52 CloudWatch alarms, 10 log groups (7–30 d retention, KMS), SNS topics (alerts, infra-events, ses-feedback, us-east-1 alerts-external) | `monitoring` |
| Cost | Budget `zt-production-monthly` ($650), Cost Anomaly monitor + subscription | `account-baseline` |
| CI identities | OIDC provider `token.actions.githubusercontent.com`; roles `zt-production-tf-plan`, `zt-production-tf-apply`, `zt-production-github-deploy` | `github-deploy`, `account-baseline` |
| Not deployed | AWS Backup plans (0), cross-region DR copy (`dr_backup_region = ""`), interface VPC endpoints (0), Security Hub/Config, org guardrails (account is not in an Org), staging environment | `backup` (inactive), `org-guardrails` |

### 3. Configuration drift **[C]**

`terraform plan -lock=false -refresh=true` on `environments/production` with the working tree as it stands today (read-only, state in S3, no apply): **`Plan: 50 to add, 4 to change, 3 to destroy`**, exit 0.

| Class | Resources | Interpretation |
|---|---|---|
| 3 replace | `ecs_task_definition.api`, `.worker`, `.migrate` | Terraform's task definitions carry `image_tag = "bootstrap"`; the deployed revisions run CI image `daf8b95…`. Services use `ignore_changes = [task_definition, desired_count]`, so an apply would register new revisions without rolling services — but this should be confirmed in a staging plan **[H]** |
| 4 change | `rds.aws_db_parameter_group.this` (`rds.force_ssl` apply method `pending-reboot` → `immediate`); 3 log metric filters updated | benign; first looks like a no-op re-assert |
| 50 add | 14 CloudWatch log metric filters, 13 alarms, 9 Logs Insights saved queries, 8 log data-protection policies, 3 SNS e-mail subscriptions for `alerts@ziyaratech.com` | Committed IaC that has **not been applied yet** (the tree was clean at `daf8b95` = `origin/master` = the deployed image tag; the logging/observability modules landed in git but `terraform apply` was never run for them), not manual console drift **[C for tree state, H for cause]** |

**Not found**: any console-created resource outside Terraform. Every resource family in §2 appears in the plan's refreshed state or is mapped to a module. The only *unmanaged* residue is the default VPC (172.31.0.0/16) and the `eu-north-1` test artefacts that are gone.

**Material drift in effect, not in code**: both SNS e-mail subscriptions on the live alerts topics point to `<alert-email>` while tfvars says `alerts@ziyaratech.com` (plan wants to create the latter), and the us-east-1 `zt-production-alerts-external` topic has **no** subscribers **[C]**.

### 4. CI/CD review

Files: `.github/workflows/terraform.yml`, `deploy-aws.yml`, `ai-audit.yml`. Remote: `https://github.com/<owner>/<repo>.git`. IAM roles and OIDC provider named in the workflows exist in the account **[C]**. GitHub-side settings (environments, required reviewers, repository variables) cannot be read from here **[U]**.

| Question | Answer |
|---|---|
| Does a Git push change infrastructure automatically? | **No.** `terraform.yml` never applies on push or PR. Apply is `workflow_dispatch` only, in the `infra-production` environment (required reviewers), after re-planning and refusing if the change set differs from the reviewed preview. |
| What runs on PR / push to master (paths `infra/terraform/**` etc.) | `terraform fmt -check`, region gate, `validate` for 4 roots, Trivy IaC scan (HIGH/CRITICAL fail), `terraform test` for 17 modules, SCP semantic tests, deploy-image and ECR-scan gate tests, production gate. Then a **read-only plan** with `zt-production-tf-plan` (`-lock=false`, summary to the job page). |
| App deployment | `deploy-aws.yml`: push to master (ignoring `infra/**`, `docs/**`, `*.md`) → build/test/image → preflight → reviewer approval on the `production` Environment → ECR push (immutable SHA tag) → `ecs-deploy.sh` (scan gate, migration task, roll, rollback check, image verification, smoke test). Rollback = rerun with `image_tag`. |
| Drift detection | **None scheduled.** The only cron is `ai-audit.yml` (02:00 daily, application AI audit). |
| State | S3 `zt-production-tfstate-<account-id>`, KMS-encrypted, versioned, native lockfile; plan job uses `-lock=false` by design (read-only role). |
| AWS account/region selection | explicit: `vars.AWS_ACCOUNT_ID_PRODUCTION`, `vars.AWS_REGION`, `region-gate.sh` rejects unapproved regions |
| Failure reporting | job summary + step failures; no notification channel to the on-call alias (see SNS finding) |
| Gaps | (1) no scheduled drift plan; (2) no cost estimate step (e.g. infracost) in PRs; (3) the Terraform apply role and the deploy role are separate (good); (4) one long-lived access key on the `ziyarati-terraform` IAM user (created 2026-10-05) is used for local operation — prefer SSO/role assumption **[C]** |

#### Recommended workflow
1. Commit infra changes on a branch; PR runs static + read-only plan (already in place).
2. Add a **weekly scheduled `terraform plan -detailed-exitcode`** with the plan role that opens an issue / alerts on exit 2.
3. Add a cost-diff step to the PR (estimate only; no apply).
4. Keep apply manual, reviewed, single-environment; require the plan summary to match (already implemented).
5. Land the pending logging/observability remediation through this path, not from a laptop.

### 5. Security and reliability observations (relevant to cost work)

| Topic | Observation |
|---|---|
| Alerting | personal Gmail is the only subscriber on live alert topics; external health alarm has no subscribers **[C]** — fix before any cost change that could alter availability |
| Backups | RDS automated 14 days, 7 snapshots present; ElastiCache 7-day snapshots; **no AWS Backup plan, no cross-region copy** (decision D-1 open). RPO/RTO for region loss is unbounded as documented **[C]** |
| IAM | task roles/secrets by ARN; no wildcard review performed in this audit (**[U]**) |
| Network | API SG ingress: TCP 3000 from the ALB SG only; tasks have no public IP; RDS not publicly accessible **[C]** |
| WAF | `count` mode — logs but does not block (tfvars comment: switch after 14 clean days) **[C]** |
| Secrets | Secrets Manager `zt/production/app`, `database-url`, `redis-url`, `bootstrap-super-admin-password`, RDS-managed master secret; **no rotation verified** **[U]** |
| Task env | `TYPEORM_SYNCHRONIZE=false`, `SEED_ON_STARTUP=false`, `ENABLE_API_DOCS=false`, `NODE_ENV=production` **[C]** |
| Multi-tenant | clinic isolation is application-level (single DB, tenant IDs); not assessed here |
| Region | `me-south-1` (local CLI default region) is unreachable from this workstation; production is `eu-central-1` — set `AWS_REGION` explicitly in every shell to avoid accidental calls |

---

## Part E: Audit evidence and reproduction (2026-10-15)

> **Former file:** `AWS-AUDIT-EVIDENCE.md`

How to reproduce every finding in the other reports ([infrastructure](#contents), [autoscaling](./SCALING.md), [cost forensics](./COST.md), [optimization plan](./COST.md), [estimate](./COST.md)). No credentials, keys, secret values, or environment-variable *values* other than the non-sensitive ones listed in §4 appear here or in those reports.

### 1. Scope and identity

| Item | Value |
|---|---|
| Date / window | 2026-10-15; metrics window 2026-10-08 → 2026-10-14 (7 days, hourly), billing 2025-10 → 2026-10-14 |
| Account / region | `<account-id>` / `eu-central-1` (account has one production stack; not an Organization member) |
| Caller | IAM user `ziyarati-terraform` (`sts get-caller-identity`) — all calls read-only except one local `terraform plan` (see §6) |
| Environment verified | resource names `zt-production-*`, tags `Project=ZiyaraTech`; VPC `vpc-011cbf7b238620b72`; RDS endpoint `zt-production-pg.*` — matches `terraform.tfvars` of `environments/production` |
| Not done (by rule) | no `apply`/`destroy`, no scaling test, no resource creation/deletion, no IAM change, no commitment purchase, no application/Terraform source change |

**CLI default-region trap**: `~/.aws/config` sets `region = me-south-1`, whose endpoint timed out from this workstation (`aws sts get-caller-identity` failed with a connect timeout). Every call below passes `--region eu-central-1` (or `us-east-1` for global billing APIs).

### 2. Commands executed (all read-only)

Billing and cost (`--region us-east-1`):
```
aws sts get-caller-identity --region eu-central-1
aws ce get-cost-and-usage --time-period Start=2025-10-01,End=2026-11-01 --granularity MONTHLY \
    --metrics UnblendedCost AmortizedCost --group-by Type=DIMENSION,Key=RECORD_TYPE
aws ce get-cost-and-usage … --filter '{"Not":{"Dimensions":{"Key":"RECORD_TYPE","Values":["Credit"]}}}' \
    --group-by Type=DIMENSION,Key=SERVICE | REGION | USAGE_TYPE      # Oct MTD, Aug, Sep, Oct 9–13
aws ce get-cost-and-usage … --granularity DAILY                      # 2026-10-01 → 10-15
aws ce get-cost-and-usage … --filter RECORD_TYPE=Credit --group-by SERVICE
aws ce get-cost-forecast --time-period Start=2026-10-16,End=2026-11-01 --metric UNBLENDED_COST --granularity MONTHLY
aws ce get-anomaly-monitors ; aws ce get-anomaly-subscriptions
aws ce get-rightsizing-recommendation --service AmazonEC2           # AccessDenied: opt-in feature
aws compute-optimizer get-ecs-service-recommendations                # OptInRequired
aws budgets describe-budgets / describe-budget / describe-notifications-for-budget / describe-subscribers-for-notification
aws freetier get-account-plan-state                                  # PAID, remainingCredits 71.81
aws savingsplans describe-savings-plans                              # none
aws pricing get-products --service-code AmazonRDS|AmazonElastiCache|AmazonECS …   # list prices, EU (Frankfurt)
```
Inventory / config (`--region eu-central-1`):
```
ec2 describe-instances | describe-nat-gateways | describe-addresses | describe-volumes | describe-snapshots --owner-ids self
ec2 describe-vpcs | describe-subnets | describe-vpc-endpoints | describe-flow-logs | describe-security-groups
autoscaling describe-auto-scaling-groups                             # []
ecs list-clusters | describe-clusters --include SETTINGS CONFIGURATIONS STATISTICS | describe-services | describe-task-definition
ecs list-task-definitions --status ACTIVE
application-autoscaling describe-scalable-targets | describe-scaling-policies | describe-scheduled-actions | describe-scaling-activities
elbv2 describe-load-balancers | describe-target-groups | describe-target-group-attributes | describe-target-health | describe-listeners | describe-load-balancer-attributes
rds describe-db-instances | describe-db-snapshots | describe-db-parameters --source user
elasticache describe-cache-clusters | describe-replication-groups
cloudwatch describe-alarms | get-metric-statistics | list-metrics
logs describe-log-groups
wafv2 list-web-acls | guardduty list-detectors / get-detector | secretsmanager list-secrets (names only)
kms list-aliases | cloudtrail describe-trails | route53 list-hosted-zones / list-health-checks
ecr describe-repositories / describe-images / get-lifecycle-policy
sns list-topics / list-subscriptions-by-topic | backup list-backup-plans
iam get-role (3 CI roles) | list-open-id-connect-providers | s3api list-buckets / get-bucket-versioning / list-objects-v2
```
Cross-region sweep (EC2, NAT, EIP, EBS, RDS, ALB, ElastiCache, ECS, log groups, VPCs) over `us-east-1`, `us-east-2`, `us-west-2`, `eu-north-1`, `eu-west-1`, `ap-south-1`, `me-central-1` — all zero except the default VPC; `me-south-1` returned errors.

Metrics (7 days, period 3600 s): `AWS/ECS` CPUUtilization/MemoryUtilization (cluster + service), `ECS/ContainerInsights` RunningTaskCount/CpuUtilized/MemoryUtilized, `AWS/ApplicationELB` RequestCount/TargetResponseTime (avg, p95)/HTTPCode_Target_5XX_Count/ActiveConnectionCount/HealthyHostCount/UnHealthyHostCount, `AWS/RDS` CPUUtilization/DatabaseConnections/FreeableMemory/FreeStorageSpace/CPUCreditBalance/CPUSurplusCreditBalance/ReadIOPS/WriteIOPS/DiskQueueDepth, `AWS/ElastiCache` CPUUtilization/EngineCPUUtilization/DatabaseMemoryUsagePercentage/CurrConnections/FreeableMemory/Evictions/NetworkBytesIn, `AWS/NATGateway` BytesOut/In, `AWS/S3` BucketSizeBytes.

Local files read: `infra/terraform/environments/production/{main.tf,terraform.tfvars,backend.hcl}`, `infra/terraform/modules/{ecs,network,alb}/*.tf`, `.github/workflows/{terraform,deploy-aws,ai-audit}.yml`, `infra/docs/{COST-MODEL,SCALING-ROADMAP}.md`, `src/main.ts` (shutdown hook grep only).

### 3. Key evidence values

| Fact | Value | Source |
|---|---|---|
| Net charge Oct 1–14 | $0.00 (usage 77.2954 + credit −77.2954) | CE `RECORD_TYPE` |
| Daily usage 10-09…10-13 | 13.754, 13.744, 13.722, 13.771, 14.422 | CE DAILY |
| Remaining credits | 71.81 USD, plan `PAID`/`ACTIVE` | `freetier get-account-plan-state` |
| ECS services | api: desired 2, running 2; worker 1/1; both FARGATE; circuit breaker on | `ecs describe-services` |
| Scalable targets | api 2–6, worker 1–3 | `application-autoscaling` |
| Scaling activities | 1 per service (min capacity set, 2026-10-08) | `describe-scaling-activities` |
| ASG / EC2 | 0 / 0 | `autoscaling`, `ec2 describe-instances` |
| API CPU / mem (hourly mean) | 0.66 % / 7.1 % | CloudWatch |
| RDS | db.t3.medium, MultiAZ, gp3 50 GB, CPU 4.74 % avg, conns max 14 | `rds`, CloudWatch |
| Valkey | 2 × cache.t4g.small, memory 2.73 % max, evictions 0 | `elasticache`, CloudWatch |
| NAT | 2 gateways, 0.80 GB processed in 5 days | `ec2`, CE usage quantity |
| Budget | $650/month; ACTUAL > 80 %, FORECASTED > 100 %; actual spend 0.0, forecast 101.029 | `budgets` |
| Terraform plan | `Plan: 50 to add, 4 to change, 3 to destroy.` | local run, §6 |
| SNS subscribers | alerts + infra-events → 1 confirmed e-mail (personal); alerts-external → none | `sns` |
| Task env values read | `API_CLUSTER_WORKERS=1`, `API_DB_POOL_MAX=10`, `WORKER_DB_POOL_MAX=10`, `DB_MAX_CONNECTIONS=300`, `TYPEORM_SYNCHRONIZE=false`, `SEED_ON_STARTUP=false`, `ENABLE_API_DOCS=false`, `NODE_ENV=production`, `TRUST_PROXY_HOPS=1`, `PAYMENT_PROVIDER=tap`, `EMAIL_ENABLED=true`, `STORAGE_PROVIDER=s3`, `WORKER_ROLE=all`. Only these keys were requested; all other values (and every secret) were not read. | `ecs describe-task-definition` with a name filter |

### 4. Traffic sample

One ALB access-log object set (6 files, 2026-10-14, a few minutes of traffic, 3,944 lines) was downloaded to the scratchpad and aggregated locally by status, method + normalised path, and user-agent prefix. Client IPs were counted, not recorded. Result: 70 % `301`, 17 % `404`, 8 % `200`, 5 % `403`; 312 Route 53 health checks; one Mac-class client produced 92 % of lines; remainder are internet scanners (`/.git`, `wp-*`). The raw log files stay only in the session scratchpad, outside the repository; no client IP or path with identifiers is reproduced in any report.

### 5. Access limitations (what prevents definitive conclusions)

| Limitation | Effect |
|---|---|
| Only 7 days of production billing; Jul–Sep contain $0–3 of unrelated test usage | run rate is proven by arithmetic, not by a monthly bill; no month-over-month comparison for production exists |
| Credit expiry / grant details not exposed via API | cannot state when credits would lapse regardless of consumption |
| Cost Explorer resource-level (per-resource ID) and rightsizing data not enabled; Compute Optimizer not opted in | per-task/per-instance cost and AWS's own right-sizing signal unavailable; used CloudWatch + list prices instead |
| No load or failure test was run (rule: no live scaling tests) | scale-out/scale-in behaviour is **unproven**; graceful shutdown is code-read only |
| `me-south-1` unreachable | that region's resources could not be swept; billing shows no `me-south-1` usage |
| GitHub Environments/variables/reviewers not readable from AWS | CI approval gates verified from workflow YAML only |
| GuardDuty trial | post-trial cost not observable until ≈ 2026-11-07 |
| Production traffic provenance | unknown whether real tenants are using this stack; the access-log sample suggests not |
| Fargate Spot, Savings Plan, RI pricing not returned | those options are described, not priced |

### 6. Terraform plan details

`terraform plan -input=false -lock=false -no-color -refresh=true` in `infra/terraform/environments/production` with `TF_VAR_account_id=<account-id>`, existing `.terraform` directory, remote S3 backend. Read-only on AWS (no state lock taken; same flags as the CI plan job). No `-out` file was written, no apply. The `Ziyarati-back` working tree was clean at `daf8b95` (= `origin/master`, the deployed image tag), so the plan reflects committed code. (An earlier draft of this report said the repository had no commits; that referred to the parent folder `D:\projects\Ziyarati-full`, which is not the repository.) Output was reduced to resource addresses and action counts; plan text was not retained.

### 7. Validation of the audit itself

- Totals reconciled: per-service sum for Oct 1–14 ($77.30) = daily sum ($77.30) = usage-type sum for the sampled five days ($69.4 / 5 = $13.88).
- Unit rates derived from the bill (e.g. NAT $12.48 / 240 h = $0.052/h) equal the Pricing-API list values, confirming list pricing applies to this account (no private pricing).
- Autoscaling `RunningTaskCount` max 4 matches the 14 API task-definition revisions in 7 days (rolling deployments at 200 %), not scale-out (no scaling activity).
- Limits of this check: Cost Explorer data for 2026-10-14 was partial at query time; the five-day average excludes it.
