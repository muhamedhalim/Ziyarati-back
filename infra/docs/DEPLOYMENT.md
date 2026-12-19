# CI/CD and deployment

This document covers how code reaches production: the workflows, the deploy script, who owns the task definition, rollback, and environment configuration. Section numbers §1–§2 are cited by `infra/scripts/ecs-deploy.sh` and `infra/scripts/aws-e2e/deploy.cjs`; keep them stable.

Verified against `.github/workflows/*.yml`, `infra/scripts/*` and `infra/terraform` at `cfaa1ffe` on **2026-12-19**. This is the **definition** of the pipeline. Whether runs currently pass, and what is deployed, is not recorded here: check the Actions history, and `aws ecs describe-services` through an operator session. Labels follow [../../docs/README.md](../../docs/README.md#verification-labels).

## 1. Pipelines [VERIFIED as defined]

| Workflow | Trigger | Jobs | Purpose |
|---|---|---|---|
| `backend-ci.yml` | PR into `master`, push, `workflow_call` | `static`, `unit-core`, `unit-integration`, `unit`, `e2e-shard`/`e2e`, `ai-security`, `ai-audit` | Quality gate: typecheck, lint, invariant specs, unit and e2e tests on real Postgres (pgvector) and Redis, gitleaks on the commits under review. `deploy-aws` waits for it. |
| `deploy-aws.yml` | PR (validation only), push to `master`, `workflow_dispatch` | `preflight`, `build`, `quality`, `deploy-production` | Build once, test, push an immutable SHA tag, then migrate, roll and verify production. **Production only.** |
| `terraform.yml` | PR, push, nightly schedule, `workflow_dispatch` | `static`, `plan`, `preview`, `apply` | fmt, validate and `terraform test` (mocked AWS) on every PR. Plan with the read-only role. Apply only by manual dispatch from the protected `infra-<env>` environment. Nightly drift detection. |
| `security-scan.yml` | PR, push, weekly (Mon 04:17 UTC), dispatch | `codeql`, `trivy-config`, `trivy-image`, `secrets-history`, `sbom` | SAST, IaC and image misconfiguration and vulnerability scanning, a full-history secret scan, and a CycloneDX SBOM |
| `ai-audit.yml` | PR, nightly (02:00 UTC), dispatch | `ai-audit-deterministic`, `ai-audit-live` | AI chatbot regression suites: scripted-model on every PR; live-model on schedule |
| `postgres-18-compat.yml` | weekly (Mon 04:40 UTC), dispatch | `migrations-on-pg18` | Informational: the whole migration chain on PostgreSQL 18 ([TD-14](../../docs/TECHNICAL_DECISIONS.md#td-14-stay-on-postgresql-17)) |
| `staging-power.yml` | dispatch, every 6 h | `power`, `guard` | Start or stop on-demand staging. The schedule stops forgotten sessions ([STAGING-ON-DEMAND.md](STAGING-ON-DEMAND.md)). |
| `gate-variable-watch.yml` | daily (06:41 UTC), dispatch | `watch` | Opens an issue when a repository variable downgrades a deploy security gate |

```mermaid
flowchart LR
  subgraph App["deploy-aws.yml (production)"]
    PF[preflight:<br/>master only, repo variables,<br/>single region] --> B[build: typecheck, migrations on CI DB,<br/>tests, docker build tag=sha]
    B --> Q[quality: backend-ci via workflow_call]
    Q --> G{GitHub Environment<br/>'production'<br/>required reviewer}
    G --> R[release approval +<br/>security scan green +<br/>production gate]
    R --> E[push sha tag to ECR<br/>immutable]
    E --> D[ecs-deploy.sh]
  end
  subgraph Deploy["ecs-deploy.sh"]
    D1[image exists; pin digest] --> D2[ECR scan gate<br/>CRITICAL enforce, HIGH warn]
    D2 --> D3[pre-migration recovery point<br/>AWS Backup, bounded wait]
    D3 --> D4[register revisions:<br/>latest ACTIVE + new image]
    D4 --> D5[run migrate task<br/>require exit 0]
    D5 --> D6[update api + worker;<br/>wait-ecs-rollout.sh]
    D6 --> D7[verify-deployed-image.sh<br/>tag + digest]
    D7 --> D8[smoke: health + readiness]
    D8 --> D9[write last-good-sha]
  end
  subgraph Infra["terraform.yml"]
    F[fmt, validate, test] --> P[plan: read-only role] --> A{infra-production<br/>manual dispatch} --> AP[apply<br/>tf-plan-guard.cjs]
  end
```

**Authentication.** GitHub OIDC assumes `zt-<env>-github-deploy` or the plan or apply roles. Trust is pinned to `repo:<owner>/<repo>:environment:<name>`. There are **no AWS keys in GitHub**. The repository holds only non-secret variables: `AWS_REGION`, `AWS_ACCOUNT_ID_PRODUCTION`, `API_URL_PRODUCTION`, and optional gate settings. `gate-variable-watch` reports any downgrade of those settings.

**Build once.** The image tested in `build` is the one pushed, tagged with the 40-character commit SHA. ECR tags are immutable. `verify-deployed-image.sh` proves that ECS runs exactly that tag **and** digest.

**Migrations before rollout.**
- The migrate task runs `node dist/src/migrate.js run` and must exit 0.
- Production sets `MIGRATIONS_ON_BOOT=false`, so the services do not migrate at start; the migrate task is the only schema writer.
- When `PREDEPLOY_RECOVERY_POINT=on` (`enable_predeploy_recovery_point = true`), an on-demand AWS Backup recovery point is taken first. The deploy stops if it does not complete.

**Rollout.**
- ECS rolling update: minimum 100 %, maximum 200 %, health grace 120 s, and the deployment circuit breaker **with rollback** (`modules/ecs/main.tf:380-400`).
- `wait-ecs-rollout.sh` waits until the new revisions are PRIMARY and COMPLETED, up to `ROLLOUT_TIMEOUT_SECONDS` (default 900).
- If image verification or the smoke test fails, or the rollout cannot be confirmed, `ecs-deploy.sh` puts both services back on their previous revisions (`rollback_services`; `ROLLBACK_ON_FAILURE=off` disables this).

**Smoke test.** `GET /api/v1/health` must return 200, and `GET /api/v1/system/health/readiness` must return 200 with `status` equal to `ok` or `busy`.

**Gates before AWS is touched:**
- `require-release-approval.sh`;
- `require-security-scan.sh` (the `security-scan` run for this SHA is green);
- `production-gate.cjs enforce`: technical checks block, legal items are reported (`compliance/production-gate.yaml`).

### Expand/contract rule for migrations

Old tasks serve traffic during the rolling deploy, and a rollback runs old code on the new schema. Every migration must therefore work with **both** the previous and the new image:
- the **expand** half (add columns, tables or indexes; backfill) ships first;
- the **contract** half (drop or rename) waits for a later release.

`scripts/ci/check-migration-safety.cjs` flags destructive statements. Long or locking DDL follows [MIGRATIONS-BOUNDED.md](MIGRATIONS-BOUNDED.md).

## 2. Who owns the task definition (Terraform vs CI) [VERIFIED]

- **Terraform** owns every task-definition field **except the image in use**: CPU, memory, environment, secrets, roles, logging and health check. The ECS services set `lifecycle.ignore_changes = [task_definition]`.
- **CI** deploys in four steps (`ecs-deploy.sh`, mirrored by `infra/scripts/aws-e2e/deploy.cjs`):
  1. read the **latest ACTIVE revision** of each family (migrate, api, worker);
  2. replace only `image`;
  3. register the result;
  4. update the service.
- **Consequence:** after a Terraform change to environment, secrets or size, run the deploy workflow (or a `workflow_dispatch` with the current SHA) to roll it out. Terraform never silently restarts production, and CI never drops a Terraform configuration change.
- **Never list a key in `app_secret_keys` before its value is stored in Secrets Manager.** A missing key fails every task start.
- **First bootstrap of an environment:** set the tfvars `image_tag` to an image that already exists in ECR (production tfvars holds the placeholder `"bootstrap"`; CI replaces the image on every deploy), or create the services with zero desired tasks until the first image is pushed.

## 3. Rollback

| Situation | Action | Typical time |
|---|---|---|
| New tasks fail health checks | Automatic: the circuit breaker restores the previous revision | 5–10 min |
| Verification or smoke test fails | Automatic: `ecs-deploy.sh` restores the previous revisions | 5–10 min |
| Healthy but behaving wrongly | `deploy-aws.yml` → `workflow_dispatch` with `image_tag=<previous sha>`. The build is skipped, the scan gates are skipped for a redeploy, and migrations are a no-op. The SSM parameter `/ziyaratech/production/last-good-sha` holds the last verified tag. | ~10 min |
| Bad migration | Forward fix (preferred). Otherwise `migrate.js revert` for the latest migration as a one-off task, then redeploy the previous SHA. | 15–30 min |
| Data damage | Pre-deploy recovery point, or PITR ([DISASTER-RECOVERY.md](DISASTER-RECOVERY.md)) | 1–3 h |

## 4. Environment configuration

| Where | What |
|---|---|
| `environments/<env>/terraform.tfvars` (git) | Non-secret application settings in `app_environment` (e.g. `PAYMENT_PROVIDER`, `MIGRATIONS_ON_BOOT`, retention days, feature switches) and the list of secret keys `app_secret_keys` |
| Secrets Manager (not in git) | Everything listed in [SECURITY.md §3](SECURITY.md#3-secrets-tf-defined) |
| Platform module (fixed, generated by Terraform) | `NODE_ENV=production`, `NO_COLOR=1`, `DB_SSL_CA=/app/certs/rds-global-bundle.pem`, `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC=true`, `TRUST_PROXY_HOPS=1`, `WORKER_ROLE`, `STORAGE_PROVIDER=s3`, `S3_BUCKET`, `SES_CONFIGURATION_SET`, `SES_FEEDBACK_QUEUE_URL` (worker), `DB_MAX_CONNECTIONS`, pool sizes |
| Frontend (Vercel, other repository) | `BACKEND_ORIGIN` and `NEXT_PUBLIC_WS_URL` point at `https://api.<domain>`. `NEXT_PUBLIC_*` values are inlined at build time, so the frontend must be redeployed after a change. |

The application-level meaning of each variable is in [../../docs/OPERATIONS.md §2](../../docs/OPERATIONS.md#2-configuration).

## 5. First deploy on an empty database

`migrate run` creates the schema and **some** RBAC rows. No pipeline step runs the seed (`SEED_ON_STARTUP=false` by design). After the first successful migrate, run the compiled seed once as a one-off task on the migrate task definition:

```sh
sh -c 'DATABASE_URL="${DATABASE_URL}?sslmode=require" NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem node dist/src/seed/seed.js'
```

- The seed is idempotent.
- It creates the super admin only when `ADMIN_EMAIL` and `ADMIN_PASSWORD` are provided for that run.
- A new clinic then needs its verification documents approved by a super admin (`POST /tenants/:id/approve`) before tenant APIs work (`ActiveTenantGuard`).

## 6. Not recorded here

- Whether the latest `deploy-aws` and `terraform` runs passed, and which SHA production runs. Check the GitHub Actions history, `/ziyaratech/production/last-good-sha`, and ECS.
- Whether the GitHub Environments (`production`, `infra-production`, `infra-staging`) have their required reviewers configured, and which checks the branch protection requires. These are repository settings outside the code.

The 2026-10-15 CI/CD audit and later pipeline audits are in git history and `docs/archive/`.
