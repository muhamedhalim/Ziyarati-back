# Ziyarati backend documentation

The entry point to all documentation of `Ziyarati-back`: the NestJS API, worker and migrate processes, the database, integrations, and the AWS infrastructure.

**The code is the source of truth.** On **2026-12-19** these documents were rewritten from the code (`src/`), the Terraform (`infra/terraform/`) and the CI workflows (`.github/workflows/`). Every section carries a [verification label](#verification-labels). If a document and the code disagree, the code wins: fix the document in the same change.

How to run the project locally is in the repository [README.md](../README.md).

## Map

### Reference (start here)

| Document | Answers |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the system is built: processes, request pipeline, tenancy, queues and outbox, realtime, durability contract |
| [BACKEND_REFERENCE.md](BACKEND_REFERENCE.md) | What each of the 67 modules does, grouped by domain, including AI, payments, billing, messaging and tracking links |
| [DATABASE.md](DATABASE.md) | Entities, key relations, migrations workflow, database-level invariants, pgvector, data lifecycle |
| [API_AND_INTEGRATIONS.md](API_AND_INTEGRATIONS.md) | API surfaces, inbound and outbound webhooks, every external provider (Tap, Meta WhatsApp, Wafeq/ZATCA, NPHIES, Geoapify, SES, SMS) |
| [SECURITY.md](SECURITY.md) | Application security: authentication, MFA state, RBAC, tenant isolation, rate limiting, data protection, known gaps |
| [OPERATIONS.md](OPERATIONS.md) | Running it: configuration, migrations, observability, queues and DLQ, operator CLIs, troubleshooting |
| [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md) | Current architectural decisions (TD-01 to TD-18): what was decided, why, and the evidence |

### Infrastructure (`infra/docs/`)

| Document | Answers |
|---|---|
| [ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md) | AWS architecture: network, compute, data stores, edge, backup, monitoring, environments, cost |
| [SECURITY.md](../infra/docs/SECURITY.md) | AWS security: IAM and OIDC, secrets, WAF, isolation, region and data boundary (D-1), detection, control map |
| [DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md) | The 8 CI/CD workflows, the deploy script, task-definition ownership, rollback |
| [TERRAFORM.md](../infra/docs/TERRAFORM.md) | Terraform layout, state, conventions, how to plan and apply |
| [APPLY-LOG.md](../infra/docs/APPLY-LOG.md) | The record of real Terraform applies: the only evidence of what was deployed and when |
| [STAGING-ON-DEMAND.md](../infra/docs/STAGING-ON-DEMAND.md), [POWER-SWITCH.md](../infra/docs/POWER-SWITCH.md) | Starting and stopping staging; stopping and starting production |
| [DISASTER-RECOVERY.md](../infra/docs/DISASTER-RECOVERY.md), [DR-REGION-DESIGN.md](../infra/docs/DR-REGION-DESIGN.md) | Restore procedures and measured drills; the planned DR region (design only) |
| [MIGRATIONS-BOUNDED.md](../infra/docs/MIGRATIONS-BOUNDED.md), [STORAGE-PURGE-ROLLOUT.md](../infra/docs/STORAGE-PURGE-ROLLOUT.md) | Migration locking and timeouts; worker-only S3 deletion |
| [INCIDENT-RESPONSE.md](../infra/docs/INCIDENT-RESPONSE.md) | Security incident and personal-data breach procedure |
| [DATA-RESIDENCY.md](../infra/docs/DATA-RESIDENCY.md) | Where data lives, region strategy, data flows F1–F18, PDPL status register |
| [DATA-CLASSIFICATION.md](../infra/docs/DATA-CLASSIFICATION.md), [RETENTION-POLICY.md](../infra/docs/RETENTION-POLICY.md), [SUBPROCESSORS.md](../infra/docs/SUBPROCESSORS.md) | Tables **generated from code** (`compliance-docs.spec.ts`). Edit the source register, not the table. SUBPROCESSORS also holds the processor-agreement checklist. |

Release and legal gate: [compliance/README.md](../compliance/README.md) and `compliance/production-gate.yaml`.

### Topic documents (`docs/`)

| Document | Answers |
|---|---|
| [FINANCIAL-RULES.md](FINANCIAL-RULES.md) | Canonical definitions of every financial metric (revenue, collections, refunds, VAT) |
| [PARTNER_INTEGRATION_GUIDE.md](PARTNER_INTEGRATION_GUIDE.md) | Partner API guide. **Generated**: `src/config/integration-api-guide.spec.ts` compares it with the served guide; never edit it by hand. |
| [PRIVACY-REQUESTS-LOCK-POLICY.md](PRIVACY-REQUESTS-LOCK-POLICY.md) | How privacy (data-subject) requests are handled while a clinic is locked for billing |
| [SECURITY_DATASTORE_PRODUCTION.md](SECURITY_DATASTORE_PRODUCTION.md) | How the application authenticates to the production database and Valkey |
| [timezone-saudi-standard.md](timezone-saudi-standard.md) | Asia/Riyadh as the single business clock ([TD-07](TECHNICAL_DECISIONS.md#td-07-asiariyadh-is-the-single-business-clock)) |
| [BRANCH-MAP-LOCATION.md](BRANCH-MAP-LOCATION.md) | The branch map location picker and its Geoapify proxy |
| [nphies/](nphies/) | NPHIES (spec 020): rollout plan, capacity, retry semantics, regression baseline, OBA registers, threat model, pentest plan |
| [schema/schema.sql](schema/schema.sql) | Physical schema snapshot, generated by `node scripts/extract-schema.js` (git-ignored; regenerate it locally) |
| [runbooks/](#runbooks) | Backend runbooks (finance scripts, ZATCA e-invoicing) |
| `product/` | Arabic product and marketing guides for clinics. Business documents, **not verified** against code, and not in git. |

### Historical records kept at their path

Code, tests or Terraform cite these files, so they stay where they are. Each one starts with a banner pointing to the current document. **Their findings are dated; do not read them as current facts.** Only `PAID-ACTIVATION-RUNBOOK.md` is in git. The others are git-ignored working records that exist only in local checkouts, as before the consolidation.

[AUTH_CONCURRENCY_GC_AUDIT.md](AUTH_CONCURRENCY_GC_AUDIT.md) · [RATE-LIMITING-DOS-AUDIT.md](RATE-LIMITING-DOS-AUDIT.md) · [WHATSAPP-TEMPLATES-CENTRAL-APPROVAL-AUDIT-2026-12-13.md](WHATSAPP-TEMPLATES-CENTRAL-APPROVAL-AUDIT-2026-12-13.md) · [PAID-ACTIVATION-RUNBOOK.md](PAID-ACTIVATION-RUNBOOK.md) · [quality/MESSAGING-LIFECYCLE-AUDIT-2026-11-06.md](quality/MESSAGING-LIFECYCLE-AUDIT-2026-11-06.md) · [quality/finance-query-review.md](quality/finance-query-review.md) · [rate-limit-proposed-changes/](rate-limit-proposed-changes/README.md)

## Verification labels

| Label | Meaning |
|---|---|
| **[VERIFIED]** | Checked against the code, Terraform or workflow files on the date in the document. The evidence is a file path, usually with a line number. |
| **[PARTIALLY VERIFIED]** | Part of the claim is in the code; part depends on something not checked, such as a provider's behaviour, a production setting or live data. The document says which part is which. |
| **[NOT IMPLEMENTED]** | Described or planned somewhere, but absent from the code (for example, PostgreSQL RLS policies). |
| **[NOT VERIFIED]** | Could not be checked in this pass (for example, the live AWS state). It carries the date of the last evidence if any exists. |
| **[PLANNED]** | A decided or designed future state that does not exist yet. |

For infrastructure, the documents keep four states apart:
- **TF-defined:** in `infra/terraform`.
- **Deployed:** shown by [APPLY-LOG.md](../infra/docs/APPLY-LOG.md) or a dated record.
- **Runtime-verified:** observed live, with a date.
- **Planned.**

A value in Terraform is not proof that it is deployed. No live AWS check was made on 2026-12-19.

## Reading path for a new engineer

1. [README.md](../README.md): set up and run the API, worker and tests locally.
2. [ARCHITECTURE.md](ARCHITECTURE.md): the shape of the system and the rules every request follows.
3. [BACKEND_REFERENCE.md](BACKEND_REFERENCE.md): find the modules you will touch.
4. [DATABASE.md](DATABASE.md): before writing an entity or a migration. Then the expand/contract rule in [infra DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md#expandcontract-rule-for-migrations).
5. [SECURITY.md](SECURITY.md): guards, permissions and tenant scoping that every new endpoint must respect.
6. [API_AND_INTEGRATIONS.md](API_AND_INTEGRATIONS.md): if you touch a webhook or an external provider.
7. [OPERATIONS.md](OPERATIONS.md) and [infra DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md): how a change reaches production and how to roll it back.
8. [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md): read this before proposing a change to any decision it records.

## Runbooks

Step-by-step procedures. Most need AWS operator access; each one states what it changes.

**Backend (`docs/runbooks/`)**
- [finance-scripts.md](runbooks/finance-scripts.md): finance scripts and the finance release runbook.
- [zatca-einvoicing.md](runbooks/zatca-einvoicing.md): ZATCA e-invoicing through Wafeq (spec 021; disabled until configured).

**Infrastructure (`infra/runbooks/`)**

| Area | Runbooks |
|---|---|
| Operations and on-call | [on-call.md](../infra/runbooks/on-call.md), [READINESS-ACTIONS.md](../infra/runbooks/READINESS-ACTIONS.md), [recurring-security-checks.md](../infra/runbooks/recurring-security-checks.md), [nphies-incidents.md](../infra/runbooks/nphies-incidents.md) |
| Database | [db-access.md](../infra/runbooks/db-access.md), [db-runtime-role.md](../infra/runbooks/db-runtime-role.md), [index-evidence-collection.md](../infra/runbooks/index-evidence-collection.md), [payment-gateways-table-drop.md](../infra/runbooks/payment-gateways-table-drop.md), [field-encryption-rollout.md](../infra/runbooks/field-encryption-rollout.md), SQL helpers in `infra/runbooks/sql/` |
| Recovery and drills | [dr-drill-record.md](../infra/runbooks/dr-drill-record.md), [dr-drill-2026-11-24.md](../infra/runbooks/dr-drill-2026-11-24.md), [valkey-failover-drill.md](../infra/runbooks/valkey-failover-drill.md), [capacity-proof.md](../infra/runbooks/capacity-proof.md), [staging-rehearsals-023.md](../infra/runbooks/staging-rehearsals-023.md) |
| Secrets and identity | [secret-rotation.md](../infra/runbooks/secret-rotation.md), [valkey-token-rotation.md](../infra/runbooks/valkey-token-rotation.md), [iam-admin-user-hardening.md](../infra/runbooks/iam-admin-user-hardening.md), [edge-proxy-token-rollout.md](../infra/runbooks/edge-proxy-token-rollout.md) |
| MFA | [mfa-readiness-checklist.md](../infra/runbooks/mfa-readiness-checklist.md), [mfa-go-live-order.md](../infra/runbooks/mfa-go-live-order.md), [mfa-terraform-change.md](../infra/runbooks/mfa-terraform-change.md), [mfa-rollout.md](../infra/runbooks/mfa-rollout.md) |
| Edge, DNS, email, uploads | [waf-rate-rules-review.md](../infra/runbooks/waf-rate-rules-review.md), [dns-email-hardening.md](../infra/runbooks/dns-email-hardening.md), [security-log-alarms.md](../infra/runbooks/security-log-alarms.md), [malware-scan.md](../infra/runbooks/malware-scan.md), [retention-schedule.md](../infra/runbooks/retention-schedule.md) |
| Providers | [tap-payments-rollout.md](../infra/runbooks/tap-payments-rollout.md), [tap-phase6-verification.md](../infra/runbooks/tap-phase6-verification.md), [sms-provider-switch.md](../infra/runbooks/sms-provider-switch.md) |
| Account and Terraform | [bootstrap-state-to-s3.md](../infra/runbooks/bootstrap-state-to-s3.md), [org-guardrails-rollout.md](../infra/runbooks/org-guardrails-rollout.md) (SCPs, not applied), [graviton-trial.md](../infra/runbooks/graviton-trial.md), [p3-hygiene.md](../infra/runbooks/p3-hygiene.md) |
| Dated operator checklists | [phase1-operator-steps.md](../infra/runbooks/phase1-operator-steps.md), [phase2-operator-steps.md](../infra/runbooks/phase2-operator-steps.md), [phase3-operator-steps.md](../infra/runbooks/phase3-operator-steps.md), [p1-operator-steps.md](../infra/runbooks/p1-operator-steps.md) |
| History | [railway-to-aws-migration.md](../infra/runbooks/railway-to-aws-migration.md): the completed move from Railway to AWS |

A drill or test record is filed as `infra/runbooks/<name>-YYYY-MM-DD.md`, following [dr-drill-2026-11-24.md](../infra/runbooks/dr-drill-2026-11-24.md).

**Load and integrity reports (`tests/load/reports/`)** are dated records of load tests and of the P0–P2 database-integrity and performance work, for example [FINAL_REPORT.md](../tests/load/reports/FINAL_REPORT.md) and [P0.3_REPAIR_RUNBOOK.md](../tests/load/reports/P0.3_REPAIR_RUNBOOK.md). Treat their numbers as measurements from their date.

## Archive

Superseded audits, reports and plans:
- **`docs/archive/`**: local only and git-ignored. The full pre-consolidation copy of both documentation folders is in a backup zip outside the repository, dated 2026-12-19.
- **[`infra/docs/archive/`](../infra/docs/archive/)**: tracked in git.

The index of both archives is `docs/archive/README.md`, which is in the archive folder itself. **Never cite an archived finding as current.** Re-check it against the code first.

## Legacy document names

Code comments, tests and Terraform still cite some documents by names that no longer exist. Use this table to find the subject. When you next touch such a comment, update the reference to the current document.

| Cited name | Cited by | Subject now in |
|---|---|---|
| `docs/CACHING_QUEUES_AUDIT.md` (§0.x) | ~78 source files | The original is no longer in the repository. Queues, outbox and caching: [ARCHITECTURE.md §5](ARCHITECTURE.md#5-async-backbone-verified), [OPERATIONS.md §5](OPERATIONS.md#5-queues-and-background-jobs-verified). Its § numbers cannot be resolved. |
| `docs/ADR_RLS_ROLLOUT.md` | `app.module.ts`, `rls-context.ts`, env validation, ~5 more | The original is no longer in the repository. [TD-05](TECHNICAL_DECISIONS.md#td-05-tenant-isolation-in-the-application-rls-not-yet-adopted), [DATABASE.md §6](DATABASE.md#6-tenant-isolation-in-the-database). RLS policies are not implemented. |
| `docs/ADR_PATIENT_RECORD_OWNERSHIP.md` | `record-ownership-invariant.spec.ts` | The original is no longer in the repository. [TD-18](TECHNICAL_DECISIONS.md#td-18-patient-account-and-clinic-record-are-separate-owners) |
| `docs/REDIS_CAPACITY.md` | `app-redis.service.ts`, `docker-compose.yml` | The original is no longer in the repository. Valkey sizing and policy: [infra ARCHITECTURE.md §5](../infra/docs/ARCHITECTURE.md#5-valkey-queues-cache-locks-tf-defined) |
| `docs/PERFORMANCE_INFRASTRUCTURE.md` | `cluster-bootstrap.ts`, env validation, a perf script | Archived: `docs/archive/performance-cost/PERFORMANCE.md` Part G. Current process model: [OPERATIONS.md §1](OPERATIONS.md#1-process-roots-and-image-verified). |
| `docs/PERFORMANCE_*.md` (BASELINE, AUDIT, BACKEND, CACHE, DATABASE, …) | — | Archived: `docs/archive/performance-cost/PERFORMANCE.md` |
| `docs/LOGGING-PRIVACY-REMEDIATION.md` | `logger-privacy.spec.ts`, `tracing.ts`, `bootstrap/main.tf` | Archived: `docs/archive/logging/LOGGING.md` Part E. Current log privacy: [SECURITY.md §7](SECURITY.md#7-data-protection), [OPERATIONS.md §4](OPERATIONS.md#4-observability-verified-as-defined). |
| `LOGGING.md`, `LOGGING-AUDIT.md`, `LOGGING-SECURITY-AUDIT.md`, `docs/SECURITY_ALERTING_HANDOFF.md` | — | Archived: `docs/archive/logging/LOGGING.md` |
| `docs/AI_FINOPS_HARDENING.md`, `docs/AI_MODEL_LIVE_VERIFICATION.md`, `docs/AI-OPERATIONS.md` | AI evaluation spec, `ai-model-registry.ts` and specs | Archived: `docs/archive/ai/AI-OPERATIONS.md` Parts B and C. Current AI: [BACKEND_REFERENCE.md §4](BACKEND_REFERENCE.md#4-ai), [TD-10](TECHNICAL_DECISIONS.md#td-10-openai-only-two-model-registry). |
| `docs/SECURITY-*.md`, `docs/FINAL-SECURITY-VERIFICATION.md`, the old 276 KB `docs/SECURITY.md` | — | Archived: `docs/archive/security/SECURITY-consolidated-2026-10-15.md`. Current: [SECURITY.md](SECURITY.md). |
| `docs/PAYMENTS.md`, `docs/FINANCIAL-*.md` (audit, remediation, test matrix), `docs/PAYMENT-SUBSCRIPTION-CHECKLIST.md` | — | Archived: `docs/archive/payments-billing/PAYMENTS.md`. Current: [BACKEND_REFERENCE.md §5](BACKEND_REFERENCE.md#5-payments-billing-and-finance), [FINANCIAL-RULES.md](FINANCIAL-RULES.md). |
| `docs/DEPLOYMENT.md` | — | Renamed to [OPERATIONS.md](OPERATIONS.md) (git history kept) |
| `docs/infrastructure/ADR-nphies-ksa-egress.md` | — | Renamed to [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md) TD-01 (git history kept) |
| `docs/ADR_INTEGRATION_PLATFORM.md` | — | [TD-09](TECHNICAL_DECISIONS.md#td-09-integration-platform-module-boundaries). The original is archived in `docs/archive/architecture/`. |
| `docs/MARKETING-TRACKING-LINKS.md` | — | [BACKEND_REFERENCE.md §2.1](BACKEND_REFERENCE.md#21-tracking-links-and-attribution-verified-in-code-production-switch-not-verified) |
| `docs/WHATSAPP-NUMBER-REGISTRATION.md`, `docs/WHATSAPP-TEMPLATES-LIFECYCLE.md` | — | [API_AND_INTEGRATIONS.md §4.2](API_AND_INTEGRATIONS.md#42-meta-whatsapp-cloud-api). The lifecycle original is in `docs/archive/messaging-whatsapp/`. |
| `docs/schema/README.md` | — | [DATABASE.md §3](DATABASE.md#3-schema-change-workflow-verified) |
| `docs/docs2/README.md` (2026-10-15 index) | — | This file |
| `docs/security-compliance/assessment/P0-6-WAF-OBSERVATION.md` | production `terraform.tfvars` | Archived: `docs/archive/compliance-assessment-2026-10-31/P0-6-WAF-OBSERVATION.md`. Current WAF: [infra SECURITY.md §4](../infra/docs/SECURITY.md#4-waf-tf-defined-block-applied-2026-11-24-per-apply-log). |
| `docs/quality/finance-perf-report.md` | `scripts/perf/finance-perf.ts` | Not a document: the output file that script writes when run |
| `infra/docs/COST-MODEL.md`, `AWS-COST-*.md`, `AWS-RDS-RIGHT-SIZING-REVIEW.md`, `COST.md` | network and platform `variables.tf` | [`infra/docs/archive/COST.md`](../infra/docs/archive/COST.md) (cost model = Part B). Current: [infra ARCHITECTURE.md §12](../infra/docs/ARCHITECTURE.md#12-cost-not-verified-dated-figures). |
| `infra/docs/CURRENT-STATE-AUDIT.md`, `WELL-ARCHITECTED-REVIEW.md`, `AWS-INFRASTRUCTURE-AUDIT.md`, `AWS-AUDIT-EVIDENCE.md`, `INFRASTRUCTURE-AUDITS.md` | `Dockerfile`, `infra/terraform/.trivyignore.yaml` | [`infra/docs/archive/INFRASTRUCTURE-AUDITS.md`](../infra/docs/archive/INFRASTRUCTURE-AUDITS.md): Part B is the current-state audit, Part C the Well-Architected review |
| `infra/docs/SCALING.md`, `SCALING-ROADMAP.md`, `AWS-AUTOSCALING-REVIEW.md` | — | [`infra/docs/archive/SCALING.md`](../infra/docs/archive/SCALING.md). Current: [infra ARCHITECTURE.md §2.2](../infra/docs/ARCHITECTURE.md#22-compute-ecs-fargate-one-image-three-roots). |
| `infra/docs/ALERT-POLICY.md` | — | [infra ARCHITECTURE.md §10.2](../infra/docs/ARCHITECTURE.md#102-email-policy-tf-defined-2026-12-14-deployed-not-verified) |
| `infra/docs/AWS-SECURITY.md` | — | [infra SECURITY.md §8](../infra/docs/SECURITY.md#8-control-map-where-each-boundary-control-lives) |
| `infra/docs/DPA-REQUIREMENTS.md` | — | [SUBPROCESSORS.md](../infra/docs/SUBPROCESSORS.md#processor-agreements-what-is-missing-and-who-decides) |
| `infra/docs/AWS-SERVICES.md` | — | [infra ARCHITECTURE.md](../infra/docs/ARCHITECTURE.md) |
| `infra/docs/AWS-REGION-STRATEGY.md`, `DATA-FLOW.md`, `PDPL-COMPLIANCE.md`, `TRANSFER-IMPACT-ASSESSMENT.md` | — | [DATA-RESIDENCY.md](../infra/docs/DATA-RESIDENCY.md) Parts C–F |
| `infra/docs/RIGHT-SIZING-2026-10-16.md`, `AWS-RDS-DATABASE-STRATEGY-2026-10-30.md`, `PRODUCTION-VALIDATION-2026-11-16.md`, `STAGE-6-REMEDIATION-REPORT.md`, `PENTEST-SCOPE-2026-11.md`, `POSTGRESQL-18-UPGRADE.md`, `WAF-VERIFICATION-2026-11-24.md` | — | Moved unchanged to [`infra/docs/archive/`](../infra/docs/archive/). The PostgreSQL decision is [TD-14](TECHNICAL_DECISIONS.md#td-14-stay-on-postgresql-17). |
| `docs/CI-CD-WORKFLOW-AUDIT.md` | — | Was Part C of `infra/docs/DEPLOYMENT.md` (see git history). Current pipeline: [infra DEPLOYMENT.md](../infra/docs/DEPLOYMENT.md). |
| `infra/docs/MIGRATION.md`, `infra/runbooks/dns-cutover-railway-to-aws.md`, `infra/runbooks/railway-to-aws-data-migration.md` | `infra/scripts/railway-migrate-task.sh` | [railway-to-aws-migration.md](../infra/runbooks/railway-to-aws-migration.md) Parts B–D |
| Other former `docs/` reports (quality phases, WhatsApp library reports, MFA and security audits of November 2026, the 2026-09 architecture set, the 2026-10-31 compliance assessment) | — | `docs/archive/<topic>/`, listed in `docs/archive/README.md` |

## Keeping the documentation correct

- Change a document in the same pull request as the code it describes. Give the section a verification label and the file path that proves it.
- Never edit a block between `BEGIN GENERATED` and `END GENERATED`. Edit the source register, then run `UPDATE_COMPLIANCE_DOCS=1 npx jest compliance-docs`.
- Regenerate `schema/schema.sql` with `node scripts/extract-schema.js` after adding migrations.
- Never put secrets, account IDs, real email addresses or private hostnames in a document. Use `<account-id>`, `<owner>/<repo>` and similar placeholders.
- To add a document, first check whether one of the files above already owns the topic. Most changes belong in an existing section.
