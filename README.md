# ZiyaraTech Backend (`ziyarati-back`)

The backend for **ZiyaraTech**, a multi-tenant SaaS platform for running medical clinics. It is a NestJS API and a separate BullMQ worker. Both are backed by PostgreSQL (with pgvector) and Redis, and they run on AWS ECS Fargate.

The web frontend (Next.js) lives in the sibling repository **`Ziyarati-font`** and is deployed on Vercel. This repository holds the API, the background worker, database migrations, and the AWS infrastructure as code (`infra/terraform`).

---

## Table of contents

1. [Project overview](#1-project-overview)
2. [Architecture](#2-architecture)
3. [Technology stack](#3-technology-stack)
4. [Prerequisites](#4-prerequisites)
5. [Installation and setup](#5-installation-and-setup)
6. [Environment variables](#6-environment-variables)
7. [Running the application](#7-running-the-application)
8. [API documentation (Swagger / OpenAPI)](#8-api-documentation-swagger--openapi)
9. [Features and API entry points](#9-features-and-api-entry-points)
10. [Testing](#10-testing)
11. [Project structure](#11-project-structure)
12. [Deployment](#12-deployment)
13. [Troubleshooting](#13-troubleshooting)
14. [Contributing](#14-contributing)

---

## 1. Project overview

**The problem it solves.** Clinics need scheduling, patient records, billing, messaging and regulatory e-invoicing and insurance integration in one place, with each clinic's data isolated from every other clinic's. ZiyaraTech provides that as a multi-tenant platform. Every clinic is a tenant, and access is controlled by role-based permissions.

**Target users**

| User | What they use |
|---|---|
| Clinic owners and managers | Clinic setup, staff, branches, services, pricing, analytics, finance, subscriptions |
| Doctors, nurses, receptionists | Appointments, queue/day board, patient records, visits, checkout, cash shifts |
| Patients | Public booking, patient portal (appointments, invoices, dependents), WhatsApp and AI chat |
| Platform staff (ZiyaraTech operators) | Tenant management, plans and add-ons, platform finance, monitoring, support, sales |
| Integration partners | The API-key-authenticated Integration API and webhooks |

**Main features** (each one is a module under `src/modules/`):

- **Scheduling and appointments:** staff availability, shifts, waitlist, patient queue, and public booking.
- **Patients and CRM:** customers, medical records, clinical entries, documents, and the patient portal with its own auth.
- **Billing and finance:** invoices, payments (Tap Payments), refunds, payment links, consultation sales, expenses, treasury, finance periods and month close, and report export.
- **Subscriptions:** plans, add-ons, trials, and recurring billing for clinics.
- **Saudi compliance:** ZATCA e-invoicing (`zatca`) and NPHIES health-insurance eligibility and claims (`nphies`).
- **Messaging:** the WhatsApp Business Platform (templates, campaigns, conversations, webhooks), email (Amazon SES), SMS, and in-app notifications.
- **AI assistant:** a booking and clinic-knowledge assistant (OpenAI) with a realtime Socket.IO gateway, AI memory, and a pgvector-backed knowledge base.
- **Marketplace and discovery:** public clinic listings and discovery.
- **Integration platform:** an external partner API (`X-API-Key`), outbound webhooks, and OAuth integrations.
- **Platform administration:** tenants, platform users and staff, usage, monitoring, support tickets, and the RBAC audit.

---

## 2. Architecture

### 2.1 Runtime components

| Component | Entry point | Responsibility |
|---|---|---|
| **API** | `src/main.ts` → `dist/src/main.js` | HTTP REST API under `/api/v1`, Socket.IO realtime gateway (`/ai` namespace), Swagger (when enabled), Prometheus metrics |
| **Worker** | `src/worker.ts` → `dist/src/worker.js` | BullMQ job consumers (notifications, WhatsApp, email, AI, payments, subscriptions, analytics, ZATCA, NPHIES, storage purge, …), plus a `/metrics` listener on `WORKER_METRICS_PORT` (default `9091`) |
| **Migrate** | `src/migrate.ts` → `dist/src/migrate.js` | One-shot migration runner (`run` / `show` / `revert`), executed as a separate ECS task before every deploy |
| **CLI jobs** | `src/*-run.ts`, `scripts/*.ts` | Operational scripts (retention, tenant offboarding, re-encryption, backfills). See `npm run` in [§7.4](#74-useful-scripts) |

Worker queue assignment is controlled by `WORKER_ROLE` (`all` | `critical` | `dispatch`; default `all`), so heavy campaign dispatch can be split from critical queues.

### 2.2 System diagram

```mermaid
flowchart LR
  subgraph Clients
    B[Browser<br/>clinic staff / patients]
    P[Integration partners]
    M[Meta WhatsApp / Tap<br/>webhooks]
  end

  subgraph Vercel
    FE[Next.js frontend<br/>Ziyarati-font]
  end

  subgraph AWS["AWS (eu-central-1)"]
    WAF[AWS WAF] --> ALB[Application Load Balancer]
    ALB --> API[API service<br/>ECS Fargate<br/>NestJS + Socket.IO]
    W[Worker service<br/>ECS Fargate<br/>BullMQ consumers]
    MIG[Migrate task<br/>one-shot ECS task]
    RDS[(RDS PostgreSQL 17<br/>+ pgvector)]
    REDIS[(ElastiCache Valkey<br/>queues, rate limits, cache,<br/>Socket.IO adapter)]
    S3[(S3 uploads<br/>private, SSE-KMS)]
    SES[Amazon SES<br/>→ SNS → SQS events]
    SM[Secrets Manager + KMS]
  end

  subgraph External
    OAI[OpenAI]
    TAP[Tap Payments]
    META[Meta Graph API<br/>WhatsApp]
    ZATCA[ZATCA / Wafeq]
    NPHIES[NPHIES]
  end

  B --> FE
  FE -- "/api rewrite (same-origin)" --> WAF
  P --> WAF
  M --> WAF
  API --> RDS
  API --> REDIS
  API --> S3
  W --> RDS
  W --> REDIS
  W --> SES
  MIG --> RDS
  API -. enqueue jobs .-> REDIS
  REDIS -. consume jobs .-> W
  API & W --> SM
  API & W --> OAI
  API & W --> TAP
  API & W --> META
  W --> ZATCA
  W --> NPHIES
```

### 2.3 Key design points

- **Multi-tenancy.** Tenant context is resolved per request (`src/core/tenant-context`) and enforced by guards. RBAC roles and permissions live in `src/rbac` and are seeded by `npm run seed`.
- **Authentication.** Staff log in with `POST /api/v1/auth/login`, which sets **HttpOnly cookies** (`access_token`, `refresh_token`) and a readable `csrf_token`. Tokens are never returned in the response body. State-changing requests that carry the auth cookie must send a matching `X-CSRF-Token` header (double-submit). Outside production, an `Authorization: Bearer` header is also accepted (used by Swagger). Patients have a separate auth flow (`patient-auth`), and integration partners use `X-API-Key`.
- **Queues.** The API produces jobs, and the worker consumes them through BullMQ on Redis. Redis must run with `noeviction`, because it holds queue state and not just cache.
- **Migrations, not synchronize.** The schema is owned by TypeORM migrations in `src/migrations`. They run at API boot under a Postgres advisory lock (`MIGRATIONS_ON_BOOT`, default `true`) and as a dedicated `migrate` task in deployment. `TYPEORM_SYNCHRONIZE=true` is a hard boot error in production.
- **Observability.** Structured JSON logs (pino), Prometheus metrics (`prom-client`), and optional OpenTelemetry tracing.

---

## 3. Technology stack

Versions are taken from `package.json` and `package-lock.json` (resolved versions in parentheses), the `Dockerfile`, `docker-compose.yml`, and the CI workflows.

| Area | Technology | Version | Purpose |
|---|---|---|---|
| Runtime | Node.js | `^22.23.4 \|\| >=24.22.1 <25` (engines); Docker image and CI use **24.22.1** | JavaScript runtime |
| Language | TypeScript | `^5.7.3` (5.9.3) | Typed source |
| Framework | NestJS | `^11` (`@nestjs/core` 11.1.24) | HTTP API, DI, modules |
| API docs | `@nestjs/swagger` + `swagger-ui-express` | `^11.4.4` (11.4.7) / `^5.0.1` | OpenAPI document and Swagger UI |
| ORM | TypeORM | `^1.0.0` (1.1.2) | Entities, migrations |
| Database | PostgreSQL + pgvector | dev: `pgvector/pgvector:pg18`; CI: `pg17`; AWS: RDS PostgreSQL 17 | Primary datastore, vector search for AI knowledge |
| DB driver | `pg` | 8.21.0 | PostgreSQL client |
| Cache / queues | Redis (dev: `redis:7-alpine`); ElastiCache Valkey (AWS) | n/a | BullMQ, rate limiting, caches, Socket.IO adapter |
| Jobs | BullMQ / `@nestjs/bullmq` | 5.78.0 / `^11.0.4` | Background job processing |
| Redis client | ioredis | 5.11.1 | Redis connections |
| Realtime | Socket.IO + `@socket.io/redis-adapter` | 4.8.3 / `^8.3.0` | AI realtime gateway |
| Auth | Passport JWT, bcrypt | 4.0.1 / `^6.0.0` | Cookie/JWT auth, password hashing |
| Validation | class-validator, Joi | 0.15.1 / 18.3.1 | DTO and environment validation |
| AI | OpenAI Node SDK | 6.42.0 | Assistant, embeddings |
| AWS SDK | `@aws-sdk/client-s3`, `-sesv2`, `-sqs`, `-kms` | v3 | Uploads, email, email events, field encryption |
| Documents | pdfkit, exceljs, unpdf, qrcode-generator | see `package.json` | Invoices, exports, ZATCA QR codes |
| Observability | pino, prom-client, OpenTelemetry | 10.3.1 / 15.1.3 / pinned | Logs, metrics, tracing |
| Testing | Jest, ts-jest, Supertest, Testcontainers | 30.4.2 / `^29.2.5` / `^7` / `^12` | Unit, integration, e2e |
| Lint / format | ESLint 9, Prettier 3 | see `package.json` | Code style |
| Infrastructure | Terraform, AWS provider | CI pins **1.16.4**; `>= 1.10.0`; `hashicorp/aws ~> 6.0` | See [`infra/terraform/README.md`](infra/terraform/README.md) |

---

## 4. Prerequisites

| Requirement | Notes |
|---|---|
| **Node.js 24.22.1** (pinned in `.nvmrc`) | `engines` allows `^22.23.4 \|\| >=24.22.1 <25`; CI, the Docker image and the deploy workflow all use exactly 24.22.1. On an older 24.x, `npm ci` prints an `EBADENGINE` warning (there is no `engine-strict`) and you are running a release older than the one tested. See [§4.1](#41-installing-the-pinned-nodejs-version). |
| **npm** | Comes with Node. The repo uses `package-lock.json`, so use `npm ci`. |
| **Docker + Docker Compose** | Runs the local PostgreSQL (pgvector) and Redis from `docker-compose.yml`, and the production-shaped stack. |
| **PostgreSQL with pgvector** | Provided by Docker. A migration runs `CREATE EXTENSION vector`. |
| **Redis 7** | Provided by Docker. |
| **Optional external accounts** | OpenAI (AI assistant), Tap Payments, Meta (WhatsApp), AWS S3/SES, ZATCA/Wafeq, NPHIES. Each is optional for a local boot; features that need one are unavailable until it is configured. |
| **Terraform 1.16.x and the AWS CLI** | Only for infrastructure work. See [`infra/terraform/README.md`](infra/terraform/README.md). |

### 4.1 Installing the pinned Node.js version

The repository pins **24.22.1** in [`.nvmrc`](.nvmrc), the same version as CI and the `Dockerfile`. Use a version manager so the project's version doesn't change your machine-wide Node:

```bash
# macOS / Linux: nvm (reads .nvmrc)
nvm install            # installs 24.22.1 from .nvmrc
nvm use

# fnm (reads .nvmrc; works on Windows too)
fnm use --install-if-missing

# Windows: nvm-windows (does NOT read .nvmrc; pass the version)
nvm install 24.22.1
nvm use 24.22.1

node --version         # expect v24.22.1
```

Then run `npm ci`. Don't lower `engines` to match an older local Node.

---

## 5. Installation and setup

### 5.1 Clone and install

```bash
git clone https://github.com/muhamedhalim/Ziyarati-back.git
cd Ziyarati-back
npm ci
```

### 5.2 Start local PostgreSQL and Redis

```bash
docker compose up -d
```

This starts the following, using **local development credentials only** (see the header of `docker-compose.yml`):

| Service | Container | Host port | Database / notes |
|---|---|---|---|
| PostgreSQL (pgvector, pg18) | `ziyaratech-postgres` | **5433** | user `postgres`, password `postgres`, database `ziyaratech` |
| Redis 7 | `ziyaratech-redis` | **6379** | no password; AOF on; `noeviction` |

### 5.3 Configure the environment

`.env.example` is the **authoritative reference** for every variable. It is written for production, so copy it and then override the values below for local development:

```bash
cp .env.example .env
```

Minimum local overrides in `.env`. All values are placeholders, so generate your own secrets.

```dotenv
NODE_ENV=development
PORT=3001

# Local Docker datastores (docker-compose.yml)
DATABASE_URL=postgresql://postgres:postgres@localhost:5433/ziyaratech
REDIS_URL=redis://localhost:6379/0
# DB TLS is off outside production; leave both unset locally
DB_SSL_CA=
# DB_SSL_CA_CERT=

# Two DIFFERENT random secrets, e.g. `openssl rand -hex 32`
JWT_ACCESS_SECRET=<random-hex-1>
JWT_REFRESH_SECRET=<random-hex-2>

# Browser origin(s) of the frontend (comma-separated). Ziyarati-font runs on 3000 locally
FRONTEND_ORIGIN=http://localhost:3000

# Never enable synchronize; the schema comes from migrations
TYPEORM_SYNCHRONIZE=false

# Local Swagger (see §8)
ENABLE_API_DOCS=true
ENABLE_INTEGRATION_DOCS=true

# Recommended for a local boot without provider accounts (mirrors CI)
PAYMENT_PROVIDER=noop
EMAIL_ENABLED=false

# Super-admin created by `npm run seed`
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=<strong-local-password>
```

> Never commit `.env`. It is git-ignored. Only `.env.example` is committed, and it must contain placeholders only.

### 5.4 Migrate the database

Migrations run automatically when the API boots (`MIGRATIONS_ON_BOOT=true` by default). To run them explicitly, build first. The migration runner reads **only** the process environment, so load `.env` with `dotenv`:

```bash
npm run build
node -r dotenv/config dist/src/migrate.js run    # apply pending migrations
node -r dotenv/config dist/src/migrate.js show   # list applied/pending (read-only)
```

In an environment that already exports the variables (CI, containers), use `npm run migration:run`, `npm run migration:show` or `npm run migration:revert`.

### 5.5 Seed reference data

```bash
npm run seed
```

This idempotently creates roles, permissions, the feature catalog, and the platform super-admin from `ADMIN_EMAIL`/`ADMIN_PASSWORD`. It does not overwrite an existing admin password. In production, the seeder skips admin creation when these variables are unset.

Optional fixtures: `npm run seed:rtl` (RTL UI fixture; needs the `RTL_*` variables) and `npm run seed:perf` (performance fixture).

### 5.6 Start the services

```bash
npm run dev        # API (watch mode) + worker, side by side
```

Check that the API is up:

```bash
curl http://localhost:3001/api/v1/health
# {"status":"ok","timestamp":"..."}
```

Local ports follow the frontend's pinned contract (`Ziyarati-font/e2e/rtl/README.md`): **API on 3001, frontend on 3000**. Start `Ziyarati-font` with `npm run dev` and set `BACKEND_ORIGIN=http://127.0.0.1:3001` and `NEXT_PUBLIC_WS_URL=http://localhost:3001` in its `.env.local`. See that repository's README.

---

## 6. Environment variables

`.env.example` (about 1,700 lines) documents **every** variable: which process reads it (API, worker, or both), its default, and its tag. It is checked against the Joi schema in `src/config/env.validation.ts` by `src/config/env-example-contract.spec.ts`. Read it before changing configuration.

**Tags used in `.env.example`**

| Tag | Meaning |
|---|---|
| `[REQUIRED]` | The process refuses to boot without it, in every environment |
| `[PROD-REQUIRED]` | Optional in dev/test; production refuses to boot without it |
| `[OPTIONAL]` | Safe to leave unset; the value shown is the code default |
| `[DEV-ONLY]` | Must not be set (or must be `false`) in production |

### 6.1 Core variables

| Variable | Required | Default | Description | Safe example |
|---|---|---|---|---|
| `DATABASE_URL` | **Required** | n/a | PostgreSQL connection string (pgvector must be available) | `postgresql://postgres:postgres@localhost:5433/ziyaratech` |
| `REDIS_URL` | **Required** | n/a | Redis URL; `rediss://` for TLS | `redis://localhost:6379/0` |
| `JWT_ACCESS_SECRET` | **Required** | n/a | Access-token signing secret | `openssl rand -hex 32` |
| `JWT_REFRESH_SECRET` | **Required** | n/a | Refresh-token secret; must differ from the access secret | `openssl rand -hex 32` |
| `NODE_ENV` | Optional | `development` | `development` \| `production` \| `test`. `production` enables Secure cookies, HSTS, DB certificate validation and all fail-fasts. | `development` |
| `PORT` | Optional | `3000` | API listen port (use `3001` locally next to the frontend) | `3001` |
| `FRONTEND_ORIGIN` | Prod-required | `http://localhost:3000` | Comma-separated CORS and WebSocket origin allow-list (exact match) | `http://localhost:3000` |
| `APP_URL` | Optional | first `FRONTEND_ORIGIN` | Base URL for links in emails and OAuth redirects | `http://localhost:3000` |
| `DB_SSL_CA` / `DB_SSL_CA_CERT` | Prod-required (exactly one) | n/a | Database CA (path or inline PEM); ignored outside production | n/a locally |
| `TYPEORM_SYNCHRONIZE` | Optional, dev-only | `false` | Schema auto-sync. **Destructive**: drops indexes, constraints and columns that entities don't describe. Keep `false`. | `false` |
| `MIGRATIONS_ON_BOOT` | Optional | `true` | Run pending migrations at API boot | `true` |
| `SEED_ON_STARTUP` | Optional | `true` (service default) | Run the idempotent seeder on every API boot; recommended `false` in production | `false` |
| `ENABLE_API_DOCS` | Optional | `true`, or `false` when `NODE_ENV=production` | Mount the internal Swagger UI (see [§8](#8-api-documentation-swagger--openapi)) | `true` |
| `ENABLE_INTEGRATION_DOCS` | Optional | `true`, or `false` when `NODE_ENV=production` | Mount the partner Integration API Swagger UI | `true` |
| `CREDENTIALS_ENCRYPTION_KEY` | Prod-required | n/a | 32-byte base64 key encrypting tenant provider credentials | `openssl rand -base64 32` |
| `METRICS_TOKEN` | Prod-required in practice | n/a | Bearer token for `/api/v1/metrics` and the health `revision` field | `openssl rand -hex 32` |
| `COOKIE_SAMESITE` | Optional | `lax` | SameSite attribute for auth cookies | `lax` |
| `COOKIE_DOMAIN` / `CSRF_COOKIE_DOMAIN` | Optional | host-only | Cookie scope for multi-host setups (no leading dot) | unset locally |
| `WORKER_ROLE` | Worker only | `all` | `all` \| `critical` \| `dispatch` | `all` |
| `WORKER_METRICS_PORT` | Worker only | `9091` | Worker `/metrics` port | `9091` |
| `API_CLUSTER_WORKERS` | Optional | `1` | Node cluster processes for the API (1–8); multiplies DB connections | `1` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Optional | n/a | Super-admin created by the seeder; remove from running deployments after provisioning | placeholders |

### 6.2 Integration variables (optional)

These only need to be set when you use the matching feature. See the corresponding section of `.env.example` for the full list and rules:

| Feature | Key variables |
|---|---|
| Payments (Tap) | `PAYMENT_PROVIDER` (`tap` \| `noop`, default `tap`), `TAP_ENV`, `TAP_MERCHANT_ID`, `TAP_*_KEY` |
| AI (OpenAI) | `OPENAI_API_KEY`, `OPENAI_EMBEDDING_MODEL`, `OPENAI_EMBEDDING_DIM`, `AI_PGVECTOR_ENABLED` |
| WhatsApp (Meta) | `META_APP_ID`, `META_APP_SECRET`, `META_EMBEDDED_SIGNUP_CONFIG_ID`, `META_WEBHOOK_VERIFY_TOKEN` (in production, all-or-nothing) |
| Email (SES) | `EMAIL_ENABLED`, `EMAIL_FROM` (prod-required when email is enabled) |
| File storage (S3) | `STORAGE_PROVIDER=s3`, `S3_BUCKET`, `S3_REGION`, `UPLOAD_MAX_BYTES`. Without these, `/uploads` routes fail closed. |
| SMS | `SMS_PROVIDER` (default `noop`); Unifonic variables when `SMS_PROVIDER=unifonic` |
| Patient portal / OTP | `PATIENT_JWT_ACCESS_SECRET` (and related) when `PATIENT_OTP_ENABLED` or `PATIENT_PORTAL_ENABLED` is `true` |

In AWS, secrets are never set as plain environment variables. ECS injects them from Secrets Manager (`valueFrom`); see [`infra/terraform/README.md`](infra/terraform/README.md).

---

## 7. Running the application

### 7.1 Development

| Command | What it runs |
|---|---|
| `npm run dev` | API in watch mode **and** worker (`concurrently`) |
| `npm run start:dev` | API only, watch mode |
| `npm run start:debug` | API, watch mode, with the Node inspector |
| `npm run start:worker:dev` | Worker only (ts-node) |

### 7.2 Production build (local)

```bash
npm run build              # nest build → dist/
npm run start:prod         # node dist/src/main
npm run start:worker       # node dist/src/worker
npm run dev:prod-build     # both compiled processes side by side
```

### 7.3 Docker

**Image.** The multi-stage `Dockerfile` builds a non-root Node 24 Alpine image. It bundles the RDS CA certificate (checksum-verified), runs under `tini`, and has a health check on `/api/v1/health`. The default command is `node dist/src/main.js`; the worker and migrate tasks override it.

```bash
docker build -t ziyarati-backend:local .
```

**Production-shaped stack** (`docker-compose.prod.yml`). This runs the compiled image with `NODE_ENV=production`, Postgres over real TLS, a password-protected Redis, and migrations as a separate one-shot service. Use it to check that the production image boots:

```bash
bash deploy/generate-local-tls.sh
cp .env.example .env.production.local          # then fill in real values
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml run --rm migrate
docker compose -f docker-compose.prod.yml up -d api worker
```

`migrate` also accepts `show` and `revert` (`docker compose -f docker-compose.prod.yml run --rm migrate show`). The API is published on `${API_PORT:-3000}` and worker metrics on `${WORKER_METRICS_PORT:-9091}`.

### 7.4 Useful scripts

Scripts that run `dist/...` need `npm run build` first and read configuration from the environment.

| Script | Purpose |
|---|---|
| `npm run lint` / `npm run lint:check` | ESLint with or without `--fix` |
| `npm run format` | Prettier on `src` and `test` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run migration:generate -- src/migrations/<Name>` | Generate a migration from entity changes (needs a build) |
| `npm run migration:verify` | Apply the full migration chain to a throwaway DB (`MIGRATION_TEST_DB`, default `ziyarati_migtest`) |
| `npm run schema:drift-check` | Compare the migrated schema with entity metadata |
| `npm run retention:run` | Data-retention job |
| `npm run tenant:offboard` | Tenant offboarding |
| `npm run field-encryption` / `npm run credentials:reencrypt` | Field-encryption and credential re-encryption utilities |
| `npm run demo-data:reset` | Reset demo data |
| `npm run trial-plans:cleanup` | Clean up trial plans |
| `npm run storage:ledger` | Storage usage ledger |
| `npm run zatca:stage`, `npm run tax-invoicing:switch` | ZATCA onboarding helpers |
| `npm run analytics:rebuild-reports`, `npm run sales:backfill*`, `npm run invoices:rederive-balances`, … | Finance and analytics backfills. See `package.json` and [`docs/runbooks/finance-scripts.md`](docs/runbooks/finance-scripts.md) before running them against real data. |

---

## 8. API documentation (Swagger / OpenAPI)

Swagger is implemented in [`src/config/api-docs.ts`](src/config/api-docs.ts) with `@nestjs/swagger`, and it is mounted from `src/main.ts`. There are **two independent documents**, each behind its own flag:

| Document | Flag | Swagger UI | OpenAPI JSON | OpenAPI YAML | Auth scheme |
|---|---|---|---|---|---|
| Internal API ("Clinic SaaS API"): every controller | `ENABLE_API_DOCS` | `/docs` | `/docs-json` | `/docs-yaml` | `JWT-auth` (HTTP Bearer, JWT) |
| Integration API ("Ziyarati Integration API"): `IntegrationModule` only, plus the partner guide | `ENABLE_INTEGRATION_DOCS` | `/docs/integrations` | `/docs/integrations-json` | `/docs/integrations-yaml` | `ApiKey-auth` (`X-API-Key` header) |

> The docs are mounted **outside** the `/api/v1` global prefix, so the UI is at `http://localhost:3001/docs` (with the local `PORT=3001`), not `/api/v1/docs`. The API operations listed inside the document do carry the `/api/v1` prefix.

### 8.1 When Swagger is available

| Situation | Result |
|---|---|
| Flag unset, `NODE_ENV` ≠ `production` | **Enabled** (resolved default `true`) |
| Flag unset, `NODE_ENV=production` | **Disabled** (resolved default `false`) |
| Flag set to `true` / `false` | Exactly as set (only `true` and `false` are valid) |
| `.env` copied unchanged from `.env.example` | **Disabled**: the example sets both flags to `false` |
| Terraform `staging` and `production` tfvars | `ENABLE_API_DOCS = "false"` |

When a flag is off, the document is never built or mounted. The UI, `-json` and `-yaml` URLs all return 404; nothing is hidden behind a guard. In non-production, `GET /` lists the docs paths that are actually mounted.

### 8.2 Swagger Quick Start (local)

1. In `.env`, set:
   ```dotenv
   NODE_ENV=development
   ENABLE_API_DOCS=true
   # optional: the partner-facing document
   ENABLE_INTEGRATION_DOCS=true
   ```
2. Start, or **restart**, the API. Configuration is read once at boot, so a running process does not pick up `.env` changes. `start:dev` watches source files, not `.env`.
   ```bash
   npm run start:dev
   ```
3. Open **http://localhost:3001/docs**. The raw spec is at **http://localhost:3001/docs-json**.
4. Check what is mounted: `curl http://localhost:3001/` returns `{"status":"ok", ..., "docs":"/docs", "integrationDocs":"/docs/integrations", "health":"/api/v1/health"}`.

### 8.3 Authenticating in Swagger (JWT)

The login endpoint returns tokens **only as HttpOnly cookies**, never in the JSON body. Use one of these two approaches.

**Option A: Bearer token (works for every method)**

1. In Swagger, run `POST /api/v1/auth/login` with `{"email": "...", "password": "..."}`. Add `tenantSlug` only when the same email is registered at more than one clinic. The response is `{"user": {...}}`, and the browser stores the cookies.
2. Open DevTools → Application → Cookies → `http://localhost:3001`, and copy the value of `access_token`.
3. **Delete the `access_token`, `refresh_token` and `csrf_token` cookies.** While the auth cookie is present, every POST/PUT/PATCH/DELETE must carry a matching `X-CSRF-Token` header, which Swagger UI does not send, so those requests would fail with `403 CSRF token missing or invalid`.
4. Click **Authorize**, paste the token into `JWT-auth` without a `Bearer ` prefix, and confirm. The document applies `JWT-auth` to every operation, and `persistAuthorization` keeps it across page reloads.
5. Access tokens expire after `JWT_ACCESS_TTL` (default `15m`). Repeat to get a fresh one.

**Option B: Cookies only (simplest for read-only exploration)**

After logging in through Swagger, `GET` requests are authenticated automatically by the cookie. State-changing requests will return `403` (CSRF), so use Option A for those.

The Bearer header is accepted **only when `NODE_ENV` is not `production`**. In production the API reads the cookie only. If the account has MFA enabled, login returns an MFA-pending response and you must complete the second factor first.

**Integration API document:** click **Authorize** and enter a tenant integration API key in `ApiKey-auth` (sent as `X-API-Key`).

### 8.4 Why Swagger returns 404 or fails to load

| Symptom | Cause | Fix |
|---|---|---|
| 404 on `/docs` | Flag is `false`; `.env.example` sets it that way | Set `ENABLE_API_DOCS=true` and restart |
| 404 on `/docs` | `NODE_ENV=production` with the flag unset | Use `NODE_ENV=development` locally |
| 404 on `/api/v1/docs` | Wrong path; docs are outside the global prefix | Use `/docs` |
| Changed `.env` but still 404 | The process was not restarted | Restart the API |
| Boot error mentioning `ENABLE_API_DOCS` | Value other than `true`/`false` | Use exactly `true` or `false` |
| `401` on every call | Not authorized, token expired, or Bearer used with `NODE_ENV=production` | Repeat §8.3; use non-production locally |
| `403 CSRF token missing or invalid` on POST/PATCH/DELETE | Auth cookies still present in the browser | Delete the cookies (§8.3, step 3) |
| API not reachable at all | API not running, or a different `PORT` | Check `curl http://localhost:<PORT>/api/v1/health` |

### 8.5 Security notes

- The internal document exposes the **full route surface without authentication**. Keep `ENABLE_API_DOCS=false` in production; it defaults off there, and the Terraform tfvars set it off for staging and production.
- The docs pages are mounted before the security-header middleware, because the API's strict CSP would blank Swagger UI. If a docs surface is ever enabled outside local development, give it its own header set first (see the comment in `src/config/api-docs.ts`).
- Clinic owners get the same Integration API reference **signed in** through `GET /api/v1/platform/developer-docs` (the dashboard's Developer page). That endpoint does not depend on `ENABLE_INTEGRATION_DOCS`.
- The gating is covered by `src/config/api-docs.spec.ts` and `test/api-docs-cross-exposure.e2e-spec.ts`.

---

## 9. Features and API entry points

All REST routes are under **`/api/v1`**. For the authoritative, complete list, use Swagger locally (§8). Important entry points:

| Area | Route prefix (under `/api/v1`) | Auth |
|---|---|---|
| Health (liveness, open) | `GET /health` | Public. Adds `revision` only with `Authorization: Bearer <METRICS_TOKEN>` |
| Health probes | `GET /system/health/liveness`, `GET /system/health/readiness` | See `src/health/health.controller.ts` |
| Metrics (Prometheus) | `GET /metrics` | `METRICS_TOKEN` bearer |
| Staff auth | `/auth` (`login`, `refresh`, `logout`, `logout-all`, `me`, `register-owner`, `forgot-password`, `reset-password`, `change-password`) | Public for login and registration endpoints; cookies afterward |
| Patient portal | `/patient/...` | Patient session cookies |
| Public booking / discovery | `public-booking`, `public-discovery`, `marketplace-listing` modules | Public, rate limited |
| Appointments, scheduling, queue | `appointment`, `scheduling`, `patient-queue` modules | Staff (RBAC) |
| Payments and invoices | `/payments`, `/invoices`, `/payment-links`, `/payments/webhooks` | Staff; webhooks are signature-verified |
| WhatsApp | `/whatsapp/accounts`, `/whatsapp/templates`, `/whatsapp/webhooks`, … | Staff; Meta webhooks are verified |
| NPHIES | `/nphies/eligibility-checks`, `/nphies/claims`, `/nphies/authorizations`, … | Staff (RBAC) |
| Integration API (partners) | `/integrations/appointments`, `/integrations/availability`, `/integrations/customers`, `/integrations/services`, `/integrations/staff`, `/integrations/branches`, `/integrations/me` | `X-API-Key` |
| Developer docs (signed in) | `GET /platform/developer-docs` | Staff |
| Realtime AI | Socket.IO namespace `/ai` | Auth cookies; the origin must be in `FRONTEND_ORIGIN` |

The partner-facing integration guide is in [`docs/PARTNER_INTEGRATION_GUIDE.md`](docs/PARTNER_INTEGRATION_GUIDE.md).

### Further reading

**Start at [`docs/README.md`](docs/README.md).** It is the map of all backend and infrastructure documentation, with verification labels, a reading path for new engineers, the runbook index and a table for old document names.

| Document | Topic |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Processes, request pipeline, tenancy, queues, realtime, durability contract |
| [`docs/BACKEND_REFERENCE.md`](docs/BACKEND_REFERENCE.md) | The 67 modules by domain |
| [`docs/DATABASE.md`](docs/DATABASE.md) | Entities, migrations, database invariants, pgvector |
| [`docs/API_AND_INTEGRATIONS.md`](docs/API_AND_INTEGRATIONS.md) | API surfaces, webhooks, external providers |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Application security |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | Configuration, migrations, observability, operator CLIs, troubleshooting |
| [`docs/TECHNICAL_DECISIONS.md`](docs/TECHNICAL_DECISIONS.md) | Current architectural decisions |
| [`infra/docs/`](infra/docs/) | AWS architecture, security, CI/CD and deployment, DR, data residency |

Superseded audit reports under `docs/` are archived and git-ignored (see `.gitignore` and `docs/README.md#archive`).

---

## 10. Testing

### 10.1 Suites

| Suite | Command | Config | Needs |
|---|---|---|---|
| Unit (`src/**/*.spec.ts`) | `npm test` | `jest` in `package.json` | Most specs need nothing; some need Postgres/Redis (see below) |
| Unit with coverage | `npm run test:cov` | same; output in `coverage/` | same |
| Coverage summary | `npm run coverage:report` | `scripts/ci/coverage-report.mjs` | a prior coverage run |
| Integration (`*.int-spec.ts`) | `npm run test:integration` | `test/jest-integration.json` | Migrated Postgres + Redis |
| HTTP e2e | `npm run test:e2e` | `test/jest-e2e.json` | `ziyarati_e2e` DB + Redis on `63790` |
| Integration platform e2e | `npm run test:e2e:integration-platform` | `test/jest-e2e-integration-platform.json` | builds and prepares its DB automatically (`pretest:` hook) |
| Integration simulations | `npm run test:e2e:integration-simulation` | `test/jest-e2e.json` | as e2e |
| Security suite | `npm run test:security` | `test/jest-security.json` | as e2e; restarts a Redis container (see below) |
| AI audit (deterministic) | `npm run test:ai-audit` | `test/jest-ai-audit.json` | DB + Redis |
| AI live / benchmark | `npm run test:ai-audit:live`, `npm run test:ai:live`, `npm run test:ai:benchmark` | n/a | a real `OPENAI_API_KEY`; incurs cost |
| Migrations | `npm run migration:verify` | `scripts/verify-migrations.ts` | Postgres |
| Lint / types | `npm run lint:check`, `npm run typecheck` | n/a | none |

### 10.2 Test infrastructure

> **Important:** Some test paths load the repository's `.env` through `dotenv`. Before running database-backed suites, make sure `.env` (or the exported environment) points at a **disposable** database, never at a shared or real one.

**Unit and integration** (mirrors the CI `unit-core` job):

```bash
docker run -d --name zt-test-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ziyarati_ci \
  -p 55432:5432 pgvector/pgvector:pg17
docker run -d --name zt-e2e-redis -p 63790:6379 redis:7-alpine

export NODE_ENV=test
export DATABASE_URL=postgres://postgres:postgres@localhost:55432/ziyarati_ci
export DB_HOST=localhost DB_PORT=55432 DB_USERNAME=postgres DB_PASSWORD=postgres DB_NAME=ziyarati_ci
export REDIS_URL=redis://127.0.0.1:63790 REDIS_TEST_URL=redis://127.0.0.1:63790
export JWT_ACCESS_SECRET=test-access-secret JWT_REFRESH_SECRET=test-refresh-secret
export PAYMENT_PROVIDER=noop EMAIL_ENABLED=false
export CREDENTIALS_ENCRYPTION_KEY="$(openssl rand -base64 32)"

npm run build
node node_modules/typeorm/cli.js migration:run -d dist/src/config/data-source.js
npm test
npm run test:integration
```

Specs that need missing infrastructure print a warning locally. They **fail** when `CI=true` or `REQUIRE_TESTCONTAINERS=1` is set (`test/utils/require-infra.ts`).

**HTTP e2e and security.** `test/jest-e2e.env.js` **ignores `DATABASE_URL`**. It rebuilds it from `DB_HOST`, `DB_PORT` (default `5432`), `DB_USERNAME`, `DB_PASSWORD` and `E2E_DB_NAME` (default `ziyarati_e2e`), forces `TYPEORM_SYNCHRONIZE=false`, and uses `ZT_E2E_REDIS_URL` (default `redis://127.0.0.1:63790`). In the same shell as the exports above (so `DB_*` point at the disposable container), prepare the e2e database once, from migrations and the seed. There is no `pretest:e2e` npm script; `setup-e2e-db.js` migrates from `dist/`, so build first:

```bash
npm run build
node test/setup-e2e-db.js
npm run test:e2e
npm run test:security
```

Some security specs stop and start a Redis container to test degradation. By default they target `zt-e2e-redis`; set `ZT_E2E_REDIS_CONTAINER` (and the matching `ZT_E2E_REDIS_URL`) to use your own container.

### 10.3 CI

`.github/workflows/backend-ci.yml` runs on pull requests to `master`. It runs the static checks (merge-marker check, migration safety, no tracked credential files, SHA-pinned workflows, manifest parse, typecheck, lint of added lines, dependency advisories, secret scan), unit tests in two halves with coverage, integration tests and schema drift checks, migration verification, e2e (sharded), the security suite, the AI security suite and the AI audit. All of it runs against `pgvector/pgvector:pg17` and `redis:7-alpine` service containers. `ai-audit.yml` also runs nightly, and `security-scan.yml` runs CodeQL, Trivy (config and image), a secret scan of the full history, and generates an SBOM.

---

## 11. Project structure

```
Ziyarati-back/
├── src/
│   ├── main.ts                 # API bootstrap: CORS, /api/v1 prefix, Swagger, security headers, health, Socket.IO
│   ├── worker.ts               # Worker bootstrap: BullMQ consumers + /metrics listener
│   ├── migrate.ts              # Standalone migration runner (run | show | revert)
│   ├── app.module.ts           # API root module
│   ├── worker.module.ts        # Worker root module
│   ├── config/                 # env validation (Joi), TypeORM, CORS, Swagger, security headers, timeouts
│   ├── core/                   # tenant context and cross-cutting core services
│   ├── common/                 # filters, pipes, middleware, logging, utilities
│   ├── rbac/                   # roles and permissions constants and guards
│   ├── entities/               # TypeORM entities
│   ├── migrations/             # TypeORM migrations (schema source of truth)
│   ├── modules/                # feature modules (auth, appointment, payments, whatsapp, ai, nphies, zatca, …)
│   ├── queue/                  # queue names, producers, Redis services, worker roles
│   ├── worker/                 # job processors
│   ├── events/                 # domain events
│   ├── health/  metrics/       # health probes and Prometheus metrics
│   ├── seed/                   # seeders (roles, permissions, super-admin, fixtures)
│   └── *-run.ts                # operational CLI entry points
├── test/                       # e2e, integration, security and AI-audit suites and Jest configs
├── tests/                      # load and performance harnesses
├── scripts/                    # CI helpers, migration verification, backfills, ZATCA tools
├── infra/
│   ├── terraform/              # AWS infrastructure as code (see infra/terraform/README.md)
│   ├── scripts/                # deploy, gate and power scripts used by CI (ecs-deploy.sh, …)
│   ├── runbooks/               # operational runbooks
│   └── docs/                   # AWS architecture, security, CI/CD, DR, residency (index: docs/README.md)
├── compliance/                 # production release gate (production-gate.yaml) and evidence
├── deploy/                     # local TLS material generator and Postgres-TLS image (prod-shaped compose)
├── observability/              # observability assets
├── docker-compose.yml          # local Postgres (pgvector) + Redis
├── docker-compose.prod.yml     # production-shaped local stack
├── Dockerfile                  # production image
└── .env.example                # authoritative environment variable reference
```

---

## 12. Deployment

**Target:** AWS (`eu-central-1`). The API and worker run as ECS Fargate services behind WAF and an ALB, with RDS PostgreSQL, ElastiCache Valkey, S3, SES, Secrets Manager and KMS, all defined in Terraform. The frontend is deployed separately on Vercel. See [`infra/README.md`](infra/README.md) and [`infra/terraform/README.md`](infra/terraform/README.md).

**Pipeline** (`.github/workflows/deploy-aws.yml`):

```mermaid
flowchart LR
  PR[Pull request] --> CI[backend-ci.yml<br/>tests + build]
  Push[Push to master] --> PF[preflight<br/>repo variables]
  PF --> BLD[build<br/>typecheck, migrate CI DB,<br/>tests, Docker image]
  BLD --> Q[quality gate]
  Q --> APR{production<br/>environment<br/>approval}
  APR --> G[security scan green +<br/>production gate]
  G --> PUSH[push image to ECR<br/>immutable SHA tag]
  PUSH --> DEP[ecs-deploy.sh:<br/>image scan gate → migrate task →<br/>API + worker rollout → verify → smoke]
```

- Deploys run on push to `master` (excluding docs-only and infra-only changes), or manually through `workflow_dispatch` with an existing `image_tag` for rollback.
- The `production` GitHub Environment requires a reviewer approval. Only one production deploy runs at a time.
- AWS access uses GitHub OIDC (`zt-production-github-deploy` role), with no long-lived keys.
- `infra/scripts/ecs-deploy.sh` runs the migration as a one-off ECS task, rolls out the API and worker, checks the deployed image digest against the pushed one, and runs smoke tests. An optional pre-deploy AWS Backup recovery point and last-good-SHA pointer are controlled by repository variables.
- `compliance/production-gate.yaml` lists the production release evidence (technical items block a deploy; the deferred legal/document items are only reported) (`node infra/scripts/production-gate.cjs validate|enforce`). See [`compliance/README.md`](compliance/README.md).

**Staging** has no CI deploy job: `deploy-aws.yml` is production-only by design. Staging is started, deployed and stopped by an operator; follow the on-demand staging guide in [`infra/terraform/README.md`](infra/terraform/README.md#on-demand-staging-environment---complete-deployment-guide).

Details: [`infra/docs/DEPLOYMENT.md`](infra/docs/DEPLOYMENT.md) (pipeline, rollback) and [`docs/OPERATIONS.md`](docs/OPERATIONS.md) (runtime configuration, migrations, required production environment).

---

## 13. Troubleshooting

| Problem | Likely cause and fix |
|---|---|
| Boot fails with an environment validation error naming `DATABASE_URL`, `REDIS_URL` or `JWT_*` | Missing required variable; check `.env` (§5.3) |
| Production-only boot errors with `NODE_ENV=production` locally | Production fail-fasts (TLS CA, `FRONTEND_ORIGIN`, `CREDENTIALS_ENCRYPTION_KEY`, …). Use `NODE_ENV=development` for local work. |
| `ECONNREFUSED 127.0.0.1:5432` | The local DB is on **5433** (`docker-compose.yml`); fix `DATABASE_URL` |
| `extension "vector" is not available` | Use the `pgvector/pgvector` image, not plain `postgres` |
| `TypeORM synchronize is NOT allowed in production` | Set `TYPEORM_SYNCHRONIZE=false` |
| Tables missing after boot | Check that `MIGRATIONS_ON_BOOT` is not `false`, or run the migrations manually (§5.4) |
| `npm run migration:run` cannot connect | It reads only the process environment (no `.env`); use `node -r dotenv/config dist/src/migrate.js run` |
| Cannot log in after setup | Run `npm run seed` with `ADMIN_EMAIL`/`ADMIN_PASSWORD` set |
| Frontend requests blocked by CORS, or the WebSocket is refused | Add the frontend's exact origin to `FRONTEND_ORIGIN` and restart |
| `403 CSRF token missing or invalid` | Cookie-authenticated mutation without `X-CSRF-Token`; see §8.3 |
| Swagger 404 | See §8.4 |
| `npm ci` prints `EBADENGINE` | Your Node is older than `engines` allows; switch to the `.nvmrc` version (§4.1) |
| Port 3001 or 3000 already in use | Another API or frontend is running; stop it or change `PORT` and the frontend's `BACKEND_ORIGIN` together |
| Jobs never processed | The worker is not running (`npm run dev` starts both), or `WORKER_ROLE` excludes the queue |

---

## 14. Contributing

1. Branch from `master` and open a pull request against `master`. CI must be green, and production deploys need an approval.
2. Before pushing, run:
   ```bash
   npm run lint:check && npm run typecheck && npm test
   ```
3. **Schema changes** go through a migration (`npm run migration:generate`), never through `synchronize`. Run `npm run migration:verify` and `npm run schema:drift-check`.
4. **New environment variables** must be added to both `src/config/env.validation.ts` and `.env.example` with the right tag. `env-example-contract.spec.ts` enforces this.
5. **Secrets** must never be committed. `.env`, `.env.local`, `.env.production` and the other local variants are git-ignored (`.env.example` is deliberately tracked), and CI runs a secret scan (`.gitleaks.toml`) on every pull request plus a full-history scan in `security-scan.yml`.
6. Infrastructure changes follow [`infra/terraform/README.md`](infra/terraform/README.md): `fmt`, `validate` and `test` locally, and apply only through the reviewed workflow.
7. Formatting follows `.prettierrc` (`npm run format`).

License: `UNLICENSED` (private, proprietary).
