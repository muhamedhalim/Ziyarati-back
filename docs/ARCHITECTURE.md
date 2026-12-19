# Backend architecture

How the ZiyaraTech backend (`Ziyarati-back`) is put together at runtime: the process roots, the request pipeline, tenancy, the async backbone and the durability contract. Module-by-module detail is in [BACKEND_REFERENCE.md](BACKEND_REFERENCE.md), data in [DATABASE.md](DATABASE.md), AWS in [../infra/docs/ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md).

Last verified against the code: **2026-12-19**, backend `master` @ `cfaa1ffe`. Labels follow [README.md](README.md#verification-labels).

## 1. Stack and shape [VERIFIED]

A multi-tenant clinic SaaS backend. It is a **modular monolith**: NestJS 11, TypeORM 1.0, PostgreSQL 17 with pgvector, and BullMQ 5 on Redis/Valkey through ioredis. One image runs on Node 24 (`.nvmrc` 24.22.1; `package.json` engines `^22.23.4 || >=24.22.1 <25`).

| Item | Count (2026-12-19) | Source |
|---|---|---|
| Feature modules | 67 folders in `src/modules/`, holding 70 Nest `*.module.ts` files (`entitlements/` is a plain library). There are 13 more infrastructure modules elsewhere: app, worker, queue, health, metrics, core scopes, crypto, schema guard, seed. | `src/modules/*`, `src/**/*.module.ts` |
| Controllers / services | 221 / 462 | `find src -name '*.controller.ts'` / `'*.service.ts'` |
| Entities | 246 entity classes in 248 files, 28 domain folders | `src/entities/*` |
| Migrations | 307 | `src/migrations/*` |
| Queues / processors | 33 queue names, 29 processors (in 27 files) | `src/queue/queue.constants.ts`, `src/worker/processors/` |
| Repeatable (cron) jobs | 40 registrations | `src/worker/schedule-registrar.service.ts` |
| Roles / permissions | 11 roles, 192 permissions | `src/rbac/rbac.constants.ts` |

## 2. Process roots [VERIFIED]

All roots are built from **one image**. That is deliberate: separate images could drift apart.

| Root | Entry | Responsibility |
|---|---|---|
| API | `src/main.ts` → `dist/src/main.js` | HTTP under `/api/v1` and Socket.IO namespace `/ai`. Enqueues jobs; never consumes them. |
| Worker | `src/worker.ts` → `dist/src/worker.js` | `NestFactory.createApplicationContext(WorkerModule)`, with no HTTP adapter. Runs the BullMQ processors, the repeatable-job registrar, the outbox relay and the queue monitor. Serves Prometheus only, on `WORKER_METRICS_PORT` (default 9091). |
| Migrate | `src/migrate.ts` → `dist/src/migrate.js` | One-shot `run` / `show` / `revert`. In production it runs as a separate ECS task before each rollout. See [OPERATIONS.md §3](OPERATIONS.md#3-migrations). |
| CLI jobs | `src/*-run.ts`, `src/tenant-offboard.ts`, `src/credentials-reencrypt.ts`, `scripts/*.ts` | Operator tasks. See [OPERATIONS.md §7](OPERATIONS.md#7-operator-cli-jobs). |

**Worker roles.** `WORKER_ROLE` (`src/worker.module.ts`, `queuesForRole()` in `queue.constants.ts`) controls which queues a worker consumes:
- `all`: every queue.
- `critical`: everything except `campaigns.processRecipient`.
- `dispatch`: only `campaigns.processRecipient`.

Production must set the role explicitly; the boot fails if it is unset. Terraform sets `all` (`modules/platform/variables.tf` default; it is not overridden in `environments/production`).

**API clustering.** The API can fork in-process workers (`src/cluster-bootstrap.ts`, `API_CLUSTER_WORKERS`). The code default is 1, and production scales by adding tasks, not in-task workers.

```mermaid
flowchart LR
  subgraph Clients
    FE[Next.js frontend<br/>same-origin /api rewrite]
    PARTNER[Integration partners<br/>API keys]
    HOOKS[Provider webhooks<br/>Tap · Meta · Wafeq · partners]
    PAT[ZiyaraBooking patients]
  end
  subgraph API["API root (main.ts)"]
    MW[middleware chain] --> GUARDS[7 global guards] --> CTRL[controllers] --> SVC[services]
    WS[Socket.IO /ai<br/>RedisIoAdapter]
  end
  subgraph Worker["Worker root (worker.ts)"]
    REG[ScheduleRegistrar<br/>40 repeatables]
    RELAY[OutboxRelay]
    QMON[QueueMonitor]
    PROC[29 processors]
  end
  MIG[Migrate task]
  DB[(PostgreSQL 17<br/>+ pgvector)]
  R[(Redis / Valkey<br/>queues · locks · rate limits · cache · socket adapter)]
  EXT[OpenAI · Tap · Meta Graph · SES · SMS · Wafeq · NPHIES · Geoapify · S3]
  FE --> MW
  PARTNER --> MW
  HOOKS --> MW
  PAT --> MW
  FE -.-> WS
  SVC --> DB
  SVC -- enqueue --> R
  SVC -- outbox row --> DB
  RELAY -- claim PENDING --> DB
  RELAY -- publish --> R
  R -- consume --> PROC
  PROC --> DB
  PROC --> EXT
  SVC --> EXT
  WS --> R
  MIG --> DB
```

## 3. HTTP request pipeline [VERIFIED]

`src/main.ts` sets up the following, in order:

1. `NestFactory.create(AppModule, { rawBody: true })` with the structured root logger, fatal-error handlers and provider instrumentation.
2. A dedicated body parser for the Meta webhook path (`metaWebhookBodyParser`), so the HMAC is checked over the raw bytes.
3. Trust proxy (`TRUST_PROXY_HOPS`) and client-address resolution. The client address is trusted only from an edge that presents `EDGE_PROXY_TOKEN` (`src/config/trust-proxy.ts`).
4. HTTP observability middleware (metrics and access log; client IP truncated by default, `LOG_ACCESS_CLIENT_IP`).
5. `compression()`, and a guard that rejects Brotli request bodies.
6. `requestContext`, then an AsyncLocalStorage scope per request (`TenantContextService.run`) that carries the correlation id.
7. `AllExceptionsFilter`, which produces the canonical error shape (`src/common/errors`, `src/common/filters`).
8. `cookie-parser`, and CORS from the `FRONTEND_ORIGIN` allow-list (`src/config/cors-origins.ts`).
9. The global prefix `api/v1` and `GlobalValidationPipe` (`src/common/pipes`).
10. API docs, mounted only when enabled (`ENABLE_API_DOCS` → `/docs`, `ENABLE_INTEGRATION_DOCS` → `/docs/integrations`; `src/config/api-docs.ts`), plus developer docs and security headers (`src/config/security-headers.ts`).
11. A plain liveness handler at `/api/v1/health`, and the root route.
12. `RedisIoAdapter` for Socket.IO, so every API task shares rooms.
13. HTTP server timeouts (`src/config/http-timeouts.ts`), then listen on `0.0.0.0:$PORT` (default 3000). `SIGTERM`/`SIGINT` close the app, which drains the producers and flushes tracing.

**Global guards** (`src/app.module.ts`, `APP_GUARD`, in registration order):

| # | Guard | Purpose |
|---|---|---|
| 1 | `MarketplaceThrottlerGuard` | Rate limiting (`@nestjs/throttler`, Redis-backed failsafe storage) |
| 2 | `JwtAuthGuard` | Authentication. Staff JWT from the `access_token` cookie; a Bearer header is accepted only outside production. `@Public()` routes skip it, except that `@ApiKeyRoute()` routes are authenticated by `ApiKeyAuthGuard` and `@PatientRoute()` routes by the patient access guard. |
| 3 | `CsrfGuard` | Double-submit cookie check on state-changing requests that carry the auth cookie |
| 4 | `PasswordChangeGuard` | Blocks a principal with a pending forced password change |
| 5 | `MaintenanceGuard` | Platform maintenance mode and suspended tenants |
| 6 | `SubscriptionAccessGuard` | Billing lock (trial ended, subscription lapsed) |
| 7 | `FeatureGuard` | Plan feature entitlement (`@RequireFeature`) |

Two guards are opt-in per controller or route: `ActiveTenantGuard` and `PermissionsGuard` / `RolesGuard` (`@RequirePermissions`, `@RequireAnyPermission`, `@Roles`). Other route-level guards include `MfaStepUpGuard`, `IntegrationScopeGuard`, `UploadRateLimitGuard` and `PrivacyLockPolicyGuard`.

There are two global interceptors: `TenantContextInterceptor` (`src/core/tenant-context/tenant-context.module.ts`) and `ApiLoggingInterceptor` (`src/modules/platform/platform.module.ts`). Security details are in [SECURITY.md](SECURITY.md).

```mermaid
sequenceDiagram
  participant C as Client
  participant M as Middleware
  participant G as Global guards 1-7
  participant I as TenantContextInterceptor
  participant H as Controller → Service
  participant DB as PostgreSQL
  participant Q as Redis/BullMQ
  C->>M: HTTPS /api/v1/... (cookies + X-CSRF-Token)
  M->>M: client IP, metrics, ALS scope, CORS
  M->>G: route matched
  G-->>C: 401/403/423/429 on refusal
  G->>I: principal resolved
  I->>I: fill tenant/branch/principal in ALS
  I->>H: validated DTO (GlobalValidationPipe)
  H->>DB: tenant-predicated queries / transaction
  H->>Q: enqueue (or outbox row in the same tx)
  H-->>C: JSON (errors via AllExceptionsFilter)
```

## 4. Tenancy model [VERIFIED]

- **One database, shared schema.** Tenant-owned rows carry a tenant column. `src/core/tenant-context/tenant-context.service.ts` holds the request or job principal in a single AsyncLocalStorage store. `TenantContextInterceptor` fills it after authentication, and worker jobs run inside `src/queue/tenant-context.runner.ts`.
- **Isolation is enforced by the application, not by the database.**
  - Services filter by tenant.
  - `src/tenant-predicate-invariant.spec.ts` checks that every raw SQL template that touches a tenant-owned table carries a tenant predicate. Exceptions are recorded with a reason in `src/tenant-predicate.baseline.json`.
  - Route guards are pinned by `test/security/*`.
- **Row-level security: [NOT IMPLEMENTED].** `DB_RLS_CONTEXT` (default `off`; `src/config/rls-context.ts`) only *tells* PostgreSQL the tenant (`app.tenant_id` / `app.rls_scope`). No migration creates a policy or enables RLS on any table.
- Branch and staff scoping are layered on top of tenancy: `src/core/branch-scope`, `src/core/staff-scope`, and the ABAC permissions such as `appointments.read_own`.
- **Workers.** Repeatable sweeps run with `tenantId: null` and fan out per-tenant jobs through `src/worker/worker-tenants.service.ts`, so each tenant's work is scoped and retries independently. Job payloads are checked by `src/queue/job-payload-validator.ts` and `worker-authorization.service.ts`, and PII is redacted from them (`job-pii-redaction.ts`).

## 5. Async backbone [VERIFIED]

**Queues.** There are 33 names in `QUEUE` (`src/queue/queue.constants.ts`), grouped as follows:

| Group | Queues |
|---|---|
| Messaging | `notifications`, `whatsapp-outbound`, `whatsapp-webhook`, `whatsapp-media`, `email`, `workflow` |
| Campaigns | `campaigns.launch` → `campaigns.fanout` → `campaigns.processRecipient`, plus `campaigns.maintenance` |
| Money | `payments`, `refunds`, `settlements`, `subscriptions` |
| Platform | `ai`, `analytics`, `platform`, `usage-report`, `storage-purge` |
| Integrations | `webhooks.deliver`, `integration.import`, `integration.sync`, `integration.inbound`, `integration.maintenance` |
| Regulated | `nphies-outbound`, `nphies-poll`, `nphies-inbound`, `nphies-maintenance`, `zatca` |
| Dead letter | `notifications.dlq`, `whatsapp.dlq`, `campaigns.dlq`, `webhooks.dlq`. These have no consumer; recovery jobs and admin endpoints re-drive them. |

**Producers and consumers.** The API registers producer-only queue handles (`src/queue/producer-queues.ts`). Processors exist only in the worker (`src/worker/processors/*.processor.ts`, 29 `@Processor` declarations).

**Repeatable jobs.** `ScheduleRegistrar` registers 40 repeatable jobs at worker start. Registration is idempotent through BullMQ repeat keys, and it is retried with backoff while Redis is unreachable. The cron times are UTC; business dates are resolved in the clinic's zone (default Asia/Riyadh, see [timezone-saudi-standard.md](timezone-saudi-standard.md)). The jobs cover:
- analytics reports and aggregation;
- settlements, and the subscription renewal check, renewal billing and unpaid expiry;
- the refund reaper, payment and provider reconciliation, and the unpaid-booking slot release;
- the notification reaper and the integration and campaign-DLQ recovery;
- AI memory, tool-call retention, quota-reservation recovery and batch polling;
- log, token and retention cleanups;
- waitlist, queue-day close, birthdays, free-access and trial sweeps, service promotions, recurring expenses, notification rules and scheduled campaign launch;
- the WhatsApp template reconcile;
- the ZATCA reconcile and the NPHIES sweeps (polling fan-out, outcome-unknown, certificate expiry).

**Transactional outbox.** Some state changes write an `outbox_jobs` row in the same transaction. `src/worker/outbox-relay.service.ts` publishes them in three phases:
1. It claims a batch `PENDING → PUBLISHING` in a short transaction.
2. It publishes to BullMQ with no database lock held, using `dedupe_key` as the job id.
3. It marks each row `PUBLISHED`, or reschedules it with exponential backoff (1 s to 5 min), or parks it as `FAILED` when attempts run out.

**Redis usage.** Redis holds the BullMQ state, so it must run with `noeviction`. Production asserts this through `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC`. Redis also backs:
- distributed locks (`distributed-lock.service.ts`);
- per-tenant token buckets in Lua (`tenant-rate-limiter.service.ts`, used on every campaign send);
- fixed-window limiters, throttler storage that fails safe when Redis is down (`failsafe-throttler-storage.ts`), caches, and the Socket.IO adapter.

```mermaid
flowchart LR
  A[Service writes business row<br/>+ outbox_jobs PENDING<br/>same transaction] --> B[OutboxRelay: CLAIM<br/>PENDING→PUBLISHING]
  B --> C[PUBLISH to BullMQ<br/>jobId = dedupe_key]
  C --> D{ok?}
  D -- yes --> E[PUBLISHED]
  D -- no --> F[PENDING + backoff<br/>or FAILED when exhausted]
  C --> P[Processor in worker] --> X[Provider call guarded<br/>by DB claim / unique key]
```

## 6. Realtime [VERIFIED]

`src/modules/ai-realtime/ai-realtime.gateway.ts` is the `@WebSocketGateway({ namespace: '/ai' })`. CORS on the socket uses the same allow-list as HTTP (`WS_ALLOWED_ORIGINS`). The gateway handles:
- `join` / `leave` / `typing` / `seen`;
- presence updates and snapshots;
- `handover`, and `agent:reply` (staff only; the permission is checked inside the gateway because sockets bypass REST guards);
- `message` (the AI booking assistant and live chat).

`RedisIoAdapter` fans events out across API tasks. Sessions are revalidated periodically.

## 7. Durability and idempotency contract [VERIFIED]

Queues, retries, stalled-job redelivery, restarts and provider webhook redelivery are all **at least once**. Every business effect is therefore guarded by a database claim or a unique key, and a job id is never the only idempotency mechanism.

| Flow | Guard |
|---|---|
| Campaign recipient | Atomic claim, and `send_attempted` set before the provider call. Stale attempts are parked (`parkStaleAttempts`). |
| Template or notification send | `notification_logs.send_attempted`. A stale SENDING row with an attempt becomes `SEND_UNCERTAIN`. |
| Manual template send, staff reply | Client `Idempotency-Key` (`source_ref`, `messages.client_key`); a replay returns the stored result. |
| Refund | Client `idempotencyKey` (one per dialog). |
| Tap webhooks / payments | Row lock and a unique webhook-event insert in one transaction, plus Tap `reference.idempotent`. |
| DLQ replay | Fresh job id; refused for recipients whose outcome is unknown. |
| Recovery re-enqueue | `QueueService.requeueDeterministic` clears a retained finished job first. |
| Sweeps | Windowed job ids (e.g. `analytics-aggregate-{tenant}-{hour}`), and Redis locks where a sweep calls a provider. |

**WhatsApp has no send-idempotency key at Meta, so a send is attempted at most once automatically.**
- An ambiguous result (a timeout after connecting, a 5xx, Meta error 131000, or a 2xx with no message id) becomes **outcome unknown**: `SEND_UNCERTAIN`, or campaign `outcome_uncertain`.
- An outcome-unknown send is surfaced by the log event `whatsapp.send.uncertain`, the metric `external_outcome_unknown_total` and the CloudWatch alarm `warning-send-outcome-unknown` (`infra/terraform/modules/monitoring/logs.tf`). A person resolves it.
- Definite refusals (the request never left, 4xx, throttling) are retried.

Real-Postgres/Redis e2e tests prove this: `test/campaign-send-once`, `dlq-replay-idempotency`, `refund-concurrency`, `tap-webhook`, `payment-idempotency` and `reminder-worker-recovery` (`.e2e-spec.ts`).

Known gaps [PARTIALLY VERIFIED]:
- `Idempotency-Key` on manual sends is unit-tested only.
- Handover and socket replies send without a key.
- An uncertain staff reply has no persistent marker.
- Queue complete/no-show compensation is not addressed.

## 8. Key data-level invariants

Each money, availability or send invariant has an application check **and** a database guarantee. Examples:
- Double booking is blocked by a `btree_gist` `EXCLUDE` constraint behind `AvailabilityService.assertBookable`.
- Webhook dedup uses partial unique indexes.
- Payment and refund ledgers reconcile against each other.

The list and the evidence are in [DATABASE.md §4](DATABASE.md#4-database-level-invariants-verified).

## 9. Where to start reading the code

1. `src/main.ts`, `src/app.module.ts` (pipeline, guard stack), `src/worker.ts`, `src/worker.module.ts`.
2. `src/rbac/rbac.constants.ts`: the whole authorization contract.
3. `src/core/tenant-context/*`: how tenant identity flows through HTTP and jobs.
4. `src/queue/*` and `src/worker/*`: the async backbone.
5. `src/entities/enums.ts`: the lifecycle state machines.
6. Flow anchors: `modules/appointment/appointment.service.ts` (booking), `modules/payments/payment-webhook.service.ts` (payment truth), `modules/campaigns/` (send pipeline), `modules/ai/` and `modules/ai-orchestrator/` (AI turn).

## Related

- [BACKEND_REFERENCE.md](BACKEND_REFERENCE.md): modules and business logic.
- [SECURITY.md](SECURITY.md): authentication, authorization, isolation.
- [OPERATIONS.md](OPERATIONS.md): configuration, observability, runbooks.
- [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md): why it is built this way.
