# Database

The PostgreSQL data model, how the schema changes, and the guarantees the database itself enforces.

Verified against the code on **2026-12-19** at `cfaa1ffe`. Labels follow [README.md](README.md#verification-labels). Infrastructure (RDS sizing, backups) is in [../infra/docs/ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md).

## 1. Engine and access [VERIFIED]

| Item | Value | Evidence |
|---|---|---|
| Engine | PostgreSQL 17, with extensions `vector` (pgvector) and `btree_gist` | `infra/terraform/environments/production/terraform.tfvars` (`engine_major_version = "17"`), `src/migrations/1730000000000-AiPgVector.ts`, `1730001100000-AppointmentNoOverlap.ts` |
| ORM | TypeORM 1.0, default naming strategy | `package.json`, `src/config/typeorm.config.ts` |
| Column naming | Mixed. Foreign-key columns are camelCase (`"tenantId"`, `"staffId"`); many newer columns are snake_case (`start_at`, `deleted_at`). Raw SQL must match each column's real name. | `docs/schema/schema.sql` |
| Pools | Per-role pool sizes `API_DB_POOL_MAX` / `WORKER_DB_POOL_MAX`, falling back to `DB_POOL_MAX` (default 15). Production tfvars set both to 10. | `src/config/typeorm.config.ts`, tfvars |
| Timeouts | `DB_STATEMENT_TIMEOUT`: API 30 s, worker 120 s by default. Also `DB_IDLE_IN_TRANSACTION_TIMEOUT` and the client-side `DB_QUERY_TIMEOUT`. | `src/config/typeorm.config.ts:218-353` |
| TLS | `DB_SSL_CA` / `DB_SSL_CA_CERT`. Production verifies the RDS CA. | `src/config/database-ssl.ts`, `env.validation.ts` |
| `synchronize` | Refused in production; it throws at boot. A developer can enable it with `TYPEORM_SYNCHRONIZE=true` outside production. | `src/config/typeorm.config.ts:152-191` |

**Runtime role** [PARTIALLY VERIFIED]:
- The code and Terraform support a least-privilege role, `ziyarati_runtime`, that can read and write rows but has no DDL rights (migration `1730186000000-DbRuntimeRole`, `src/config/schema-ddl-policy.ts`, `src/config/db-runtime-role.ts`).
- In Terraform the switch is `db_runtime_role_enabled`. Its default is `false`, and production does not override it. Until it is turned on, the API and worker connect with the migration owner's `DATABASE_URL`.
- Enabling it is a runbook step: `infra/runbooks/db-runtime-role.md`.

## 2. Data model

### 2.1 Entity domains [VERIFIED]

`src/entities/` has 248 TypeScript files in 28 folders: **246 entity classes** (`@Entity` or `@ViewEntity`) plus two enum files. `src/entities/enums.ts` holds the shared enums and lifecycle states; `Staff/professional-title.enum.ts` holds the professional titles.

| Folder | Files | Main aggregates |
|---|---|---|
| `SaaS-Core` | 25 | Tenants, tenant settings, plans, subscriptions, subscription invoices, feature flags, usage, free-access overrides |
| `Finance` | 21 | Expenses, treasury movements, cash-register shifts and closings, finance periods, compensation payouts, consultation sale lines |
| `Nphies` | 29 | NPHIES profiles, credentials, payers, coverages, eligibility, authorizations, claims, communications, exchange evidence |
| `Calendar&Appointments` | 16 | Appointments, appointment services, blocked slots, holidays, waitlist, queue entries, reviews |
| `AI Agent` | 14 | Agents, prompts, knowledge bases, conversations, messages, memories, tool calls, usage and cost logs, quota reservations |
| `Payments` | 13 | Payments, transactions, invoices, refunds, settlements, payment links, merchant accounts, webhook events |
| `Auth&RBAC` | 11 | Users, roles, permissions, refresh tokens (rotation families), MFA, password-setup tokens |
| `CRM` | 11 | Customers (patients of a clinic), addresses, notes, files, tags, segments |
| `Staff` | 11 | Staff, working hours and shifts, staff services, compensation, targets |
| `Integration` | 11 | API keys, connections, id maps, sync runs, conflicts, inbound events, OAuth state, webhook endpoints and deliveries |
| `System` / `System&Lookup` | 10 / 7 | System settings, audit and API logs, outbox jobs, specialties and lookups |
| `Campaigns` | 7 | Campaigns, runs, recipients |
| `Patients` | 7 | ZiyaraBooking patient identity, sessions, dependents, favourites, consents |
| `WhatsApp` | 7 | WhatsApp accounts (WABA, phone numbers), templates, contacts |
| `Notifications` | 6 | Notification templates and rules, scheduled notifications, logs, in-app inbox |
| `Sales` | 6 | Platform sales staff, clinic ownership history, commission targets |
| `Conversations` | 5 | Conversations, messages, participants, attachments |
| `Zatca` | 5 | ZATCA devices, documents, submissions |
| `Analytics` | 4 | Dashboard metrics, report snapshots |
| `Clinical` | 4 | Clinical visit records |
| `ResourcePricing` | 4 | Sellable resources, prices, purchases, entitlement ledger |
| `Services` | 4 | Services, categories, service prices (branch links) |
| `BillingUpgrades`, `Governance`, `SupportTickets`, `Workflows` | 2 each | Upgrade requests; data-subject requests and deletion evidence; tickets; workflows and runs |
| `Multi Branch` | 1 | Branches |

### 2.2 Core relations

```mermaid
erDiagram
  TENANT ||--o{ BRANCH : has
  TENANT ||--|| TENANT_SETTINGS : has
  TENANT ||--o{ SUBSCRIPTION : bills
  TENANT ||--o{ STAFF : employs
  TENANT ||--o{ SERVICE : offers
  TENANT ||--o{ CUSTOMER : serves
  USER ||--o{ STAFF : "is (per tenant)"
  SERVICE ||--o{ SERVICE_PRICE : "linked to branch"
  BRANCH ||--o{ SERVICE_PRICE : ""
  CUSTOMER ||--o{ APPOINTMENT : books
  STAFF ||--o{ APPOINTMENT : attends
  BRANCH ||--o{ APPOINTMENT : at
  APPOINTMENT ||--o{ APPOINTMENT_SERVICE : includes
  APPOINTMENT ||--o{ PAYMENT : "paid by"
  PAYMENT ||--o{ TRANSACTION : "ledger (append-only)"
  PAYMENT ||--o{ REFUND : ""
  INVOICE ||--o{ PAYMENT : settles
  PATIENT ||--o{ CUSTOMER : "linked across clinics"
  CAMPAIGN ||--o{ CAMPAIGN_RUN : ""
  CAMPAIGN_RUN ||--o{ CAMPAIGN_RECIPIENT : ""
```

The diagram is simplified. A ZiyaraBooking `patient` (platform-wide identity) is linked to the per-clinic `customer` rows that hold clinical and commercial data. Tenant-owned tables carry a tenant column, and composite tenant foreign keys (`1730089000000-TenantIsolationForeignKeys`) stop a child row from pointing at another tenant's parent.

## 3. Schema change workflow [VERIFIED]

- **Migrations are the source of truth.** There are 307 migrations, from `1700000000000-BaselineSchema` to `1730194800000-ServiceBranchLinks` (`src/migrations/`). Many have a co-located `.spec.ts`.
- **Running them.** `npm run migration:run | show | revert` (`dist/src/migrate.js`) runs under a Postgres **advisory lock**. The lock is a bounded `pg_try_advisory_lock` poll that fails with a clear message instead of hanging (`src/config/run-migrations-with-lock.ts`).
  - `MIGRATIONS_ON_BOOT` (code default `true`) lets the API and worker apply migrations at boot in development.
  - Production sets `MIGRATIONS_ON_BOOT=false`. There, the deploy runs a one-shot migrate ECS task before the rollout ([OPERATIONS.md §3](OPERATIONS.md#3-migrations), `infra/docs/MIGRATIONS-BOUNDED.md`).
- **Writing one.** `npm run migration:generate` gives a starting point. Hand-written SQL is the norm for constraints, partial indexes and triggers that the entities cannot express.
  - New migrations must be backward-compatible with the previous image, because ECS runs old and new tasks together during a rollout.
  - Long locking DDL must follow the bounded pattern (`infra/docs/MIGRATIONS-BOUNDED.md`, the PR template checklist).
- **Gates:**
  - `npm run schema:drift-check` (`scripts/schema-drift-check.ts`) compares what the entities describe with what the migrations built, against the reviewed baseline `scripts/schema-drift-baseline.json`. Unexpected or stale drift fails it.
  - `npm run migration:verify` (`scripts/verify-migrations.ts`) runs every migration on a throwaway database, then exercises `down`.
  - `test/integration/schema-contract.int-spec.ts` builds a fresh database and asserts the 43 critical guards (§4).
- **Runtime self-check.** `SchemaGuardRegistry` (`src/config/schema-guard.registry.ts`) checks the same 43-guard catalogue (`src/config/schema-guards/critical-schema-guards.json`) at start-up. Its summary is part of `/api/v1/system/health/readiness`.

### Schema snapshot

`docs/schema/schema.sql` is generated by `node scripts/extract-schema.js`. That script is a pure text extractor: it reads the `up()` DDL of every migration, in order, and **never connects to a database**. It was regenerated on 2026-12-19 and covers migrations up to `1730194800000-ServiceBranchLinks`.

Things to know about the snapshot:
- It reflects the migrations, not a live database. If a database disagrees, fix the database.
- `down()` DDL is excluded.
- Objects created by idempotent start-up bootstraps, such as the `ai_memory_embeddings` sidecar, appear only where a migration also creates them.
- Re-run the script after adding a migration. The file is git-ignored.

## 4. Database-level invariants [VERIFIED]

Where a race or a retry could corrupt money, availability or a send, the application check is backed by a database guarantee. The 43 critical guards are listed in `src/config/schema-guards/critical-schema-guards.json`; the main families are below.

| Invariant | Database object |
|---|---|
| No double booking of a staff member | `appointments_no_overlap`: `EXCLUDE USING gist ("staffId" WITH =, tstzrange(start_at, end_at, '[)') WITH &&) WHERE status NOT IN ('CANCELLED','NO_SHOW') AND deleted_at IS NULL` (`1730088000000-AppointmentNoOverlapRepair.ts`). The friendly check is `AvailabilityService.assertBookable` in the booking transaction. |
| Webhook processed once | `uq_txn_webhook_event`, `UQ_sub_invoice_webhook_event`, `UQ_integration_inbound_events_replay` (partial unique indexes) |
| Refund or payment never duplicated | `uq_refund_idem`, `uq_refund_gateway_id`, `uq_payments_appointment_pending`, `uq_settlement_adj_refund`, `UQ_sub_invoice_period` |
| Message or notification sent once | `uq_message_wa_id`, `uq_message_status`, `UQ_notification_logs_source_ref`, `UQ_scheduled_notifications_source_ref` / `_provider_ref`, `UQ_campaign_recipients_provider_ref`, `uq_recipient_run_customer`, `UQ_email_logs_idempotency` |
| Purchases and entitlements idempotent | `UQ_resource_purchases_tenant_idempotency`, `UQ_tenant_entitlement_ledger_source_purchase` / `_refund` |
| Identity uniqueness | `uq_user_email_global` with `ck_user_email_lowercase`; `UQ_customers_tenant_email`, `UQ_customers_tenant_national_id` |
| AI idempotency | `uq_ai_tool_call_idem`, `uq_ai_kb_source_content_hash`, `uq_ai_batch_item_source_chunk` |
| Integration consistency | `UQ_integration_id_map_external` / `_internal`, `UQ_integration_conflicts_open`, `UQ_integration_sync_active`, and the OAuth state uniqueness index |

**Append-only and guarded ledgers.** Triggers reject `UPDATE`/`DELETE`, or changes to protected columns, on these tables:
- `transactions`, `treasury_movements`, `finance_state_transitions`, `cash_closing_submissions`, `cash_shift_variance_reasons` (`*_no_mutate`);
- `cash_register_shifts`, `compensation_payouts`, `consultation_sale_lines`, `expenses` (`*_guard`);
- the NPHIES evidence and claim snapshot tables (`nphies_*_no_mutate`, `nphies_*_snapshot_guard`).

The money rules these ledgers serve are in [FINANCIAL-RULES.md](FINANCIAL-RULES.md).

## 5. pgvector [VERIFIED]

- `CREATE EXTENSION vector` runs in `1730000000000-AiPgVector`.
- Knowledge-base embeddings are stored in `ai_kb_embeddings (kb_id, tenant_id, agent_id, embedding vector(N))`. They have an HNSW index with `vector_cosine_ops`, plus a `(tenant_id, agent_id)` index.
- `N` is `OPENAI_EMBEDDING_DIM`, default 1536. The migration reads the same variable as the bootstrap, so the two cannot disagree.
- AI memories keep their scalar data in `ai_memories` and their vectors in the `ai_memory_embeddings` sidecar.
- Every similarity query is filtered by tenant (and agent) first.

## 6. Tenant isolation in the database

**Row-level security: [NOT IMPLEMENTED].** No migration runs `ENABLE ROW LEVEL SECURITY` or `CREATE POLICY`. `DB_RLS_CONTEXT` (default `off`, `src/config/rls-context.ts`) only sets session variables (`app.tenant_id`, `app.rls_scope`) that a future policy could read.

Isolation today rests on:
- tenant-predicated queries, checked by `src/tenant-predicate-invariant.spec.ts` with exceptions in `src/tenant-predicate.baseline.json`;
- composite tenant foreign keys;
- the guard and e2e suites.

See [SECURITY.md §4](SECURITY.md#4-tenant-isolation).

## 7. Data lifecycle

- **Soft delete.** Only some entities soft-delete: 23 entity files use TypeORM `@DeleteDateColumn` (`deleted_at`), among them appointments, customers, staff and services. Unique indexes that must ignore deleted rows are partial (`… WHERE deleted_at IS NULL`).
- **Retention.** Retention sweeps run on the worker schedule. `src/retention-run.ts` is the manual operator run, and `RETENTION_*` settings control it, for example `RETENTION_AI_TRANSCRIPTS_DAYS=365` in production tfvars. The policy tables are generated into `infra/docs/RETENTION-POLICY.md`.
- **Erasure and export** of a data subject: the `data-governance` module (`/privacy/requests`), with lock rules in [PRIVACY-REQUESTS-LOCK-POLICY.md](PRIVACY-REQUESTS-LOCK-POLICY.md).
- **Tenant off-boarding:** `src/tenant-offboard.ts`.
- **Field encryption** of sensitive columns: `src/field-encryption-run.ts`, `src/credentials-reencrypt.ts` and `src/common/crypto`.

## 8. Backups and restore

These are infrastructure facts: see [../infra/docs/ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md) and [../infra/docs/DISASTER-RECOVERY.md](../infra/docs/DISASTER-RECOVERY.md). The production tfvars define 35-day automated backups on a Single-AZ instance, with no cross-region copy.
