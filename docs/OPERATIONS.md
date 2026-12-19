# Backend operations

This is the operator reference for running the backend. It covers the process roots, configuration, migrations, observability, queues, operator jobs and troubleshooting. The AWS pipeline and its infrastructure are in [../infra/docs/DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md) and [../infra/docs/ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md). Step-by-step procedures are in the runbooks listed in [README.md](README.md#runbooks).

Everything here was checked against the code and Terraform on **2026-12-19** at `cfaa1ffe`. Production values marked "TF-defined" come from `infra/terraform/environments/production/terraform.tfvars`; nobody has read them back from the running service. The labels are explained in [README.md](README.md#verification-labels).

`.env.example` documents every variable one by one. The authoritative schema, defaults and boot-time refusals are in `src/config/env.validation.ts`.

## 1. Process roots and image [VERIFIED]

One image, three entry points:

| Root | Command | Notes |
|---|---|---|
| API | `node dist/src/main.js` | HTTP and WebSocket on `0.0.0.0:$PORT` (default 3000). Enqueues jobs; never consumes them. |
| Worker | `node dist/src/worker.js` | Runs the BullMQ processors, the schedule registrar, the outbox relay and the queue monitor. Its only listener is Prometheus on `WORKER_METRICS_PORT` (default 9091). Needs `WORKER_ROLE`: `all` \| `critical` \| `dispatch`. **Never set `WORKER_ROLE` on the API.** |
| Migrate | `node dist/src/migrate.js run\|show\|revert` | One-shot; exits 0 or 1. |

The image itself:
- It is multi-stage (deps → build → prod-deps → runtime) and runs as the non-root `node` user.
- `tini` is PID 1, so `SIGTERM` reaches the shutdown handlers.
- It has a `HEALTHCHECK` on `GET /api/v1/health`.
- The RDS CA bundle is baked in (`/app/certs/rds-global-bundle.pem`).

**Local development:**
- `npm run dev` starts the API and the worker with watch mode (`concurrently`).
- `docker-compose.yml` provides Postgres (`pgvector/pgvector:pg18`) and Redis.
- For a production-shaped stack, use `docker-compose.prod.yml`. It needs `deploy/generate-local-tls.sh` for a TLS Postgres:
  1. `docker compose -f docker-compose.prod.yml run --rm migrate`
  2. `docker compose -f docker-compose.prod.yml up -d api worker`
- **Warning:** the root `.env` points at a developer database. `dotenv` loads it for Jest as well, so run test suites from a copy of the repository that has no `.env`.

**Shutdown.** Both roots call `app.close()` on `SIGTERM`/`SIGINT`. The worker then drains in-flight jobs, and both close Redis and Postgres. The clustered API primary waits up to 25 s for its forks. ECS `stopTimeout` is 60 s for the API and 90 s for the worker (`infra/terraform/modules/ecs/main.tf`).

## 2. Configuration

### 2.1 Required in production [VERIFIED: enforced at boot]

| Variable | Rule |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Postgres with pgvector |
| `REDIS_URL` | `rediss://…` in AWS |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Two different high-entropy values |
| `CREDENTIALS_ENCRYPTION_KEY` | Decodes to exactly 32 bytes. Rotate only with `npm run credentials:reencrypt`, using `_PREVIOUS` during the switch. |
| `FRONTEND_ORIGIN` | Comma-separated origins (the CORS and socket allow-list) |
| `AUTH_REGISTER_OWNER_ENDPOINT_CEILING` | Integer. TF-defined `60`. |
| `DB_SSL_CA` **or** `DB_SSL_CA_CERT` | Exactly one |
| `WORKER_ROLE` | Worker only |
| Tap: `TAP_ENV`, `TAP_MERCHANT_ID`, the active secret key, `TAP_WEBHOOK_URL` | When `PAYMENT_PROVIDER=tap` |
| Meta: `META_APP_ID`, `META_APP_SECRET`, `META_EMBEDDED_SIGNUP_CONFIG_ID`, `META_WEBHOOK_VERIFY_TOKEN` | All four or none |
| `S3_BUCKET` + region; `SES_REGION`/`AWS_REGION`, `EMAIL_FROM` | When storage or email is on. The task role authenticates; there are no static keys. |
| `METRICS_TOKEN` | Without it `/metrics` answers 401 |

**Must be off in production.** The app refuses to boot with `TYPEORM_SYNCHRONIZE=true`, `TYPEORM_LOGGING=true`, `AUTH_EXPOSE_RESET_TOKEN=true` or `CSRF_ALLOW_LEGACY_TOKEN=true`. Keep `ENABLE_API_DOCS` off, and do not set the `INTEGRATION_*` test or insecure flags. `ENABLE_INTEGRATION_DOCS` is a deliberate publishing decision; it exposes only the partner routes.

**Every job variable must also be set on the worker.** A job reads its configuration in the worker, not in the API. In 2026-09 email failed for weeks because only the API had `EMAIL_FROM`.

### 2.2 Production switches (TF-defined)

| Area | Setting |
|---|---|
| Migrations | `MIGRATIONS_ON_BOOT=false`; the deploy's migrate task owns the schema |
| Payments | `PAYMENT_PROVIDER=tap`, `TAP_ENV=live`; `TAP_RECURRING_ENABLED` and `TAP_BOOKING_PAYMENTS_ENABLED` = `false` |
| Security | `FIELD_ENCRYPTION_MODE=on` (KMS alias); `MALWARE_SCAN_MODE=require-clean`; MFA enforcement and step-up are **commented out** |
| Proxy | `TRUST_PROXY_HOPS=1` (`modules/platform/main.tf`); the `EDGE_PROXY_TOKEN` secret is present |
| Redis | `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC=true` (`noeviction` is set in the parameter group) |
| AI | `AI_MINIMIZER_ENABLED=true`, `AI_VISION_ENABLED=false` |
| Retention | Email logs 365 d, WhatsApp webhooks 90 d, notification variables 90 d, AI transcripts 365 d |
| Not set (code defaults apply) | `NPHIES_ENVIRONMENT=disabled`, `WAFEQ_ZATCA_MODE=disabled`, `SMS_PROVIDER=noop`, `PATIENT_OTP_ENABLED=false`, `ATTRIBUTION_ENABLED=false` |

Secrets come from AWS Secrets Manager (`app_secret_keys` in tfvars). Their values are never in the repository or this document. How they are created and rotated: `infra/runbooks/secret-rotation.md`, `valkey-token-rotation.md`, and [SECURITY_DATASTORE_PRODUCTION.md](SECURITY_DATASTORE_PRODUCTION.md).

### 2.3 Networking facts [VERIFIED]

- **Edge path.** The browser calls the Vercel frontend, which proxies `/api` to the ALB and adds `EDGE_PROXY_TOKEN`; the ALB forwards to the API tasks.
  - `TRUST_PROXY_HOPS=1` makes `req.ip` the client address appended by the ALB.
  - The client address is taken from the edge header only when the token matches (`src/config/trust-proxy.ts`).
  - The ALB must run X-Forwarded-For in `append` mode (`infra/terraform/modules/alb`).
- **Health probes.** `GET /api/v1/health` is liveness and touches no datastore. `GET /api/v1/system/health/readiness` checks Postgres, Redis and the schema guards, and answers 503 when degraded.
- **Cookies.** `Secure` follows `NODE_ENV=production`. Same-origin deployments use `COOKIE_SAMESITE=lax`. Leave `COOKIE_DOMAIN` unset, or set it to a bare hostname. `CSRF_COOKIE_DOMAIN` shares only the readable CSRF cookie.
- **Shared Redis.** Set `QUEUE_ENV_PREFIX` if two environments ever share one Redis database.

## 3. Migrations

- **Production.** The deploy runs `migrate.js run` as a one-off ECS task **before** rolling the services (`infra/scripts/ecs-deploy.sh`, called from `.github/workflows/deploy-aws.yml`). The services do not migrate on boot.
- **Development.** With the default `MIGRATIONS_ON_BOOT=true`, the API and worker apply pending migrations at start.
- **Locking.** Every run takes a Postgres advisory lock, polled with a deadline, so two processes never migrate at once and none hangs.
- **Transactions.** `migrationsTransactionMode: 'each'` (`src/config/data-source.ts`). Each migration commits on its own, which `CREATE INDEX CONCURRENTLY` and `ALTER TYPE … ADD VALUE` require.
- **Backward compatibility.** A migration must not break the image that is still running during the rollout. Long or locking DDL must follow [../infra/docs/MIGRATIONS-BOUNDED.md](../infra/docs/MIGRATIONS-BOUNDED.md).
- **Checks before merging:**
  - `npm run migration:verify` (throwaway database: up from empty, then down);
  - `npm run schema:drift-check`;
  - `node scripts/extract-schema.js` to refresh the snapshot.
- **pgvector:**
  - In production the migration **fails** if the extension is not installed. Outside production it warns and skips; RAG then falls back to keyword search.
  - `AI_PGVECTOR_ENABLED=false` opts out in any environment.
  - RDS 17 ships pgvector. Installing it once needs `CREATE EXTENSION vector` by an `rds_superuser`.
  - CI checks it before and after migrating (`scripts/ci/require-pgvector.js pre|post`).
  - CI must use the production Postgres major version; `src/config/ci-workflow-pgvector.spec.ts` enforces this.
- **Rollback.** `migrate.js revert` undoes only the latest migration. The normal rollback is the previous image; migrations are expand-only, so it can run against the new schema.

More on the schema in [DATABASE.md §3](DATABASE.md#3-schema-change-workflow-verified).

## 4. Observability [VERIFIED as defined]

| Signal | Where |
|---|---|
| Logs | Structured JSON on stdout (`src/common/logging/structured-logger.ts`; `LOG_FORMAT` is forced to `json` when deployed; `LOG_LEVEL`). They go to CloudWatch log groups `/ziyaratech/<env>/{api,worker,migrate,ops}`, KMS-encrypted, with `log_retention_days` defaulting to 30. Privacy rules: [SECURITY.md §7](SECURITY.md#7-data-protection). |
| Metrics | Prometheus. API: `GET /api/v1/metrics`. Worker: `:9091/metrics`. Both need `METRICS_TOKEN` (`src/metrics/*`). |
| Traces | OpenTelemetry. Opt-in: `OTEL_ENABLED` and `OTEL_EXPORTER_OTLP_*`, with collector hosts allow-listed (`src/common/logging/tracing*.ts`). Not enabled in the production tfvars. |
| Alarms | CloudWatch alarms and log metric filters in `infra/terraform/modules/monitoring/`, including the deployment alarms, rate-limit alarms, the P1 canary and `warning-send-outcome-unknown`. Routing is described in [../infra/docs/ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md). |
| Platform console | `platform/monitoring` (queues, logs, storage), `platform/ai-monitoring`, `platform/email-logs`, `platform/webhook-logs`, `platform/api-logs` (`PLATFORM_API_LOG_ENABLED=false` in production) |

Use log event names (`event` fields from `src/common/logging/log-events.ts`) when searching CloudWatch Logs Insights.

## 5. Queues and background jobs [VERIFIED]

- **Topology.** The queues, the outbox and the schedule are described in [ARCHITECTURE.md §5](ARCHITECTURE.md#5-async-backbone-verified).
- **Failures.**
  - Permanent failures (`UnrecoverableError`: a bad recipient, missing tenant configuration) fail after one attempt. Transient errors retry with backoff.
  - `QueueMonitor` logs every final failure.
  - Failed email jobs are kept for 6 hours (PII). `email_logs` holds the per-message outcome; `SENT` means SES accepted the message.
- **Dead-letter queues:**
  - WhatsApp: `admin/whatsapp/dlq`. Campaigns: `admin/campaigns/dlq`. Both are super-admin only.
  - Outbound webhooks: `platform/webhooks/deliveries/:id/replay` and `platform/webhook-logs/:id/retry`.
  - Notifications are reaped every minute, and campaign DLQ recovery runs every 5 minutes.
  - A replay gets a fresh job id and is refused for unknown-outcome sends.
- **Stuck work.** The support console `platform/support/jobs` lists failed and delayed jobs per clinic, sanitised.
- **Uncertain WhatsApp sends** are never retried automatically. They show as `SEND_UNCERTAIN` / `outcome_uncertain` and raise `warning-send-outcome-unknown`, and a person resolves them.
- **Scaling.** A larger deployment can split the worker into a `critical` service and a `dispatch` service, each with its own `WORKER_DB_POOL_MAX`. Production runs one `all` service (1–3 tasks).
- **Database connections.** Total connections per API task are `API_CLUSTER_WORKERS × API_DB_POOL_MAX`. Size this against Postgres `max_connections`.

## 6. Deploying and rolling back

| Workflow | What it does |
|---|---|
| `.github/workflows/deploy-aws.yml` | A push to `master` or a manual run builds, typechecks, tests and builds the image. Then it checks the release approval, the security scan and the production gate. After the required reviewer approves the `production` environment, it pushes the immutable SHA tag to ECR and runs `infra/scripts/ecs-deploy.sh`: scan gate → migrate task → service rollout → bounded wait → image and smoke verification. |
| `terraform.yml` | Plans infrastructure changes and applies them through a separate approval. |
| `staging-power.yml` | Starts and stops the on-demand staging environment. |

Pull requests only validate; they never touch AWS.

**Rollback.** Run `deploy-aws` manually with `image_tag=<previous sha>`. The `last-good-sha` SSM parameter records the last verified image. The full pipeline description is in [../infra/docs/DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md).

**Tap switch-on.** The Tap flags ship off. Turning them on is a staged procedure (`infra/runbooks/tap-payments-rollout.md`). Never change `PAYMENT_PROVIDER` in the same release as the code that needs it.

The read-only preflight `node dist/src/tap-preflight.js` runs as a one-off task with the API task definition. Its flags are `--expect-active`, `--expect-env=live|sandbox`, `--expect-flags-off`, `--probe-webhook`, `--no-frontend` and `--timeout-ms=N`. It prints `TAP_PREFLIGHT_OK` or `TAP_PREFLIGHT_FAIL` and never prints a secret.

## 7. Operator CLI jobs

Run each job as a one-off ECS task, or locally against a non-production database. All are in `package.json`.

| Command | Purpose |
|---|---|
| `npm run migration:run\|show\|revert` | Migrations (§3) |
| `npm run seed` | Provision the super admin once (`ADMIN_EMAIL` / `ADMIN_PASSWORD` for that run only). Keep `SEED_ON_STARTUP=false`. |
| `npm run retention:run` | Retention sweep, on demand |
| `npm run field-encryption` | Encrypt or backfill the national-id fields and blind indexes |
| `npm run credentials:reencrypt` | Re-encrypt stored provider credentials after a key rotation |
| `npm run nphies:evidence-rotate` | Re-wrap NPHIES evidence under a new key |
| `npm run tenant:offboard` | Off-board a clinic |
| `npm run trial-plans:cleanup`, `demo-data:reset` | Platform data hygiene. The demo reset is dry-run by default. `--apply` needs `--confirm-demo-reset` and `--confirm-database <name>`. |
| `npm run ai-knowledge:upgrade-templates` | Upgrade the AI knowledge templates |
| `npm run storage:ledger` | Storage usage ledger |
| `npm run ai:diagnose-usage`, `services:diagnose-bookability`, `providers:profile-report` | Read-only diagnostics |
| `npm run analytics:rebuild-reports`, `sales:backfill*`, `invoices:rederive-balances`, `refunds:backfill-completed-at`, `payout-fee-expenses:backfill`, `treasury:propose-clearing-openings`, `compensation:migrate-agreements` | Finance and analytics backfills. They dry-run by default; see [runbooks/finance-scripts.md](runbooks/finance-scripts.md). |
| `npm run zatca:stage`, `tax-invoicing:switch`, `zatca:sim-spike` | ZATCA operations; see [runbooks/zatca-einvoicing.md](runbooks/zatca-einvoicing.md) |
| `npm run service-categories:import` | Import the service category directory |
| `node dist/src/tap-preflight.js` | Tap configuration preflight (§6) |

## 8. Troubleshooting

| Symptom | First checks |
|---|---|
| The API fails to boot | Read the `❌ Env validation error` line in `/ziyaratech/<env>/api`; it names the variable. Also check that the migrate task succeeded, and look at the advisory-lock timeout message. |
| Jobs are not processed | Is the worker running with the right `WORKER_ROLE`? Check Redis reachability, and the queue depths in `platform/monitoring`. Was the variable the job needs set on the **worker**? |
| Emails are not delivered | Look at the `email_logs` status. Check the SES suppression list and the SQS feedback queue (`SES_FEEDBACK_QUEUE_URL`). Check `EMAIL_FROM` on the worker. |
| WhatsApp sends fail | Template status (refresh it), and whether the sender WABA matches the template's WABA. Check the number's `registration_status`, the WABA payment method (error 131042), and any uncertain sends. |
| Readiness answers 503 | Look at the `database` / `redis` / `schemaGuards` fields; a schema guard means the database drifted from the migrations. |
| 429 for real users | The WAF rate rules (block mode), the per-route throttles, and whether `EDGE_PROXY_TOKEN` and `TRUST_PROXY_HOPS` agree. If they do not, every user shares one IP bucket. |
| Unexpected logouts | Refresh-token concurrency metrics (`concurrent_refused`). See [AUTH_CONCURRENCY_GC_AUDIT.md](AUTH_CONCURRENCY_GC_AUDIT.md). |
| AI turns time out | `AI_INTERACTIVE_TURN_DEADLINE_MS`, `OPENAI_STREAM_IDLE_TIMEOUT_MS`, the model circuit breaker, and the quota reservations in `platform/ai-monitoring` |

For incidents, see [../infra/docs/INCIDENT-RESPONSE.md](../infra/docs/INCIDENT-RESPONSE.md) and `infra/runbooks/on-call.md`.
