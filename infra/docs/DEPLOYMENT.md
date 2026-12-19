# CI/CD and deployment architecture

| | |
|---|---|
| **Last revised** | 2026-10-15 (consolidation); sources dated 2026-10-09 … 2026-10-15 |
| **Documentation status** | Consolidated. Part A is current-state and verification; later parts are preserved dated documents. |
| **Scope** | GitHub Actions pipelines, deployment mechanics on ECS, task-definition ownership, rollback, first deploy on an empty database, and the 2026-10-15 workflow audit. |
| **Code references** | `.github/workflows/{deploy-aws,terraform,ai-audit}.yml`, `infra/scripts/{ecs-deploy,verify-deployed-image,ecr-scan-gate}.sh` |

## Contents

- [Part A: Current state and verification](#part-a-current-state-and-verification)
  - [A.1 Where things stand](#a1-where-things-stand)
  - [A.2 Open items](#a2-open-items)
  - [A.3 Source documents merged into this file](#a3-source-documents-merged-into-this-file)
- [Part B: Deployment architecture](#part-b-deployment-architecture)
  - [1. Pipelines](#1-pipelines)
  - [2. Who owns the task definition (Terraform vs CI)](#2-who-owns-the-task-definition-terraform-vs-ci)
  - [3. Rollback](#3-rollback)
  - [4. Environment configuration](#4-environment-configuration)
  - [5. Frontend (Vercel) changes at cutover](#5-frontend-vercel-changes-at-cutover)
  - [6. First deploy on an EMPTY database: run the seed (found 2026-10-08)](#6-first-deploy-on-an-empty-database-run-the-seed-found-2026-10-08)
- [Part C: CI/CD workflow audit (2026-10-15)](#part-c-cicd-workflow-audit-2026-10-15)
  - [1. Executive summary](#1-executive-summary)
  - [2. Current architecture and triggers (before this change)](#2-current-architecture-and-triggers-before-this-change)
  - [3. Terraform static failure — root cause status](#3-terraform-static-failure--root-cause-status)
  - [4. Why deployment succeeded while Terraform failed](#4-why-deployment-succeeded-while-terraform-failed)
  - [5. Purpose of ai-audit.yml](#5-purpose-of-ai-audityml)
  - [6. Files changed](#6-files-changed)
  - [7. Final trigger policy](#7-final-trigger-policy)
  - [8. Verification (local; GitHub runtime NOT exercised)](#8-verification-local-github-runtime-not-exercised)
  - [9. Remaining risks](#9-remaining-risks)
  - [10. Runs used for verification](#10-runs-used-for-verification)
  - [11. Execution statement](#11-execution-statement)

---


## Part A: Current state and verification

> Authored in the 2026-10-15 consolidation. Part B is the deployment architecture (pipelines, task-definition
> ownership, rollback, first-deploy seed); Part C is the 2026-10-15 CI/CD workflow audit. The service-level
> operator reference remains [`Ziyarati-back/DEPLOYMENT.md`](../../DEPLOYMENT.md). Where Part A and a later part
> disagree, **Part A wins**.

### A.1 Where things stand

- **Pipelines as designed exist**: `deploy-aws.yml` (build once, immutable SHA tag, reviewer-gated, migrate
  task, ECS rolling deploy with circuit breaker, image verification, smoke test), `terraform.yml` (fmt,
  validate, tests, read-only plan on PR/push; apply is manual `workflow_dispatch` in `infra-production`),
  `ai-audit.yml`.
- **Two real defects were found and fixed in the 2026-10-15 audit** and the fixes are present in the tree:
  1. `ai-audit.yml` used the `secrets` context in step `if:` conditions (invalid on every trigger) — the
     workflow now passes the secret through `env:` (`OPENAI_KEY_PRESENT`, `OPENAI_API_KEY`).
  2. `deploy-aws.yml` would redeploy production on sibling-workflow changes — `paths-ignore` now lists
     `.github/workflows/terraform.yml` and `ai-audit.yml` (plus `infra/**`, `compliance/**`, `docs/**`, `**/*.md`).
- **The originally reported failing `static` job was never explained.** The failing log could not be retrieved
  (private repo, no `gh`/token). Every step reproduced locally at `f7c484d` passes. **Not Verified** on GitHub.
- **No GitHub Actions run of the fixed workflows was performed** by that audit.

### A.2 Open items

| Item | Status |
|---|---|
| A real CI run of all three workflows after the fixes | **Not Verified** |
| Module `.terraform.lock.hcl` files not committed (unpinned `aws` provider in module tests) | **Pending** decision |
| `terraform.yml` preview/apply have no `github.ref == master` guard (protection = environment + OIDC trust) | **Accepted / Pending** |
| `ai-audit` live job is skipped when `OPENAI_API_KEY` is unset | **Not Verified** (secret presence) |
| Staging deploy job (no staging stack exists) | **Pending** |

### A.3 Source documents merged into this file


| Former file | Now |
|---|---|
| `Ziyarati-back/infra/docs/DEPLOYMENT.md` (this path is kept — referenced by workflow header comments) | [Part B](#part-b-deployment-architecture) |
| `Ziyarati-back/docs/CI-CD-WORKFLOW-AUDIT.md` | [Part C](#part-c-cicd-workflow-audit-2026-10-15) |


---

## Part B: Deployment architecture

Former top-level content of `infra/docs/DEPLOYMENT.md` (path unchanged). Section numbers are its own.

### 1. Pipelines

```mermaid
flowchart LR
  subgraph App["deploy-aws.yml (Ziyarati-back) — production only"]
    PF[preflight: master only,<br/>repo variables set] --> T[typecheck + unit tests]
    T --> I[docker build once<br/>tag = git sha]
    I --> G{GitHub Environment<br/>'production'<br/>required reviewer}
    G --> E2[push sha tag to ECR<br/>immutable] --> M2[scan gate, migrate task,<br/>ECS roll + rollback check] --> V[verify-deployed-image.sh<br/>ECS runs this tag + digest] --> S2[smoke: /api/v1/health + readiness]
  end
  subgraph Infra["terraform.yml"]
    F[fmt -check] --> V2[validate + terraform test] --> P[plan, production<br/>read-only role] --> A{approval<br/>'infra-production'<br/>manual dispatch only} --> AP[apply]
  end
```

> **No staging stack exists today**, so the pipeline deploys production only (gated by the unit tests and the required reviewer). Re-add a staging job in front of `deploy-production` when one is built.

- **Auth:** GitHub OIDC → `zt-<env>-github-deploy` / `-tf-plan` / `-tf-apply` roles. The trust is pinned to `repo:muhamedhalim/Ziyarati-back:environment:<name>`. **No AWS keys in GitHub secrets.** The only repo configuration is non-secret variables (`AWS_ACCOUNT_ID_PRODUCTION`, `AWS_REGION`, `API_URL_PRODUCTION`).
- **Build once, immutable SHA tags:** the image tested in the build job is the one pushed; the tag is the 40-character commit SHA and ECR tags are **immutable** (a re-run of the same commit reuses the existing image). `verify-deployed-image.sh` then proves both ECS services run exactly that tag and that its ECR digest equals the digest CI pushed.
- **Migrations before rollout:** a one-off `migrate` task (`node dist/src/migrate.js run`), waited on for exit code 0. The API's own boot-time migration under the advisory lock remains as a safety net and finds nothing pending.
  - **Rule:** every migration must be backward-compatible with the *previous* image (expand/contract), because old tasks serve traffic during the rolling deploy and rollback runs old code on the new schema.
- **Rollout:** ECS rolling update (min 100% / max 200%), deployment circuit breaker **with rollback**, health grace 120 s. `ecs-deploy.sh` then runs `infra/scripts/wait-ecs-rollout.sh`, a bounded poll (`ROLLOUT_TIMEOUT_SECONDS`, default 900, repo variable `ECS_ROLLOUT_TIMEOUT_SECONDS`) of the **task definitions this run registered** until each is the only deployment, `PRIMARY` + `COMPLETED`, all tasks running. It replaced `aws ecs wait services-stable`, which ignores `rolloutState` and the task definition. Exit codes: `10` failed / rolled back by the circuit breaker, `11` superseded by another deployment, `12` timeout while `IN_PROGRESS`, `13` AWS errors / incomplete answers. On `12` and `13` `ecs-deploy.sh` puts both services back on the revisions it captured before the roll (`rollback_services`; `ROLLBACK_ON_FAILURE=off` disables it), because a rollout nobody confirmed could otherwise finish after the job failed, without the verify and smoke checks (specs/024 F09). On `10` ECS has already rolled back, and on `11` another deployment owns the service, so it changes nothing. Failure output includes the deployment table and the last 20 ECS service events (health-check and placement failures show there). Migrations are **not** reverted on any of these; re-running the same SHA is safe (applied migrations are skipped). Offline test: `infra/scripts/tests/wait-ecs-rollout.test.sh`.
- **Smoke test:** `GET https://api.<domain>/api/v1/health` = 200, and `GET …/system/health/readiness` = 200 with `status` ∈ {ok, busy}.

### 2. Who owns the task definition (Terraform vs CI)

- **Terraform** owns every task-definition field **except the image tag in use**: CPU, memory, env, secrets, roles, logging, health check. The ECS services use `lifecycle.ignore_changes = [task_definition]`.
- **CI** deploys by:
  1. reading the **latest ACTIVE revision** of the family (whatever Terraform last registered)
  2. replacing only `image`
  3. registering the result
  4. updating the service.
- **Consequence:** after a Terraform change to env/secrets/size, run the deploy workflow (or `workflow_dispatch` with the current sha) to roll it out. Terraform never silently restarts production, and CI never drops a Terraform config change.
- **First bootstrap:** create ECS services with `api_desired_count = 0` until the first image is pushed, or set `bootstrap_image_tag` to an existing tag.

### 3. Rollback

| Situation | Action | Time |
|---|---|---|
| New tasks fail health checks | automatic: circuit breaker restores the previous task def | 5–10 min |
| Healthy but broken behaviour | `deploy-aws.yml` → `workflow_dispatch` with `image_tag=<previous sha>` (skips the build, migrations are a no-op) | ~10 min |
| Bad migration | forward fix (preferred), or `migrate.js revert` for the last one via a one-off task, then redeploy the previous sha | 15–30 min |
| Data damage | PITR (DISASTER-RECOVERY DR-6) | 1–3 h |

### 4. Environment configuration

| Where | What |
|---|---|
| `environments/<env>/terraform.tfvars` (git) | non-secret app config: `FRONTEND_ORIGIN`, `APP_URL`, `COOKIE_DOMAIN`, pool sizes, `EMAIL_FROM`, feature flags |
| Secrets Manager (not git) | everything in SECURITY §3 |
| Tap payments | non-secret (`TAP_ENV`, `TAP_WEBHOOK_URL`, the two `TAP_*_ENABLED` flags, later `TAP_MERCHANT_ID`) in tfvars; the secret key only in Secrets Manager. **Never list a key in `app_secret_keys` before it is stored** (a missing key fails every task start). The staged procedure, the preflight task and the rollback are in `infra/runbooks/tap-payments-rollout.md`. |
| Task definition (TF-generated, fixed) | `NODE_ENV=production`, `NO_COLOR=1`, `DB_SSL_CA=/app/certs/rds-global-bundle.pem`, `REDIS_MEMORY_CONFIG_VERIFIED_VIA_IAC=true`, `STORAGE_PROVIDER=s3`, `S3_BUCKET`, `SES_CONFIGURATION_SET`, `SES_FEEDBACK_QUEUE_URL` (worker), `WORKER_ROLE=all` (worker only), `AWS_REGION`, `DB_MAX_CONNECTIONS` |

### 5. Frontend (Vercel) changes at cutover

| Variable | Value |
|---|---|
| `BACKEND_ORIGIN` | `https://api.ziyaratech.com` |
| `NEXT_PUBLIC_WS_URL` | `https://api.ziyaratech.com` |

Redeploy the frontend: `NEXT_PUBLIC_*` values are inlined at build time and appear in the CSP `connect-src`. No code change is needed.

### 6. First deploy on an EMPTY database: run the seed (found 2026-10-08)

`migrate run` creates the schema and only *some* RBAC rows. On a fresh database the `owner` role has 3 permissions, there is no
`receptionist` / `super_admin` / `customer` role, and clinic owners get 403 on almost everything. **No pipeline step runs the seed**
(`SEED_ON_STARTUP=false` by design). After the first successful `migrate`, run the compiled seed once as a one-off task on the
migrate task definition:

```
sh -c 'DATABASE_URL="${DATABASE_URL}?sslmode=require" NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem node dist/src/seed/seed.js'
```

The seed DataSource has no TLS option of its own, hence the URL suffix and the RDS CA. It is idempotent. It creates the super-admin only
when `ADMIN_EMAIL` and `ADMIN_PASSWORD` are provided for that run. Clinics then need **verification documents + super-admin approval**
(`POST /tenants/:id/approve`) before any tenant API works (`ActiveTenantGuard`).

---

## Part C: CI/CD workflow audit (2026-10-15)

> **Former file:** `CI-CD-WORKFLOW-AUDIT.md`

Scope: `Ziyarati-back/.github/workflows/` (`deploy-aws.yml`, `terraform.yml`, `ai-audit.yml`).
The frontend repo has one workflow (`Ziyarati-font/.github/workflows/frontend-ci.yml`), a separate repository; not in scope.

### 1. Executive summary

- **The failing `static` job's log could not be retrieved.** The repository is private; this machine has no `gh`, no `GITHUB_TOKEN`, and the unauthenticated API returns 404. The exact failing step is therefore **not proven**. Nothing below claims it is.
- **Every step of `static` was reproduced locally at HEAD `f7c484d` and passes** (table in section 8). The commit that triggered the run only added one blank line to `modules/alb/main.tf`.
- **A real, proven defect was found and fixed in `ai-audit.yml`:** it used the `secrets` context in step `if:` conditions, which GitHub does not allow, so the workflow file is invalid on every trigger. This is a separate failure from the Terraform one.
- `deploy-aws.yml` would redeploy production for a change to the sibling workflow files; fixed with two `paths-ignore` entries.
- No production deploy, `terraform apply`, state operation or secret change was performed.

### 2. Current architecture and triggers (before this change)

| Workflow | Triggers | What it does |
|---|---|---|
| `deploy-aws.yml` | PR→master and push→master (`paths-ignore` infra/compliance/docs/*.md); manual `workflow_dispatch` (`image_tag` = rollback) | `preflight` (vars check, master/manual only) → `build` (npm ci, typecheck, migrations on pgvector, jest, docker image) → `deploy-production` (`environment: production` reviewer gate, OIDC role, ECR push, `ecs-deploy.sh`: scan gate, migrate, roll, rollback check, image check, smoke; `concurrency: production-change`, shared with the Terraform apply). PRs only run `build`. |
| `terraform.yml` | PR (infra/terraform, infra/scripts, compliance, itself); push→master (`infra/terraform/**`); manual dispatch | `static` (fmt, region gate, validate 4 roots, Trivy IaC, module `terraform test` ×16, SCP semantics, deploy-image/ECR-gate/production-gate tests) → push/PR: `plan` (read-only role, `-lock=false`) ; dispatch only: `preview` → `apply` (`environment: infra-production`, re-plans and refuses on diff, `concurrency: production-change`, shared with the backend deploy). **Never applies on push/PR.** |
| `ai-audit.yml` | PR→master (src, test/ai-audit, package files, itself); nightly 02:00 UTC; manual dispatch | `ai-audit-deterministic` (PR only; scripted model, no key, no cost). `ai-audit-live` (schedule/dispatch only; real `gpt-5.6-luna` model, capped calls, needs `OPENAI_API_KEY`). It does **not** run on push. |

### 3. Terraform `static` failure — root cause status

**Not proven (log inaccessible).** Evidence gathered instead:

- Local reproduction of all ten `static` steps at HEAD passes with Terraform 1.16.5 (CI pins 1.16.4) and Trivy 0.57.1 in Docker, including `terraform fmt -check` on a `git archive` of HEAD (so CRLF/working-tree drift is excluded).
- `preview`/`apply` are `if: workflow_dispatch`, and `plan` is `needs: static`. On a push, `static` failing therefore skips `plan`; `preview`/`apply` were skipped simply because the run was a push, independent of the failure.

Candidates that would fail on a runner but not locally (unverified, check in this order when the log is available):

1. **Unpinned provider in modules.** The 16 modules under `infra/terraform/modules/*` have no committed `.terraform.lock.hcl`; `terraform init` on the runner takes the newest `aws` (`>= 6.0`). A new provider release can break `terraform test`.
2. **Trivy check bundle.** Trivy 0.57.1 downloads the latest checks at run time (this run logged rego parse errors for `specify_ami_owners.rego`, non-fatal here); a newly published check could produce a HIGH finding.
3. Runner-side network/registry failure (Docker pull, `ghcr`, registry.terraform.io).

**Action required:** run `gh run view <id> --log-failed` (or paste the `static` log) and the failing step can be named exactly.

### 4. Why deployment succeeded while Terraform failed

They are independent workflows with no `workflow_run`/`needs` link and no shared steps. `deploy-aws.yml` builds and tests the application and rolls an ECS image; it never invokes Terraform and `paths-ignore` excludes `infra/**`. `terraform.yml` validates infrastructure code only. A green deploy says nothing about the Terraform tree. A green deploy also means only that `ecs-deploy.sh` completed, which includes the image-digest verification and smoke test against `API_URL_PRODUCTION`; I did not observe that run.

Note: HEAD `f7c484d` touches only `infra/terraform/**`, so it triggers `terraform.yml` and, by `paths-ignore`, not `deploy-aws.yml`. The deploy run reported by the user therefore came from a different commit/event than the failing Terraform run; I could not confirm which.

### 5. Purpose of `ai-audit.yml`

Regression gate for the AI chatbot (spec `specs/ai-chatbot-audit-2026-09`, Phase 6): deterministic scripted-model suite on PRs touching AI code; a capped real-model suite nightly/manually. Its triggers were already restricted (no push trigger). **It was broken instead:** `if: ${{ secrets.OPENAI_API_KEY ... }}` appears in 8 step conditions; actionlint reports `context "secrets" is not allowed here`, and GitHub rejects such files at parse time, so neither job could run. Security/regression coverage was therefore silently absent.

### 6. Files changed

| File | Change | Reason |
|---|---|---|
| `.github/workflows/ai-audit.yml` | Job-level `OPENAI_KEY_PRESENT: ${{ secrets.OPENAI_API_KEY != '' }}`; step conditions use `env.OPENAI_KEY_PRESENT`. | `secrets` is invalid in step `if:`. The key is still only passed to the one step that needs it. |
| `.github/workflows/deploy-aws.yml` | `paths-ignore` adds `terraform.yml`, `ai-audit.yml` (push and PR). | Editing a sibling workflow should not build and deploy production. Edits to `deploy-aws.yml` itself still trigger. |
| `Ziyarati-back/infra/docs/DEPLOYMENT.md (Part C)` | This report. | Requested. |

`terraform.yml` was **not** changed: no defect was demonstrated, its triggers already separate validation (PR/push) from apply (manual, reviewed, environment-gated), and the Terraform state/OIDC/apply safeguards are untouched.

### 7. Final trigger policy

- `deploy-aws.yml`: PR and push to `master` unless only `infra/**`, `compliance/**`, `docs/**`, `**/*.md`, `terraform.yml` or `ai-audit.yml` changed; manual dispatch for rollback. Deploy job only on master push/dispatch, behind the `production` environment.
- `terraform.yml`: unchanged — PR on infra/scripts/compliance/itself; push to master on `infra/terraform/**` (plan only); manual dispatch for apply.
- `ai-audit.yml`: unchanged triggers — PR (relevant paths), nightly, manual.

### 8. Verification (local; GitHub runtime NOT exercised)

| Check | Result |
|---|---|
| `terraform fmt -check -recursive` (working tree and `git archive HEAD`) | pass |
| `region-gate.sh static` | pass |
| `terraform init -backend=false` + `validate`: bootstrap, staging, production, org-guardrails | pass (4/4) |
| Trivy 0.57.1 IaC scan, HIGH/CRITICAL, `.trivyignore.yaml` | pass (exit 0) |
| `terraform test`, 16 modules | pass (network 12, rds 3, elasticache 3, s3-uploads 2, ecs 6, waf 3, kms 1, backup 1, secrets 1, ecr 1, alb 2, account-baseline 3, platform 19, github-deploy 2, org-guardrails/policies 18, org-guardrails 7, log-protection 3) |
| SCP semantics test | pass (12/12) |
| verify-deployed-image test / ecr-scan-gate test | pass (11/11, 28/28) |
| production-gate `validate` + node test | pass (21/21) |
| actionlint 1.7.7 on all workflows, **before** | **fail** — `ai-audit.yml`, 8 × `secrets` context errors |
| actionlint 1.7.7 on all workflows, **after** | pass (exit 0; also covers YAML syntax) |
| Retrieve failing run logs | **not possible** (no gh/token, private repo) |
| GitHub Actions run of the fixed workflows | **not performed** |

Local side effects reverted: `terraform init` rewrote three tracked `.terraform.lock.hcl` files and created untracked ones; all were restored/removed. Docker Desktop was started to run Trivy/actionlint.

### 9. Remaining risks

- Terraform `static` failure cause unproven (section 3). Local pass at HEAD means a fresh CI run may now pass, or may fail on a runner-only cause.
- Module lock files are not committed (unpinned `aws` provider in module tests); not changed here, as committing hashes is a separate decision.
- `terraform.yml` `preview`/`apply` have no `github.ref == master` guard; protection rests on the `infra-production` environment and OIDC trust. Not changed.
- The `ai-audit` live job is skipped when `OPENAI_API_KEY` is unset; confirm the secret exists if nightly coverage is expected.
- `paths-ignore` is subject to GitHub's diff-size limits; with very large diffs GitHub may evaluate differently (errs toward running).

### 10. Runs used for verification

None. GitHub Actions could not be queried or dispatched from this environment. No changes are committed or pushed.

### 11. Execution statement

No production deployment and no `terraform apply` was executed. No Terraform state, secrets, IAM or environment protection was touched.
