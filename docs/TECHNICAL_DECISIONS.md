# Technical decisions

These are the architecture decisions in force on **2026-12-19**, one entry each. Each entry gives its status, its date, the decision, the reason, and the evidence in code or Terraform that shows it is (or is not) in effect. Labels follow [README.md](README.md#verification-labels).

A superseded decision is removed from this list. Its history stays in git and in the archives: `docs/archive/` and `infra/docs/archive/`. To change a decision, edit its entry and add a dated line under "History".

| # | Decision | Status |
|---|---|---|
| TD-01 | NPHIES egress from a KSA-located static address | Accepted (design only) |
| TD-02 | One image, three process roots | In effect |
| TD-03 | Migrations own the schema; no `synchronize` in production | In effect |
| TD-04 | Production migrates in a deploy task, not at boot | In effect |
| TD-05 | Tenant isolation in the application, with RLS not adopted yet | In effect (RLS planned) |
| TD-06 | WhatsApp templates are per-WABA copies | In effect |
| TD-07 | Asia/Riyadh is the single business clock | In effect |
| TD-08 | Platform billing locked to PAID | In effect |
| TD-09 | Integration platform module boundaries | In effect |
| TD-10 | OpenAI as the only AI provider, with a two-model registry | In effect |
| TD-11 | Tap as the only payment gateway | In effect (features off) |
| TD-12 | AWS eu-central-1 as the only approved region | In effect (D-1) |
| TD-13 | Single-AZ RDS and one NAT gateway | In effect (accepted risk) |
| TD-14 | Stay on PostgreSQL 17 | In effect |
| TD-15 | Exactly one disaster-recovery region | Planned |
| TD-16 | Staging is on demand | In effect |
| TD-17 | WAF in block mode for managed groups and selected rate rules | In effect |
| TD-18 | Patient account and clinic record are separate owners | In effect |

---

## TD-01 NPHIES egress from a KSA host

- **Status:** Accepted on 2026-11-28 as a **design decision only** (owner decision OD-10; spec 020, task T013/T014). No infrastructure is provisioned.
- **Context:**
  - NPHIES whitelists vendors by a static public IP "located in KSA". What that phrase means is open question OQ-NET-03.
  - Production egress today is the NAT gateway Elastic IP in eu-central-1 (`infra/terraform/modules/network/main.tf`, `aws_eip.nat`), which is not in KSA.
  - Whether NPHIES health data may be processed outside KSA is a legal question (OQ-LEG-01, with retention as OQ-LEG-02).
- **Decision:**
  - NPHIES traffic goes through the pluggable `NPHIES_EGRESS_PROXY_URL` seam: an HTTP CONNECT proxy, with TLS and mTLS kept end to end.
  - Three options remain open; none is chosen:
    - **A.** A KSA forward proxy with a static IP.
    - **B.** Moving the NPHIES egress workloads to a KSA region or provider.
    - **C.** A gateway on each clinic's side.
  - AWS `me-central-1` was considered and is **not** proposed, because it is not in KSA.
- **Consequences:**
  - The network owner provisions the egress later, under a separate infrastructure approval.
  - Whitelisting with NPHIES happens only after OQ-NET-03 and OQ-LEG-01 are answered.
  - The application seam is ready, and choosing an option needs only configuration.
- **Evidence:** `NPHIES_EGRESS_PROXY_URL` in `src/config/env.validation.ts`. [VERIFIED] The seam exists. [PLANNED] The egress itself.

**Gating items (unchanged since 2026-11-28):**

| Item | Owner | State |
|---|---|---|
| OQ-NET-03: what "located in KSA" means | NPHIES onboarding | Not sent or answered |
| OQ-LEG-01: PHI processing and hosting outside KSA | Legal counsel | Not obtained |
| OQ-LEG-02: retention periods | Legal counsel / CHI | Not obtained |
| Provider, IP and provisioning | Network owner | Requires a separate infrastructure approval |

## TD-02 One image, three process roots

- **Decision:** API (`main.ts`), worker (`worker.ts`) and migrate (`migrate.ts`) are all built from one image, and only the API serves HTTP. The worker consumes every queue (`WORKER_ROLE=all`), and the API only produces jobs.
- **Why:** Separate images could drift. Keeping consumers out of the API isolates slow jobs from request latency.
- **Evidence:** `Dockerfile`, `src/worker.module.ts`, `queuesForRole()` in `src/queue/queue.constants.ts`. [VERIFIED]
- **Open option:** splitting the worker into `critical` and `dispatch` services is supported but not deployed (`modules/platform/variables.tf`: "dispatch split is Phase 2").
- **Related production settings:** worker 1–3 tasks; API 2–6 tasks with `API_CLUSTER_WORKERS` at its default of 1, so the API scales by adding tasks.

## TD-03 Migrations own the schema

- **Decision:** The physical schema comes only from migrations. `synchronize` is refused in production, and database-level guards (exclusion constraints, partial unique indexes, ledger triggers) are hand-written in migrations.
- **Why:** `synchronize` once silently dropped the `appointments_no_overlap` exclusion constraint (see the header of `1730088000000-AppointmentNoOverlapRepair.ts`).
- **Evidence:** `src/config/typeorm.config.ts:152-191`, `scripts/schema-drift-check.ts`, `src/config/schema-guards/critical-schema-guards.json`. [VERIFIED]

## TD-04 Production migrates in a deploy task

- **Status:** In effect since 2026-11-14 (P1-8 / CICD-03).
- **Decision:** Production sets `MIGRATIONS_ON_BOOT=false`. `infra/scripts/ecs-deploy.sh` runs a one-off migrate task before rolling the services. Development keeps migrating on boot (the code default is `true`).
- **Why:** A long migration inside an API boot failed health checks and stalled deploys. A separate task fails the deploy cleanly instead.
- **Evidence:** production tfvars `MIGRATIONS_ON_BOOT = "false"`; `src/config/run-migrations-with-lock.ts` (bounded advisory-lock poll); `infra/docs/MIGRATIONS-BOUNDED.md`. [VERIFIED as defined]

## TD-05 Tenant isolation in the application (RLS not yet adopted)

- **Decision:** One shared schema. The tenant comes from the authenticated principal, and every query is tenant-predicated. This is enforced by `src/tenant-predicate-invariant.spec.ts`, composite tenant foreign keys and the route-guard suites.
- **State of RLS:**
  - `DB_RLS_CONTEXT` (default `off`) can already set `app.tenant_id` / `app.rls_scope` on each connection.
  - No migration enables RLS or creates a policy.
  - The ADR referenced from code comments as `docs/ADR_RLS_ROLLOUT.md` was never kept on disk; see the resolver in [README.md](README.md#legacy-document-names).
- **Evidence:** `src/config/rls-context.ts`; no `CREATE POLICY` exists in `src/migrations`. [VERIFIED] Isolation in the application. [PLANNED] Database-level RLS.

## TD-06 WhatsApp templates are per-WABA copies

- **Status:** In effect since 2026-12-13.
- **Decision:** A template is identified by (tenant, WABA, name, language). There is one central catalogue in code (100 entries), and each clinic WABA gets its own copy, submitted to Meta and approved by Meta separately. No template is ever shared across WABAs.
- **Why:** Meta scopes templates and approval to one WABA. Template migration works only between WABAs owned by the same Meta business, so no central approval can be reused by a clinic's own WABA.
- **Evidence:**
  - migration `1730193200000-WhatsappTemplatePerWabaIdentity`;
  - `src/modules/whatsapp/template-library/*`;
  - the send gate `WABA_MISMATCH`.
  - Investigation: [WHATSAPP-TEMPLATES-CENTRAL-APPROVAL-AUDIT-2026-12-13.md](WHATSAPP-TEMPLATES-CENTRAL-APPROVAL-AUDIT-2026-12-13.md). [VERIFIED]

## TD-07 Asia/Riyadh is the single business clock

- **Status:** In effect since 2026-12-09 (code). The label normalisation migration is `1730191500000-PlatformTimeZoneNormalize`.
- **Decision:**
  - Instants are stored as `timestamptz` (UTC).
  - Every wall-clock decision uses `PLATFORM_TIME_ZONE = 'Asia/Riyadh'` (`src/common/time/timezone.util.ts`).
  - Zone-less input is read as Saudi wall time.
  - Processes run with `TZ=UTC` (`src/common/process-timezone.ts`).
  - Only `Asia/Riyadh` can be written as a clinic or branch zone.
- **Why:** Mixed zones produced shifted appointments (12:56 shown as 09:56).
- **Details:** [timezone-saudi-standard.md](timezone-saudi-standard.md). [VERIFIED in code] Whether the migration's review rows were resolved on production data is [NOT VERIFIED].

## TD-08 Platform billing locked to PAID

- **Status:** In effect since 2026-12-04.
- **Decision:**
  - `LOCKED_BILLING_MODE` makes the platform PAID-only outside tests.
  - The switch to FREE is refused.
  - Trials and free access are granted per clinic through overrides, not through a platform mode.
- **Evidence:** `src/modules/subscription-billing/billing-mode.service.ts`. [VERIFIED] [PAID-ACTIVATION-RUNBOOK.md](PAID-ACTIVATION-RUNBOOK.md) describes the earlier one-time FREE→PAID switch and is historical.

## TD-09 Integration platform module boundaries

- **Status:** Implemented. The 2026-10 ADR ("Option C") was marked "Proposed" but has been carried out.
- **Decision:**
  - `modules/platform` keeps the shared M2M primitives (API keys, scopes, outbound webhooks, settings, maintenance).
  - `modules/integration` is the thin external API surface.
  - `modules/integration-platform` is the bounded context, split into sub-domains: `admission`, `connections`, `mappings`, `write` (the one mutation path), `idempotency`, `imports`, `sync`, `conflicts`, `providers`, `inbound`, `oauth`, `staff`.
  - The rename to `platform-integrations` was deferred and not done.
- **Deviation from the ADR text:** the inbound webhook controller lives in `integration-platform/inbound/`, not in `modules/integration`.
- **Evidence:** the directory listing of `src/modules/integration-platform/`. [VERIFIED] The original ADR is archived as `docs/archive/architecture/ADR_INTEGRATION_PLATFORM.md`.

## TD-10 OpenAI only, two-model registry

- **Decision:**
  - All LLM, embedding and batch calls go to OpenAI.
  - The registry holds `gpt-5.6-luna` (ECONOMY) and `gpt-5.6-terra` (POWERFUL), both with reasoning effort `none`.
  - The public booking assistant's cost is owned by the platform (`cost_owner = PLATFORM`).
- **Why:** One provider keeps cost accounting, minimisation and residency review in one place.
- **Evidence:** `src/modules/ai/routing/ai-model-registry.ts`, `src/modules/ai/providers/`. [VERIFIED] Other providers are [NOT IMPLEMENTED]: `AZURE_OPENAI_API_KEY` is only read by a monitoring panel.

## TD-11 Tap as the only payment gateway

- **Decision:**
  - `PAYMENT_PROVIDER=tap` in production. A noop gateway exists for development and tests only.
  - One Tap HTTP client.
  - The webhook is the source of money truth, backed by reconciliation.
  - Recurring charges and online booking payments ship off and are turned on through `infra/runbooks/tap-payments-rollout.md`.
- **Evidence:** `src/modules/payments/providers/`; production tfvars `TAP_RECURRING_ENABLED` and `TAP_BOOKING_PAYMENTS_ENABLED` are `"false"`. [VERIFIED as defined]

## TD-12 AWS eu-central-1 as the only approved region (D-1)

- **Status:** The owner confirmed it on 2026-10-08.
- **Decision:**
  - `approved_regions = ["eu-central-1"]`.
  - Every plan fails closed for any other region (module validation and `infra/scripts/region-gate.sh`).
  - The legal question of whether health data may be hosted outside KSA is still open; see [../infra/docs/DATA-RESIDENCY.md](../infra/docs/DATA-RESIDENCY.md) and [../infra/docs/SECURITY.md §6](../infra/docs/SECURITY.md).
- **Evidence:** the production tfvars header. [VERIFIED as defined]

## TD-13 Single-AZ RDS and one NAT gateway (accepted risk)

- **Status:** Owner decisions. NAT reduced to one on 2026-10-16 and fixed at exactly one on 2026-12-14 (specs/023). RDS Multi-AZ postponed on 2026-11-16 (V-1).
- **Decision:**
  - `nat_gateway_count = 1`: the variables refuse any other count.
  - `multi_az = false`.
- **Why:** Cost. The single-AZ failure modes are accepted, and they are covered by backups (35 days) and the DR procedure.
- **Evidence:** production tfvars lines 15–16 and 60. [VERIFIED as defined] Revisit when traffic or contractual availability needs change.

## TD-14 Stay on PostgreSQL 17

- **Decision:** No upgrade to 18 for now. Take 17.x minor versions through automatic minor upgrades and re-check every quarter. The likely blocker for 18 is the burstable instance class.
- **Evidence:**
  - `engine_major_version = "17"`;
  - the `postgres-18-compat.yml` workflow runs the migration chain on 18 as an early warning.
  - The assessment is archived as `infra/docs/archive/POSTGRESQL-18-UPGRADE.md`. [VERIFIED as defined]

## TD-15 Exactly one disaster-recovery region [PLANNED]

- **Status:** Owner decision on 2026-12-14; design only.
- **Decision:**
  - One secondary region at most, with no multi-region design.
  - The code is present: `modules/backup` has the DR KMS key, the vault and the copy rule, all behind `dr_backup_region`.
  - It is off: `dr_backup_region = ""`.
  - Provisioning needs written approval of the region and of the residency question.
- **Evidence:** [../infra/docs/DR-REGION-DESIGN.md](../infra/docs/DR-REGION-DESIGN.md).

## TD-16 Staging is on demand

- **Decision:**
  - The staging stack (`infra/terraform/environments/staging`) is started and stopped on demand (`staging-power.yml`, `infra/scripts/staging-power.sh`), with an 8-hour auto-stop guard.
  - Production deploys do not pass through staging (`deploy-aws.yml` has only a production job).
- **Evidence:** [../infra/docs/STAGING-ON-DEMAND.md](../infra/docs/STAGING-ON-DEMAND.md). Whether staging is running at a given moment is only known from `staging-power.sh status`.

## TD-17 WAF in block mode

- **Decision:**
  - `waf_mode = "block"`: the managed rule groups block.
  - `waf_rate_rules_block = true`, but only for `rate-auth`, `rate-public`, `rate-socketio` and `rate-global-forwarded`; the other rate rules count.
  - Bot Control is off (a paid add-on; a cost decision is pending).
- **Evidence:** production tfvars lines 80–93 and 287. The flip was applied on 2026-10-31, with block verified live on 2026-11-12. [VERIFIED as defined] That last verification is the newest one; the live state has not been re-checked.

---

## TD-18 Patient account and clinic record are separate owners

- **Decision:**
  - The patient's own account (`patients`, `patient_dependents`) and the clinic's record of that person (`customers`) are each authoritative in their own scope. They are **never synced**.
  - Reads across the boundary are allowed; writes are not.
  - The patient side (`patient-portal`, `patient-auth`) writes a clinic record only through `CustomerService`.
  - Only the patient side, plus the account-erasure registry, writes patient accounts.
- **Why:** a clinic's record is the clinic's clinical and legal record (the clinic is the controller). A patient editing their profile must not silently rewrite it, and a clinic must not rewrite the patient's own account.
- **Evidence:** `src/modules/patient-portal/record-ownership-invariant.spec.ts` scans the source and fails the build on any write that crosses the boundary (audit item S-12). [VERIFIED]
- **Note:** the original ADR (`docs/ADR_PATIENT_RECORD_OWNERSHIP.md`) is no longer in the repository. This entry replaces it, and the spec is the enforced definition.

---

### History
- 2026-12-19: consolidated from the NPHIES egress ADR (this file's git history), the integration-platform ADR, the timezone standard, the patient-record ownership invariant (TD-18), and the decisions recorded in the production tfvars and infra design documents.
