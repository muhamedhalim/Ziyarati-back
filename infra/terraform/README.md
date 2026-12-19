# ZiyaraTech AWS Infrastructure (Terraform)

This directory defines the AWS infrastructure that runs the ZiyaraTech backend: the API and worker on ECS Fargate, RDS PostgreSQL, ElastiCache Valkey, S3, SES, WAF, monitoring, backup and account security controls. The frontend is **not** here; it is hosted on Vercel.

> **Read this first.** `terraform apply` and `terraform destroy` change real infrastructure that holds patient health data. In normal operation, production is applied **only** through the reviewed GitHub Actions workflow (`.github/workflows/terraform.yml`, manual dispatch, `infra-production` environment). Never run `apply` or `destroy` from a laptop unless an approved runbook tells you to.

Related documents (all in this repository):

- [`../../docs/README.md`](../../docs/README.md): map of all documentation; [`../README.md`](../README.md): infrastructure folders and open decisions
- [`../docs/TERRAFORM.md`](../docs/TERRAFORM.md): layout rationale, state, conventions, test catalogue
- [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md), [`../docs/SECURITY.md`](../docs/SECURITY.md) (§8 maps each boundary control to its module)
- [`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md), [`../docs/DISASTER-RECOVERY.md`](../docs/DISASTER-RECOVERY.md), [`../docs/STAGING-ON-DEMAND.md`](../docs/STAGING-ON-DEMAND.md)
- [`../runbooks/`](../runbooks/): operator runbooks (state bootstrap, DB access, MFA, org guardrails, on-call, …)

---

## Table of contents

1. [Infrastructure overview](#1-infrastructure-overview)
2. [Directory layout](#2-directory-layout)
3. [Versions](#3-versions)
4. [Prerequisites and authentication](#4-prerequisites-and-authentication)
5. [Input variables](#5-input-variables)
6. [tfvars configuration](#6-tfvars-configuration)
7. [Remote state and locking](#7-remote-state-and-locking)
8. [Outputs](#8-outputs)
9. [Commands](#9-commands)
10. [Tests and CI](#10-tests-and-ci)
11. [Security controls](#11-security-controls)
12. [Troubleshooting](#12-troubleshooting)
13. [On-Demand Staging Environment - Complete Deployment Guide](#on-demand-staging-environment---complete-deployment-guide)

---

## 1. Infrastructure overview

| Item | Value |
|---|---|
| Cloud provider | AWS |
| Primary region | `eu-central-1` (production and staging `terraform.tfvars`; data-residency decision D-1, see [`../docs/DATA-RESIDENCY.md`](../docs/DATA-RESIDENCY.md)) |
| Availability zones | 3 (by AZ ID, set in tfvars) |
| DR region | None. `dr_backup_region = ""` until the DR scenario is approved |
| Environments | `production` (live); `staging` (on demand: applied 2026-11-10, designed to be **stopped when idle**; whether it is running right now is known only from `staging-power.sh status`, see [the staging guide](#on-demand-staging-environment---complete-deployment-guide)) |
| Organisation guardrails | Separate root (`environments/org-guardrails`), applied from the AWS Organizations management account |

```mermaid
flowchart TB
  Internet((Internet)) --> WAF[AWS WAF v2<br/>managed rules + rate limits]
  WAF --> ALB[Application Load Balancer<br/>ACM TLS, access logs to S3]
  Vercel[Vercel frontend] -- "HTTPS /api rewrite" --> WAF

  subgraph VPC["VPC: 3 tiers × 3 AZ"]
    subgraph Public[Public subnets]
      ALB
      NAT[NAT gateway]
    end
    subgraph App[Private app subnets]
      API[ECS Fargate: API service<br/>autoscaling]
      WRK[ECS Fargate: worker service<br/>autoscaling]
      MIG[ECS one-off tasks<br/>migrate / psql]
      BAS[Optional SSM-only DB access host]
    end
    subgraph Data[Private data subnets]
      RDS[(RDS PostgreSQL 17<br/>KMS-encrypted, force_ssl, PITR)]
      VK[(ElastiCache Valkey 8<br/>TLS + AUTH, noeviction)]
    end
  end

  ALB --> API
  API --> RDS & VK
  WRK --> RDS & VK
  MIG --> RDS
  API & WRK --> NAT --> Ext[OpenAI, Tap, Meta, ZATCA, NPHIES]

  ECR[ECR: immutable tags, scan on push] -.image.-> API & WRK
  SM[Secrets Manager<br/>app, database-url, redis-url] -.valueFrom.-> API & WRK
  KMS[KMS environment key] -.encrypts.-> RDS & VK & S3 & SM
  S3[(S3 uploads<br/>private, SSE-KMS, versioned)]
  API & WRK --> S3
  WRK --> SES[SES identity + DKIM<br/>events: SNS → SQS + DLQ]

  subgraph Account[Account and operations]
    MON[CloudWatch alarms, dashboard,<br/>Route 53 health check, Synthetics canary, paging SNS]
    BASE[CloudTrail, GuardDuty, Access Analyzer,<br/>AWS Config, Budgets, Cost Anomaly]
    BAK[AWS Backup<br/>vault lock, air-gapped vault, restore testing]
  end

  GH[GitHub Actions] -- OIDC --> DEPLOY[github-deploy role]
  DEPLOY --> ECR & API & WRK & MIG
```

---

## 2. Directory layout

```
infra/terraform/
├── bootstrap/                  # once per account, LOCAL state: state bucket + KMS key, GitHub OIDC,
│                               # tf-plan (read-only) / tf-apply roles, MFA operator role, IAM hardening
├── environments/
│   ├── production/             # thin root: providers, S3 backend, terraform.tfvars → modules/platform
│   ├── staging/                # same architecture, smaller sizes (shares the production account)
│   ├── staging-state/          # one-off root: staging's state bucket + KMS key (LOCAL state)
│   └── org-guardrails/         # SCPs, applied from the Organizations management account
├── modules/
│   ├── platform/               # composition: one call = one whole environment
│   ├── network/                # VPC, subnets, NAT, endpoints, security groups, flow logs, NACLs, DNS firewall
│   ├── kms/                    # environment CMK
│   ├── ecr/                    # image repository (immutable tags, scan on push, lifecycle)
│   ├── alb/                    # ACM certificate, ALB, listeners, target group, access-log bucket
│   ├── waf/                    # WAFv2 web ACL, IP set, logging, alarms
│   ├── rds/                    # PostgreSQL instance, parameter group, logs
│   ├── elasticache/            # Valkey replication group (TLS, AUTH, noeviction)
│   ├── s3-uploads/             # private uploads bucket, optional GuardDuty malware scan
│   ├── ses/                    # SESv2 identity, MAIL FROM, config set, SNS → SQS (+DLQ)
│   ├── secrets/                # Secrets Manager containers (values written out-of-band)
│   ├── ecs/                    # cluster, IAM roles, task defs (api/worker/migrate/psql), services, autoscaling
│   ├── monitoring/             # alarms, metric filters, dashboard, health check, canary, paging
│   ├── account-baseline/       # CloudTrail, GuardDuty, Access Analyzer, Config, Budgets, anomaly detection
│   ├── backup/                 # AWS Backup plans, vault lock, air-gapped vault, restore testing, DR copy
│   ├── log-protection/         # CloudWatch Logs data-protection policy
│   ├── db-access/              # optional SSM-only bastion + read-only credential for human DB access
│   ├── github-deploy/          # keyless CI deploy role (OIDC)
│   └── org-guardrails/         # SCP attachments; policies/ renders the SCP documents (provider-free)
└── testing/aws/                # shared mock data for `terraform test`
```

Every environment is the same architecture at a different size. The architecture lives in `modules/platform`, and each environment root only chooses sizes, names and accounts. There is no `dev` root, because development runs locally with `docker-compose.yml`.

---

## 3. Versions

| Component | Constraint | Pinned / tested |
|---|---|---|
| Terraform | `required_version = "~> 1.16.4"` in every root (1.16.x only, so a newer local binary cannot upgrade the state format; >= 1.10 is needed for the native S3 lockfile) | CI: **1.16.5** (`TF_VERSION` in `terraform.yml`), same as the operator laptop |
| `hashicorp/aws` | `~> 6.0` | Exact version recorded in each root's committed `.terraform.lock.hcl` |
| `hashicorp/random` | `~> 3.6` | Lock file |
| Trivy (IaC scan in CI) | n/a | `aquasec/trivy:0.57.1` |

Commit each root's `.terraform.lock.hcl` after any provider upgrade.

---

## 4. Prerequisites and authentication

**Tools:** Terraform 1.16.x, the AWS CLI v2, bash (the `infra/scripts/*.sh` helpers), Node.js (`production-gate.cjs`, SCP tests), `jq`, and Docker (local Trivy scan only).

**Authentication**

| Context | How |
|---|---|
| CI plan (PRs, push, nightly drift) | GitHub OIDC → `zt-<env>-tf-plan` role (read-only) |
| CI apply | GitHub OIDC → apply role, only from the `infra-<env>` GitHub Environment (reviewer gate) |
| CI deploy (application) | GitHub OIDC → `zt-<env>-github-deploy` role |
| Human operators | MFA-required operator role created by `bootstrap` (see [`../runbooks/mfa-rollout.md`](../runbooks/mfa-rollout.md) and `../scripts/operator-session.sh`) |

Every AWS provider sets `allowed_account_ids = [var.account_id]`, so a plan run with credentials for the wrong account fails immediately. Supply the account ID through the environment, never in a committed file:

```bash
export TF_VAR_account_id=<12-digit-account-id>
```

`org-guardrails` uses `TF_VAR_management_account_id` instead.

---

## 5. Input variables

The authoritative definitions are each root's `variables.tf`. Required means the variable has no default.

### 5.1 `environments/production` (and `staging`)

**Required, no default**

| Variable | Type | Description |
|---|---|---|
| `account_id` | string | Target AWS account; pass as `TF_VAR_account_id` |
| `approved_regions` | list(string) | Regions the environment may deploy to; empty until approved in writing |
| `aws_region` | string | Deployment region; must be in `approved_regions` |
| `availability_zone_ids` | list(string) | AZ IDs (for example `euc1-az1`) |
| `vpc_cidr` | string | VPC CIDR (a /16 is validated) |
| `nat_gateway_count` | number | NAT gateways |
| `domain` | string | Base domain (API host, cookie scope, SES identity) |
| `frontend_origins` | list(string) | Browser origins → API `FRONTEND_ORIGIN` |
| `app_url` | string | Public app URL → API `APP_URL` |
| `image_tag` | string | Image tag in ECR; must exist before the first apply (or set desired counts to 0) |
| `api`, `worker` | object | `cpu`, `memory`, `desired_count`, `min_count`, `max_count`, `cpu_target` |
| `api_db_pool_max`, `worker_db_pool_max` | number | Per-task DB pool sizes; checked against the Postgres connection budget |
| `app_environment` | map(string) | Non-secret environment variables for the containers |
| `app_secret_keys` | list(string) | Keys that must exist in the `zt/<env>/app` secret JSON |
| `db` | object | RDS engine version, instance class, Multi-AZ, `max_connections`, storage |
| `redis` | object | Node type, node count, snapshot retention |
| `waf_mode` | string | `count` or `block` |
| `dmarc_rua` | string | DMARC aggregate-report address |
| `alert_emails` | list(string) | Alarm notification recipients |
| `monthly_budget_usd` | number | AWS Budget threshold |

**Sensitive inputs** (`sensitive = true`; never put them in tfvars)

| Variable | Source |
|---|---|
| `edge_proxy_token` | `TF_VAR_edge_proxy_token`, exported in CI by `../scripts/edge-token-tfvar.sh <env>` from Secrets Manager. When it is absent, the WAF stays header-blind. |
| `paging_endpoints` (production) | `TF_VAR_paging_endpoints` (personal data) |

**Optional, with defaults** (selected; see `variables.tf` for all)

| Variable | Default | Purpose |
|---|---|---|
| `environment` | `"production"` / `"staging"` | Name prefix (`zt-<env>-…`) |
| `approved_dr_destinations` | `[]` | Allowed backup-copy regions |
| `dr_backup_region` | `""` | Cross-region RDS copy; off until D-1 |
| `direct_api_routing` | `false` | Browser calls `api.<domain>` directly instead of through the Next.js rewrite |
| `enable_interface_endpoints` | `false` | PrivateLink endpoints (billed per AZ-hour) |
| `enable_log_data_protection` | `true` | CloudWatch Logs data-protection policy |
| `github_repository` | `"muhamedhalim/Ziyarati-back"` | OIDC trust subject |
| `waf_rate_rules_block` | `true` | Enforce rate rules in `block` mode |
| `dmarc_policy` / `dmarc_pct` | `"none"` / `100` | DMARC staging |
| `dns_firewall_action` | `"ALERT"` | Route 53 Resolver DNS Firewall action |
| `db_access_operator_user_names` | `[]` | IAM user **names** allowed to read the DB-access credential; ARNs are built from `account_id` (combined with `db_access_operator_arns`) |
| `protect_state_bucket` (production) | `false` | Adds `zt-<env>-tfstate-<account_id>` to `protected_bucket_names` without committing the account ID |
| `enable_*` feature switches | `false` | Production-only staged controls: `enable_air_gapped_backup`, `enable_malware_scan`, `enable_field_encryption_key`, `enable_db_access`, `enable_security_log_alarms`, `enable_queue_emf_alarms`, `enable_synthetics_canary`, `enable_uploads_backup`, `enable_backup_restore_testing`, `enable_detection_services`, `enable_cost_allocation_tags`, `enable_paging`, `enable_runtime_monitoring`, `enable_data_subnet_nacl`, `enable_dns_firewall`, `waf_extended_rule_groups`, `waf_bot_control`, … |

Staging has a subset of these switches, plus `enable_aws_backup_plan`.

### 5.2 `bootstrap`

| Variable | Default | Description |
|---|---|---|
| `environment` | required | `staging` \| `production` |
| `account_id` | required | Target account |
| `approved_regions`, `aws_region` | required | Region of the state bucket, KMS key and roles |
| `global_services_region` | required | Region where global services (IAM, Budgets, …) are called |
| `github_repository` | `"muhamedhalim/Ziyarati-back"` | OIDC trust |
| `operator_principal_user_names` | `[]` | IAM user **names** allowed to assume the MFA operator role; ARNs built from `account_id` |
| `operator_principal_arns`, `mfa_enforced_group_names`, `operator_source_ips`, `operator_extra_regions` | `[]` | MFA operator role configuration (explicit ARNs are still accepted) |
| `deployer_group_name` | `""` | Existing deployer IAM group managed in phases |
| `deployer_group_keeps_admin` | `true` | Phase switch for removing standing admin |
| `operator_role_proven` | `false` | Owner attestation after the MFA role was proven |
| `operator_guardrails` | `true` | Deny audit-disable actions and unapproved regions on the operator role |

### 5.3 `environments/org-guardrails`

| Variable | Default | Description |
|---|---|---|
| `management_account_id` | required | Organizations management account |
| `organizations_api_region` | required | Region used to reach the Organizations API |
| `target_ids` | required | OUs/accounts to attach SCPs to (test OU first, root last) |
| `approved_regions` | required | Superset of every environment's regions (currently `[]` in tfvars) |
| `audit_exempt_principal_arns` | required | Roles allowed to change CloudTrail, GuardDuty and Access Analyzer |
| `approved_backup_vault_arns`, `lifted_data_copy_actions` | `[]` | Reviewed exceptions |

---

## 6. tfvars configuration

Each root has a committed `terraform.tfvars`, which Terraform loads automatically. It holds **non-secret** sizing and settings only.

| File | Notes |
|---|---|
| `environments/production/terraform.tfvars` | Live production settings (region, sizes, WAF `block`, staged `enable_*` switches) |
| `environments/staging/terraform.tfvars` | Staging (WAF `count`, smaller sizes) |
| `environments/org-guardrails/terraform.tfvars` | All-empty until the SCP rollout runbook starts |
| `bootstrap/production.tfvars` | Passed explicitly with `-var-file`; IAM phase switches and operator user names (the account ID comes from `TF_VAR_account_id`) |

Rules:

- **No secrets and no account IDs in tfvars.** Every root takes the account ID as `TF_VAR_account_id` (CI derives it from the assumed role). Account-specific ARNs and bucket names are built from it (`*_user_names`, `protect_state_bucket`). Sensitive inputs always come from `TF_VAR_*`. Secret values (`database-url`, `app`) are written to Secrets Manager out-of-band with `aws secretsmanager put-secret-value`. Terraform only creates the containers.
- **No region literals in Terraform code.** `../scripts/region-gate.sh static` checks this on every PR, and `region-gate.sh deploy <env>` refuses to plan or apply until the region is in `approved_regions`.
- `app_environment` must keep `ENABLE_API_DOCS = "false"` (the backend's Swagger is off in AWS).
- Change one concern per reviewed PR, and record why in a comment on the line (the existing tfvars follow this convention).

---

## 7. Remote state and locking

| Property | Implementation |
|---|---|
| Backend | S3. **One bucket per account and environment** (`zt-<env>-tfstate-<account>`), created by `bootstrap` (production) or `environments/staging-state` (staging) |
| Key | Per region: `platform/<region>/terraform.tfstate` (moving region means a new state, never an in-place edit) |
| Locking | Terraform's native S3 lockfile (`use_lockfile = true`). **No DynamoDB table.** |
| Encryption | SSE-KMS with a dedicated state key (`encrypt = true`) |
| Versioning | On; noncurrent versions kept for rollback |
| Access | Block Public Access, BucketOwnerEnforced, TLS-only; only the tf-plan/tf-apply roles and account admins |
| Backend config | Partial: `backend.hcl` (git-ignored) is created from `backend.hcl.example` using the values from `terraform -chdir=infra/terraform/bootstrap output` |
| Bootstrap and staging-state roots | **Local state** (applied once; the files are git-ignored). Migrating bootstrap state to S3: [`../runbooks/bootstrap-state-to-s3.md`](../runbooks/bootstrap-state-to-s3.md) |

**Secrets in state.** The ElastiCache AUTH token and the generated `redis-url` secret value are unavoidably stored in state; the state bucket's controls are the mitigation. The RDS master password is RDS-managed and is not stored in state.

---

## 8. Outputs

`environments/production` and `environments/staging` (no output is marked sensitive):

| Output | Use |
|---|---|
| `api_url` | Public API URL |
| `dns_records_to_create` | ACM validation and other DNS records to add at the DNS provider (Vercel DNS) |
| `ecr_repository_url` | Where CI pushes images |
| `cluster_name`, `services`, `task_families`, `run_task_network` | Inputs for `ecs-deploy.sh` and one-off tasks (migrate, psql) |
| `github_deploy_role_arn` | Role for the deploy workflow |
| `secret_arns` | Secret containers to fill with `put-secret-value` |
| `rds_endpoint` | Database endpoint |
| `uploads_bucket` | S3 uploads bucket name |
| `nat_egress_ips` | Static egress IPs (for provider allow-lists) |
| `db_connection_budget` | Computed Postgres connection budget |
| `db_access` (production) | Bastion and read-only credential details when `enable_db_access = true` |

`bootstrap`: `state_bucket`, `state_kms_key_arn`, `github_oidc_provider_arn`, `tf_plan_role_arn`, `tf_apply_role_arn`, `operator_role_arn`, `assume_operator_policy_arn`, `mfa_self_service_policy_arn`, `require_mfa_policy_arn`.

`org-guardrails`: `policy_ids`, `document_sizes`, `allowed_regions`, `attachments`.

Read outputs with `terraform output` (read-only). They contain account-specific identifiers, so don't paste them into public channels.

---

## 9. Commands

Run these from the **repository root** using `-chdir`, or `cd` into the root directory.

Legend: 🟢 read-only/local · 🟡 reads AWS (no changes) · 🔴 **changes infrastructure or state**

### 9.1 Format and validate 🟢

No AWS credentials are needed, and nothing touches state:

```bash
# Formatting check (exit code 3 = files need formatting; fix with `terraform fmt -recursive`)
terraform -chdir=infra/terraform fmt -check -recursive

# Validate every root without configuring the backend
for d in bootstrap environments/staging environments/production environments/org-guardrails; do
  terraform -chdir="infra/terraform/$d" init -backend=false -input=false
  terraform -chdir="infra/terraform/$d" validate
done
```

### 9.2 Init with the remote backend 🟡

```bash
cd infra/terraform/environments/production
cp backend.hcl.example backend.hcl      # fill in from bootstrap outputs; backend.hcl is git-ignored
terraform init -backend-config=backend.hcl
```

### 9.3 Plan 🟡

```bash
bash infra/scripts/region-gate.sh deploy production     # from the repo root; fails unless the region is approved

cd infra/terraform/environments/production
export TF_VAR_account_id=<account-id>
terraform plan -out tfplan
```

- With a **read-only** role (like CI), add `-lock=false`, because taking the lock writes a lock object to the state bucket.
- `terraform plan -detailed-exitcode` returns `2` when there are changes. The nightly drift check uses this.
- Review every `destroy` or `replace` action in the plan. RDS, Valkey, KMS and S3 replacements mean data loss or downtime.
- Run the destructive-change guard on the saved plan (specs/023 P0-2). It exits 1 on any delete/replace of a protected resource type, or on an update that weakens a safeguard (deletion protection off, backup retention 0, `force_destroy` on), and lists high-impact in-place changes (`multi_az`, instance class, NAT routes) for review. It never prints sensitive values:
  ```bash
  terraform show -json tfplan | node ../../../scripts/tf-plan-guard.cjs -               # from environments/<env>
  terraform show -json tfplan | node ../../../scripts/tf-plan-guard.cjs - --allow "<exact address>"   # reviewed exception only
  ```
  Offline test: `node --test infra/scripts/tests/tf-plan-guard.test.cjs`.
- **Resilience switches built off (specs/023 P1, each needs the owner's go before `true`):** `nat_route_mode` (`spread` | `first`, with `nat_gateway_count`: add NATs with `first`, update partner allow-lists, then `spread`); `enable_ecs_deployment_alarms` (API deployment rolls back on the 5xx-rate or unhealthy-target alarm; rehearse on staging first); `enable_restore_validation` (data checks on the monthly restore test; needs `enable_backup_restore_testing`; Lambda test: `node --test infra/terraform/modules/backup/restore-validator/index.test.mjs`). Terraform `prevent_destroy` cannot do this job: `lifecycle` accepts literals only, and the modules are shared with staging, whose power script destroys resources on purpose.

### 9.4 Apply 🔴 (changes infrastructure)

> **Production is applied through CI only:** Actions → *Terraform* → *Run workflow* → `production`. The `apply` job runs in the `infra-production` environment (reviewer approval). It runs `region-gate.sh deploy` and `production-gate.cjs enforce`, re-plans, checks that the plan matches the reviewed preview, and then applies the saved plan.

The manual equivalent is for approved runbooks only:

```bash
terraform apply tfplan          # applies exactly the reviewed saved plan
```

**First apply of an environment** (see `../docs/TERRAFORM.md` §4):

1. The apply creates the ACM certificate and waits (up to 2 hours) for validation. Add the records from `terraform output dns_records_to_create` in Vercel DNS.
2. The ECS services need an image: push one and set `image_tag`, or set `api.desired_count` and `worker.desired_count` to `0` until the first deploy.
3. Fill the `app` and `database-url` secrets with `aws secretsmanager put-secret-value`, create the application DB role ([`../runbooks/db-runtime-role.md`](../runbooks/db-runtime-role.md)), and then deploy through `deploy-aws.yml`.

**Bootstrap (once per account, admin, local state) 🔴:**

```bash
export TF_VAR_account_id=<production-account-id>       # never committed
terraform -chdir=infra/terraform/bootstrap init
terraform -chdir=infra/terraform/bootstrap plan  -var-file=production.tfvars -out tfplan
terraform -chdir=infra/terraform/bootstrap apply tfplan
```

`production.tfvars` holds `environment`, regions, `operator_principal_user_names` and the IAM phase switches. ARNs are built from `TF_VAR_account_id`.

Do **not** run `bootstrap` for staging: staging shares the production account and uses `environments/staging-state` instead.

### 9.5 Destroy 🔴 (destructive; do not use on production)

```bash
terraform destroy               # DO NOT run against production
```

- Production RDS and the ALB have **deletion protection**, the state bucket has `prevent_destroy`, and RDS takes a final snapshot. A destroy will fail partway, or lose data, or both.
- **Staging** is stopped and started with `../scripts/staging-power.sh` (or the *Staging power* workflow, which is a dry run by default). It performs a targeted destroy of an allow-listed set of ephemeral resources and refuses any plan that would delete RDS, S3 or KMS. See [`../docs/STAGING-ON-DEMAND.md`](../docs/STAGING-ON-DEMAND.md).

### 9.6 Other state-modifying commands 🔴

`terraform import`, `state mv`, `state rm`, `taint`, `untaint`, `force-unlock` and `apply -refresh-only` all change state. Use them only under a runbook with a state backup. S3 versioning keeps prior state versions.

---

## 10. Tests and CI

### 10.1 Local tests 🟢 (mocked AWS, no account needed)

```bash
# Module test suites (terraform test with mock providers; shared mocks in testing/aws/)
for m in network rds elasticache s3-uploads ecs waf kms backup secrets ecr alb account-baseline \
         platform github-deploy org-guardrails/policies org-guardrails log-protection monitoring db-access; do
  terraform -chdir="infra/terraform/modules/$m" init -backend=false -input=false
  terraform -chdir="infra/terraform/modules/$m" test
done

# Bootstrap IAM hardening
terraform -chdir=infra/terraform/bootstrap init -backend=false -input=false
terraform -chdir=infra/terraform/bootstrap test

# staging-state account pin (pinned account_id + STS caller identity)
terraform -chdir=infra/terraform/environments/staging-state init -backend=false -input=false
terraform -chdir=infra/terraform/environments/staging-state test

# SCP semantics, region gate, production gate
node --test infra/scripts/tests/scp-semantics.test.cjs
bash infra/scripts/region-gate.sh static
node infra/scripts/production-gate.cjs validate

# IaC security scan (HIGH/CRITICAL fail)
docker run --rm -v "$PWD/infra/terraform:/src:ro" aquasec/trivy:0.57.1 config /src \
  --ignorefile /src/.trivyignore.yaml --severity HIGH,CRITICAL --exit-code 1 \
  --skip-dirs "**/.terraform" --skip-files "**/*.tftest.hcl"
```

What the suites assert is catalogued in [`../docs/TERRAFORM.md`](../docs/TERRAFORM.md) §6. Mocked tests cannot prove IAM semantics, service quotas, certificate and email verification, or real connectivity; those are checked at runtime.

### 10.2 CI (`.github/workflows/terraform.yml`)

| Trigger | Jobs |
|---|---|
| Pull request or push touching `infra/terraform/**`, `infra/scripts/**`, `compliance/**` | `static` (fmt, region gate, validate 4 roots, Trivy, `terraform test`, script tests) → `plan` (read-only role, `-lock=false`) → `preview` |
| Nightly 03:17 UTC | Read-only drift `plan -detailed-exitcode`; drift opens an issue |
| Manual dispatch (`production`) | `apply` in the `infra-production` environment after the region and production gates |

---

## 11. Security controls

| Area | Control |
|---|---|
| Account safety | `allowed_account_ids` on every provider; region gate; SCPs (`org-guardrails`) for the data boundary |
| Identity | GitHub OIDC only (no CI access keys); separate plan, apply and deploy roles; MFA-required operator role; no wildcard IAM actions in ECS roles (tested) |
| Network | Only the ALB accepts `0.0.0.0/0`; RDS and Valkey are reachable by security-group reference only; no public IPs on tasks; VPC flow logs; optional data-subnet NACL, DNS firewall and PrivateLink endpoints |
| Edge | WAF v2 (managed rules, rate limits, optional extended groups and Bot Control); ALB access logs; TLS via ACM |
| Data at rest | Environment KMS key for RDS, Valkey, S3, Secrets Manager and logs; dedicated state key |
| Data in transit | `rds.force_ssl=1`; Valkey TLS + AUTH; S3 TLS-only bucket policies |
| Secrets | Secrets Manager containers injected via ECS `valueFrom` (never plain env); values written out-of-band |
| Containers | Read-only root filesystem; ECR immutable tags and scan on push; deploy-time image scan gate |
| Detection | CloudTrail, GuardDuty (optional S3 malware and ECS runtime monitoring), Access Analyzer, AWS Config, security-log alarms, paging |
| Logging | PHI-safe RDS logging (`log_parameter_max_length=0`); CloudWatch Logs data-protection policy |
| Resilience | RDS PITR and final snapshot, deletion protection; AWS Backup with vault lock and an air-gapped vault; restore testing; ECS circuit breaker with rollback |
| Cost | AWS Budgets and Cost Anomaly Detection; Postgres connection-budget precondition fails a plan that could exhaust connections |
| Release gate | `compliance/production-gate.yaml` technical items block a production apply and deploy; the seven legal/document items are reported, not blocking |

---

## 12. Troubleshooting

| Problem | Cause and fix |
|---|---|
| `Error: AWS account ID not allowed` | Credentials are for the wrong account, or `TF_VAR_account_id` is wrong. Check with `aws sts get-caller-identity`. |
| `region-gate.sh deploy` fails | `approved_regions` is empty or doesn't include `aws_region`. A written approval is needed first. |
| `Backend initialization required` / missing bucket | Run `init -backend-config=backend.hcl`; create `backend.hcl` from the example and the bootstrap outputs |
| State lock error | Another run holds the S3 lockfile. Wait for it. Use `terraform force-unlock <ID>` 🔴 only when you are sure no run is active. |
| Plan fails on the connection-budget precondition | `max_count × pool_max` for the API and worker exceeds the RDS `max_connections` budget. Lower the counts or pool sizes, or raise the DB capacity. |
| First apply hangs on ACM | The certificate is waiting for DNS validation. Add the records from `dns_records_to_create`. |
| ECS service never becomes stable | `image_tag` isn't in ECR, or required secret keys (`app_secret_keys`) are missing from the `app` secret |
| `fmt -check` fails in CI | Run `terraform -chdir=infra/terraform fmt -recursive` and commit |
| Trivy finding blocks CI | Fix it, or add a justified, expiring entry to `.trivyignore.yaml` |
| `init` is slow or uses a lot of disk | The AWS provider is large. Set `TF_PLUGIN_CACHE_DIR` to share one copy across roots and modules. |
| Nightly drift issue opened | Someone changed infrastructure outside Terraform, or a merged change wasn't applied. Compare the plan with `../docs/APPLY-LOG.md`. |

---

# On-Demand Staging Environment - Complete Deployment Guide

This guide takes an operator from zero to a working staging environment, and back to a stopped one. It is built from the code: `environments/staging`, `environments/staging-state`, `modules/platform`, `infra/scripts/staging-power.sh`, `infra/scripts/ecs-deploy.sh` and `.github/workflows/staging-power.yml`. The design rationale and cost model are in [`../docs/STAGING-ON-DEMAND.md`](../docs/STAGING-ON-DEMAND.md).

**Status: what is known and what is not**

| Kind | Status |
|---|---|
| Implementation (Terraform root, power script, workflow) | In the repository; checked statically on 2026-12-10 (`fmt`, `validate`, 36/36 offline `staging-power` tests) |
| Provisioning | `STAGING-ON-DEMAND.md` §10 records the stack as applied on **2026-11-10** |
| Running or stopped right now | **Unknown from the repository.** Run `bash infra/scripts/staging-power.sh status` (read-only) |
| GitHub-driven start/stop and the 8-hour auto-stop | **Not active** until a least-privilege OIDC role exists and `STAGING_TF_ROLE_ARN` is set (§10). Until then, operators run the script from their own shell. |
| Staging frontend on Vercel | **Not verifiable from the repository.** Vercel project settings live in the Vercel dashboard. Section F describes the required setup. |

Placeholders used throughout: `<staging-domain>` (the `domain` value in `environments/staging/terraform.tfvars`), `<account-id>`, `<tag>`. Never commit real values for them.

Legend: 🟢 read-only or local · 🟡 reads AWS · 🔴 changes infrastructure, DNS, secrets or data

---

## A. Architecture and lifecycle

Staging is the **same architecture as production at a smaller size**, in the **same AWS account** (owner decision 2026-11-10), isolated by names, network, state, KMS key, secrets and ECR repository.

| Concern | Staging |
|---|---|
| Region / AZs | `eu-central-1`, 2 AZs |
| Network | Own VPC `10.30.0.0/16`, 1 NAT gateway |
| Compute | ECS cluster `zt-staging`: services `zt-staging-api`, `zt-staging-worker`; one-off task families for `migrate` and `psql` |
| Images | ECR `ziyaratech-staging/backend` (production uses `ziyaratech/backend`) |
| Database | RDS PostgreSQL 17 `zt-staging-pg` (`db.t4g.micro`, single-AZ, 7-day backups, **no deletion protection**) |
| Redis | ElastiCache Valkey `zt-staging-valkey`, 1 node |
| Edge | ALB `zt-staging-api` + WAF in **count** mode; ACM certificate for `api.<staging-domain>` |
| Storage / email | Own S3 uploads bucket, own SES identity for `<staging-domain>` |
| Secrets | `zt/staging/app`, `zt/staging/database-url`, `zt/staging/redis-url`, `zt/staging/edge-proxy-token` |
| State | Own S3 bucket `zt-staging-tfstate-<account-id>` + KMS key (created by `environments/staging-state`, **not** `bootstrap`) |
| Shared-account safety | `enable_account_baseline = false` (CloudTrail, GuardDuty, Budgets belong to production), `minimal_alarms`, no external health check |
| Frontend | Vercel (`Ziyarati-font`), `https://www.<staging-domain>` |
| DNS | Route 53 hosted zone for `<staging-domain>`, delegated by **NS records at Vercel DNS** for the staging label; production DNS is untouched |

```mermaid
flowchart LR
  subgraph Vercel
    VDNS[Vercel DNS<br/>parent domain<br/>NS → Route 53]
    FE["Next.js staging deployment<br/>www.staging-domain"]
  end
  subgraph R53[Route 53 zone: staging-domain]
    REC[ACM validation CNAME<br/>SES DKIM / MAIL FROM<br/>api CNAME → ALB<br/>www CNAME → Vercel]
  end
  VDNS -. delegates .-> R53
  Browser((Tester browser)) --> FE
  FE -- "/api rewrite<br/>BACKEND_ORIGIN" --> ALB
  Browser -- "Socket.IO<br/>NEXT_PUBLIC_WS_URL" --> ALB
  subgraph AWS["AWS eu-central-1 · shared account · zt-staging-*"]
    WAF[WAF count mode] --> ALB[ALB zt-staging-api]
    ALB --> API[ECS zt-staging-api]
    W[ECS zt-staging-worker]
    MIG[migrate / psql one-off tasks]
    API & W & MIG --> RDS[(RDS zt-staging-pg)]
    API & W --> VK[(Valkey zt-staging-valkey)]
    API & W --> S3[(S3 uploads)]
    W --> SES[SES]
    ECR[ECR ziyaratech-staging/backend] -.image.-> API & W & MIG
    SM[Secrets zt/staging/*] -.valueFrom.-> API & W & MIG
  end
  API & W --> EXT[Sandbox providers<br/>Tap sandbox · OpenAI · Meta]
```

### Lifecycle: what persists and what is temporary

| Set | Resources | On `stop` | On `start` |
|---|---|---|---|
| **Persistent** | VPC and subnets, RDS instance and its data, S3 uploads, KMS keys, Secrets Manager secrets, ECR images, ACM certificate, SES identity, IAM roles, log groups, Terraform state | Kept. RDS is **stopped**, not deleted. | RDS started and waited on |
| **Ephemeral** | ECS services and autoscaling, ALB and listeners, WAF, Valkey replication group, NAT gateway and EIP, app default route, dashboard | **Destroyed** with a targeted plan that is checked against an allow-list of resource types before apply. A Valkey snapshot `zt-staging-valkey-last` is kept but **not** restored. | Recreated by a full `terraform apply` whose plan must contain **no deletes** |

Valkey holds only queues, sessions and rate-limit counters, so after a start everyone is signed out and queued jobs are gone. AWS restarts a stopped RDS instance after 7 days; the `guard` command stops it again.

**Order on start:** RDS available → Terraform recreates NAT/ALB/WAF/Valkey/ECS (the `redis-url` secret value is rewritten) → `dns-sync` points `api.` at the new ALB → ECS rollout wait → verification (`/api/v1/health` over HTTPS, readiness, Socket.IO path) → state parameter `/ziyaratech/staging/power-state` set to `running`.

---

## B. Prerequisites

### Required

| Item | Detail |
|---|---|
| AWS identity in the shared account | Allowed to manage the staging stack: RDS, ECS, ELB, EC2/NAT, ElastiCache, WAF, Route 53, SSM parameter `/ziyaratech/staging/*`, the staging state bucket and key, ECR push to `ziyaratech-staging/backend`, Secrets Manager `zt/staging/*`. **Today that is the MFA operator role** (see `bootstrap`); a least-privilege staging role is still to be built. |
| Region approval | `eu-central-1` is in `approved_regions` of `environments/staging/terraform.tfvars` (approved 2026-11-10) |
| AWS CLI v2 | Configured with a profile that can assume the operator role with MFA (`../scripts/operator-session.sh`) |
| Terraform | `~> 1.16.4` in the roots (CI uses **1.16.5**); providers `hashicorp/aws ~> 6.0`, `hashicorp/random ~> 3.6`, locked by `environments/staging/.terraform.lock.hcl` |
| bash, `jq`, `curl` | Required by `staging-power.sh` and `ecs-deploy.sh`. On Windows use Git Bash and set `MSYS2_ARG_CONV_EXCL="/ziyaratech"` so the SSM parameter path is not rewritten. |
| Docker | To build and push the backend image |
| Node.js 24.22.1 | Only to build or test locally (`.nvmrc` in both repositories) |
| DNS access | The Vercel DNS of the parent domain (to add the 4 NS records once) |
| Vercel access | Member of the Vercel team that owns the `Ziyarati-font` project |
| Sandbox credentials | Tap **test** secret key, an OpenAI key, and Meta test app values. **Never production values.** |

### Optional

| Item | Purpose |
|---|---|
| `STAGING_TF_ROLE_ARN`, `STAGING_TFSTATE_BUCKET`, `STAGING_TFSTATE_KMS_KEY_ARN`, `STAGING_MAX_HOURS` (GitHub repository variables) | Run start/stop from **Actions → Staging power** and enable the 6-hourly guard |
| `STAGING_EDGE_PROXY_TOKEN` (GitHub secret) and `EDGE_PROXY_TOKEN` (Vercel + `zt/staging/app`) | Per-client rate limiting behind the Vercel proxy |
| A Geoapify tiles key restricted to the staging origin | Branch map in the frontend |

Secrets live only in **AWS Secrets Manager** (`zt/staging/*`), **Vercel environment variables** (server-only ones without the `NEXT_PUBLIC_` prefix) and, optionally, **GitHub secrets**. Never in tfvars, the repository or chat.

---

## C. AWS configuration

1. **Authenticate** 🟡. Use the MFA operator role (bootstrap output `operator_role_arn`):
   ```bash
   # profile with role_arn=<operator role ARN> and mfa_serial=<your MFA device ARN> in ~/.aws/config
   export AWS_PROFILE=<operator-profile>
   export AWS_REGION=eu-central-1
   ```
   Or use `bash infra/scripts/operator-session.sh` (see [`../runbooks/mfa-rollout.md`](../runbooks/mfa-rollout.md)).
2. **Verify identity** 🟡:
   ```bash
   aws sts get-caller-identity --query '{Account:Account,Arn:Arn}'
   ```
   The account must be the shared production/staging account. `staging-power.sh` refuses any other account.
3. **Supply the account ID to Terraform** (never commit it). Take it from the trusted pin, **not** from STS, so the providers' `allowed_account_ids` then compares your real credentials against the pin:
   ```bash
   # run from Ziyarati-back; the value is the EXPECTED_ACCOUNT pin in infra/scripts/staging-power.sh
   export TF_VAR_account_id="$(grep -oE '^EXPECTED_ACCOUNT="[0-9]{12}"' infra/scripts/staging-power.sh | grep -oE '[0-9]{12}')"
   ```
   `staging-power.sh` exports this itself, and only after it has checked the STS identity against `EXPECTED_ACCOUNT`.
4. **Configure the backend** 🟢:
   ```bash
   cd infra/terraform/environments/staging
   cp backend.hcl.example backend.hcl      # git-ignored; fill from `terraform -chdir=../staging-state output`
   ```
   The `bucket` **must** start with `zt-staging-tfstate-`. The power script refuses anything else, which protects production state.
5. **Format and validate** 🟢:
   ```bash
   terraform -chdir=infra/terraform fmt -check -recursive
   terraform -chdir=infra/terraform/environments/staging init -backend=false -input=false
   terraform -chdir=infra/terraform/environments/staging validate
   ```
6. **Initialise the real backend and plan** 🟡:
   ```bash
   cd infra/terraform/environments/staging
   terraform init -reconfigure -backend-config=backend.hcl
   terraform plan -lock=false            # inspect only; never apply a plan you have not read
   ```
7. **Approved process.** Day-to-day start and stop go **only** through `staging-power.sh` (or the *Staging power* workflow), never through a bare `terraform apply` or `destroy`. Bare applies are for the one-time provisioning in section D and for reviewed configuration changes.

### Staging state vs production state

| | Staging | Production |
|---|---|---|
| Root directory | `environments/staging` | `environments/production` |
| State bucket | `zt-staging-tfstate-<account-id>` (from `staging-state`) | `zt-production-tfstate-<account-id>` (from `bootstrap`) |
| Backend file | `environments/staging/backend.hcl` | `environments/production/backend.hcl` |
| Name prefix | `zt-staging-*` | `zt-production-*` |
| Who applies | Operator via `staging-power.sh` | CI only (`terraform.yml`, `infra-production` environment) |

There are **no Terraform workspaces**; separation is by directory and backend. Before any command, check: `pwd` ends in `environments/staging`, `grep bucket backend.hcl` shows `zt-staging-tfstate-`, and `terraform state list | head` shows `zt-staging` addresses. Use `init -reconfigure` whenever you switch directories.

---

## D. Terraform provisioning

### D.1 One-time provisioning (already done on 2026-11-10; for a rebuild from scratch)

Follow these in order. Every step except reading outputs is 🔴.

1. **Route 53 zone** 🔴: `aws route53 create-hosted-zone --name <staging-domain> --caller-reference <unique-string>`. Then add the 4 returned nameservers as **NS records** for the staging label in the parent domain's **Vercel DNS**.
2. **State bucket and key** 🔴 (local state, applied once):
   ```bash
   export TF_VAR_account_id="$(grep -oE '^EXPECTED_ACCOUNT="[0-9]{12}"' infra/scripts/staging-power.sh | grep -oE '[0-9]{12}')"   # from Ziyarati-back
   cd infra/terraform/environments/staging-state
   terraform init
   terraform apply -var region=eu-central-1 -var 'approved_regions=["eu-central-1"]'
   terraform output            # bucket, kms_key_arn → staging backend.hcl (and the GitHub variables)
   ```
   This root refuses to plan unless **three** independent checks agree: `account_id` must equal the `EXPECTED_ACCOUNT` pin in `infra/scripts/staging-power.sh` (variable validation, read from the script so there is one source of truth); the provider's `allowed_account_ids` rejects credentials from any other account when it is configured; and an explicit STS precondition (`data.aws_caller_identity`) on the KMS key and the bucket fails the plan if the credentials in use belong to another account. `tests/account-pin.tftest.hcl` covers all three cases with mocked AWS.
   Do **not** run `bootstrap` for staging: it would recreate the account-wide OIDC provider that production owns.
3. **Certificate first** 🔴 (ACM must validate through DNS before the ALB listener can use it):
   ```bash
   cd infra/terraform/environments/staging
   terraform init -backend-config=backend.hcl
   terraform apply -target=module.platform.module.alb.aws_acm_certificate.api
   bash ../../../scripts/staging-power.sh dns-sync     # writes the validation CNAME into Route 53
   ```
4. **Full stack with services at zero** 🔴: `terraform plan -out tfplan` with `api`/`worker` `desired_count = 0` and `min_count = 0` (a local `-var-file` override, not a committed change). Read the plan: every name must be `zt-staging-*` or `ziyaratech-staging/*`. Then `terraform apply tfplan`.
5. Continue with the secrets (section E), the image and migration (section G), and the database role and admin (section H). Then run `staging-power.sh start` once to bring the services up to their tfvars counts.

### D.2 Daily operation

```bash
cd <repo-root>                                       # run from Ziyarati-back
export AWS_REGION=eu-central-1                       # required by the script
bash infra/scripts/staging-power.sh status           # 🟡 read-only: state parameter, RDS, ECS, ALB, NAT, Valkey
bash infra/scripts/staging-power.sh start --dry-run  # 🟡 builds and checks the start plan, applies nothing
bash infra/scripts/staging-power.sh start            # 🔴 RDS up → apply → DNS → rollout wait → verification
bash infra/scripts/staging-power.sh stop --dry-run   # 🟡 builds and checks the destroy plan
bash infra/scripts/staging-power.sh stop             # 🔴 Valkey snapshot → targeted destroy → RDS stopped
bash infra/scripts/staging-power.sh dns-sync         # 🔴 upserts Terraform's DNS records into Route 53
bash infra/scripts/staging-power.sh guard            # 🔴 only if needed: auto-stop after STAGING_MAX_HOURS (default 8)
```

From GitHub (once `STAGING_TF_ROLE_ARN` exists): **Actions → Staging power → Run workflow**, choose `status`/`start`/`stop`/`dns-sync`. **Dry run is ticked by default.** Start and stop run in the protected `infra-staging` environment.

**Read outputs** 🟡: `terraform output api_url`, `terraform output -json dns_records_to_create`, `terraform output services`, `terraform output secret_arns`, `terraform output run_task_network`.

**Destroying staging completely** 🔴🔴 is not a supported routine operation and has no wrapper. `stop` is the supported way to stop paying for compute. A full teardown (`terraform destroy` in `environments/staging`, then emptying and deleting the state bucket from `staging-state`) deletes the database and uploads permanently. It needs owner approval, a final RDS snapshot decision, and a plan review showing **only** `zt-staging-*` addresses.

---

## E. Environment variables and secrets

### E.1 Backend (ECS tasks `zt-staging-api`, `zt-staging-worker`, `migrate`)

| Variable | Used by | Required | Source | Purpose / notes |
|---|---|---|---|---|
| `NODE_ENV=production` | API, worker | Yes | Terraform (fixed, `modules/platform`) | Staging runs the production code path and all production fail-fasts |
| `APP_ENV=staging` | API, worker | Yes | Terraform (fixed) | `env` field on every log line |
| `PORT`, `AWS_REGION`, `DB_SSL_CA`, `DB_MAX_CONNECTIONS`, `API_DB_POOL_MAX`, `WORKER_DB_POOL_MAX` | API, worker | Yes | Terraform (fixed, from tfvars sizes) | Runtime contract; tfvars cannot override |
| `TYPEORM_SYNCHRONIZE=false`, `SEED_ON_STARTUP=false` | API, worker | Yes | Terraform (fixed) | Schema only from migrations; no default admin is created |
| `STORAGE_PROVIDER=s3`, `S3_BUCKET`, `UPLOAD_MAX_BYTES` | API, worker | Yes | Terraform (fixed) | Staging uploads bucket |
| `SES_CONFIGURATION_SET` (both), `SES_FEEDBACK_QUEUE_URL` (worker) | API, worker | Yes | Terraform (fixed) | Staging SES identity and events |
| `FRONTEND_ORIGIN` | API | Yes | Terraform `frontend_origins` | Must list the **exact** staging frontend origin (`https://www.<staging-domain>`) for CORS and the WebSocket handshake |
| `APP_URL`, `API_BASE_URL` | API, worker | Yes | Terraform `app_url`; `https://api.<staging-domain>` | Links in emails and OAuth redirects |
| `COOKIE_DOMAIN` (proxy mode) / `CSRF_COOKIE_DOMAIN` (direct mode) | API | Yes | Terraform, from `domain` and `direct_api_routing` (default `false`) | Cookies are scoped to `<staging-domain>`, never the production parent domain |
| `COOKIE_SAMESITE=lax`, `TRUST_PROXY_HOPS=1` | API | Yes | Terraform (fixed) | Cookie policy; trust exactly the ALB |
| `WORKER_ROLE` | worker | Yes | Terraform | Queue set (`all`) |
| `EMAIL_FROM`, `EMAIL_FROM_NAME`, `EMAIL_ENABLED`, `DEFAULT_LOCALE`, `AUTH_REGISTER_OWNER_ENDPOINT_CEILING` | API, worker | Yes (prod fail-fasts) | tfvars `app_environment` | Non-secret settings |
| `PAYMENT_PROVIDER=tap`, `TAP_ENV=sandbox`, `TAP_WEBHOOK_URL`, `TAP_MERCHANT_ID`, `TAP_RECURRING_ENABLED=false`, `TAP_BOOKING_PAYMENTS_ENABLED=false` | API, worker | Yes | tfvars `app_environment` | **Sandbox only.** The webhook URL is `https://api.<staging-domain>/api/v1/payments/webhooks/tap` |
| `ENABLE_API_DOCS=false`, `ENABLE_INTEGRATION_DOCS=false` | API | Yes | tfvars `app_environment` | Swagger is off in staging (see section J) |
| `DATABASE_URL` | API, worker, migrate | Yes | Secret `zt/staging/database-url` (**operator writes it**) | `postgresql://<user>:<password>@<rds_endpoint>:5432/<db>`; staging credentials only |
| `REDIS_URL` | API, worker | Yes | Secret `zt/staging/redis-url` (**Terraform writes it** on every start) | Contains the Valkey AUTH token; never edit by hand |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | API, worker | Yes | `zt/staging/app` JSON | Fresh random values, **different from production** (production cookies reach staging hosts and must be rejected) |
| `CREDENTIALS_ENCRYPTION_KEY` | API, worker | Yes | `zt/staging/app` | 32-byte base64; staging-only |
| `METRICS_TOKEN` | API, worker | Yes | `zt/staging/app` | Bearer for `/api/v1/metrics` and the health `revision` field |
| `OPENAI_API_KEY` | API, worker | Yes (listed in `app_secret_keys`) | `zt/staging/app` | Prefer a separate, spend-capped key |
| `META_APP_ID`, `META_APP_SECRET`, `META_EMBEDDED_SIGNUP_CONFIG_ID`, `META_WEBHOOK_VERIFY_TOKEN` | API, worker | Yes (listed) | `zt/staging/app` | All four or none in production mode; use a Meta **test** app |
| `EMAIL_UNSUBSCRIBE_SECRET` | API, worker | Yes (listed) | `zt/staging/app` | Signs unsubscribe links |
| `TAP_TEST_SECRET_KEY` | API, worker | Yes (listed) | `zt/staging/app` | Tap sandbox secret key |
| `EDGE_PROXY_TOKEN` | API | Optional | `zt/staging/app` **and** `zt/staging/edge-proxy-token` (same value) | Must equal Vercel's server-only `EDGE_PROXY_TOKEN`; ≥ 32 characters |

Every key in `app_secret_keys` **must exist** in the `zt/staging/app` JSON, or the tasks fail to start. Write secrets without echoing them:

```bash
# 🔴 writes a secret value; build the JSON in a file outside the repo, then delete the file
aws secretsmanager put-secret-value --secret-id zt/staging/app --secret-string file:///path/outside/repo/staging-app.json
aws secretsmanager put-secret-value --secret-id zt/staging/database-url --secret-string file:///path/outside/repo/db-url.txt
```

### E.2 Frontend (Vercel, `Ziyarati-font`)

All of these are read at **build time**, so changing one needs a **redeploy**.

| Variable | Exposure | Required | Staging value | Purpose / notes |
|---|---|---|---|---|
| `BACKEND_ORIGIN` | Server only | **Yes** | `https://api.<staging-domain>` | Target of the `/api` rewrite and proxy route. **On a Preview deployment an unset value silently falls back to `http://localhost:3001`**: the build passes and every API call fails. |
| `NEXT_PUBLIC_WS_URL` | Public | **Yes** | `https://api.<staging-domain>` | Socket.IO gateway; works because the API sets `COOKIE_DOMAIN=<staging-domain>` |
| `NEXT_PUBLIC_SITE_URL` | Public | Recommended | `https://www.<staging-domain>` | Canonical, Open Graph and sitemap URLs; **defaults to the production site** if unset |
| `NEXT_PUBLIC_UPLOADS_ORIGIN` | Public | Recommended | `https://<staging uploads bucket>.s3.eu-central-1.amazonaws.com` | CSP `img-src` for presigned uploads (bucket name: `terraform output uploads_bucket`) |
| `EDGE_PROXY_TOKEN` | Server only | Optional | Same value as in `zt/staging/app` | Never prefix with `NEXT_PUBLIC_` |
| `NEXT_PUBLIC_API_PUBLIC_URL` | Public | Optional | `https://api.<staging-domain>` | Address shown to partners in the Developer Portal |
| `NEXT_PUBLIC_MAP_TILES_KEY`, `NEXT_PUBLIC_MAP_TILES_ORIGIN` | Public | Optional | Staging-restricted tile key | Branch map |
| `NEXT_PUBLIC_CONTACT_WHATSAPP`, `NEXT_PUBLIC_CONTACT_PHONE` | Public | Optional | Test values | Contact page |
| `SITE_INDEXING` | Server only | Only for a staging site hosted as its own Vercel project | `off` | Forces `robots.txt` disallow-all, an empty sitemap and `X-Robots-Tag: noindex` (`app/seo/site.ts`). Needed when staging runs in a project's **Production** environment, where `VERCEL_ENV=production` would otherwise make it indexable. Never set it on the production project. |
| `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_COOKIE_DOMAIN` | Public | **Leave unset** | n/a | Direct API routing. Staging Terraform uses proxy mode (`direct_api_routing = false`). Setting only one side breaks every login. |

Nothing else is read: `git grep "process.env"` in `Ziyarati-font` shows no other build or runtime variable besides `NODE_ENV`, `TZ`, `VERCEL_ENV` (set by Vercel) and `ZIYARATI_*` names that appear only inside code samples shown to partners in the Developer Portal (`developer-docs-guide.ts`), not as variables the site reads.

### E.3 Values that must match across services

| Must match | Where |
|---|---|
| Frontend origin | Vercel staging domain = an entry of `frontend_origins` (backend `FRONTEND_ORIGIN`). Exact scheme and host; `www.` is a different origin from the apex. |
| API host | Vercel `BACKEND_ORIGIN` = `NEXT_PUBLIC_WS_URL` = `https://api.<staging-domain>` = Terraform `api_url` |
| Cookie domain | API `COOKIE_DOMAIN` (from `domain`) must be a parent of both the app host and the API host |
| Edge token | Vercel `EDGE_PROXY_TOKEN` = `zt/staging/app` `EDGE_PROXY_TOKEN` = `zt/staging/edge-proxy-token` |
| Tap webhook | `TAP_WEBHOOK_URL` = the webhook URL configured in the Tap sandbox dashboard |
| Browser callbacks | Backend `APP_URL` (staging tfvars `app_url`) = `https://www.<staging-domain>`. Password-reset and login links, email links, patient action links, WhatsApp template links and the Tap payer return URL are all built from `APP_URL`, falling back to the first `FRONTEND_ORIGIN` (`auth.service.ts`, `email.config.ts`, `payments.config.ts`). |

---

## F. Vercel staging setup

**Decision:** staging is the existing `Ziyarati-font` Vercel project's **Preview** environment, restricted to a dedicated long-lived Git branch named **`staging`**, served on the custom domain `www.<staging-domain>`. A Preview deployment of any other branch is **not** staging: it gets none of the staging variables, so its API calls fall back to `localhost`.

Why this option: `VERCEL_ENV=preview` keeps the site out of search engines (`app/robots.ts` disallows everything unless `VERCEL_ENV` is `production` or unset), keeps the production-only `BACKEND_ORIGIN` guard and Vercel's production deployment untouched, and needs no second project. A separate Vercel project whose *Production* environment is staging was rejected: it would be indexable and run with `VERCEL_ENV=production`.

### F.1 What the repository verifies and what it cannot

| Setting | Status | Source |
|---|---|---|
| Region `fra1` (next to the API in `eu-central-1`) | ✅ Verified in repository | `vercel.json` |
| Node.js `>=24.22.1 <25` | ✅ Verified in repository | `package.json` `engines` (added 2026-12-10), `.nvmrc` `24.22.1`, `frontend-ci.yml` `24.22.1` |
| Build `next build`, default install and output | ✅ Verified in repository (no overrides) | `package.json` scripts; no `buildCommand`/`installCommand` in `vercel.json` |
| `BACKEND_ORIGIN` is read at build time; Preview falls back to `http://localhost:3001` when it is unset | ✅ Verified in code | `next.config.ts`, `app/lib/api/backend-origin.ts` |
| Backend CORS, cookie domain, `APP_URL`, `TAP_WEBHOOK_URL` for staging | ✅ Verified in repository (applied values unverified at runtime) | `environments/staging/terraform.tfvars`, `environments/staging/main.tf` |
| Git branch `staging` exists | ❌ Not verified (no such branch is required by the repository; create it) | — |
| Project, Root Directory, framework preset, Node.js setting in the dashboard | ❌ Unverified dashboard setting | Vercel → Project → Settings |
| Preview variables scoped to the `staging` branch | ❌ Unverified dashboard setting | Vercel → Settings → Environment Variables |
| Domain `www.<staging-domain>` assigned to the `staging` branch, and its DNS record | ❌ Unverified dashboard setting and DNS | Vercel → Settings → Domains; Route 53 staging zone |
| Deployment Protection on Preview | ❌ Unverified dashboard setting | Vercel → Settings → Deployment Protection |

The ❌ rows were not accessed or changed during this work. Check each one in the dashboard before the first staging deploy.

### F.2 Required configuration

1. **Branch** 🔴 (creates a branch on the remote): create `staging` from the commit to test and push it. Promote changes by merging or fast-forwarding into `staging`; never commit directly on it.
2. **Project:** the existing `Ziyarati-font` project (Git integration with the `Ziyarati-font` repository). **Root Directory:** the repository root. **Framework preset:** Next.js. **Build/Install/Output:** defaults (`next build`, `npm install`, `.next`); optionally set the install command to `npm ci` to match CI.
3. **Node.js version:** Project → Settings → General → Node.js Version = **24.x**. Vercel selects only a major version and runs its current 24.x patch. When `package.json` has an `engines.node` field, Vercel uses it instead of this setting, so the two must agree (they do: `>=24.22.1 <25` resolves to 24.x). npm treats a patch below 24.22.1 as an `EBADENGINE` *warning*, not a build failure (there is no `engine-strict`); check the build log's Node version on the first deploy.
4. **Environment variables** (Settings → Environment Variables), each added to **Preview** with *Git branch* = `staging` only, never to *All Preview branches* and never to Production:

   | Variable | Value | Exposure |
   |---|---|---|
   | `BACKEND_ORIGIN` | `https://api.<staging-domain>` | Server only, **required** |
   | `NEXT_PUBLIC_WS_URL` | `https://api.<staging-domain>` | Public, **required** |
   | `NEXT_PUBLIC_SITE_URL` | `https://www.<staging-domain>` | Public, recommended (defaults to the production site) |
   | `NEXT_PUBLIC_UPLOADS_ORIGIN` | `https://<staging uploads bucket>.s3.eu-central-1.amazonaws.com` | Public, recommended |
   | `NEXT_PUBLIC_API_PUBLIC_URL` | `https://api.<staging-domain>` | Public, optional |
   | `EDGE_PROXY_TOKEN` | Same value as `zt/staging/app` (Sensitive variable) | Server only, optional |
   | `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_COOKIE_DOMAIN` | **Unset** | Staging runs in proxy mode |

   Server-only values never get the `NEXT_PUBLIC_` prefix. Do **not** copy Production values, keys or tokens.
5. **Domain** 🔴: Settings → Domains → add `www.<staging-domain>` → *Git Branch* = `staging`. Then add the record Vercel shows (`CNAME www → <target shown by Vercel>`) in the **Route 53** staging zone, because the staging subtree is delegated to Route 53, not Vercel DNS. `dns-sync` never touches this record. Vercel issues the certificate once it resolves.
6. **Deployment Protection:** if Vercel Authentication is on for Preview, testers need a Vercel login on `www.<staging-domain>` (or a protection bypass). That is acceptable for staging; it does not affect API calls made by the rewrite.
7. **Redeploy** after any variable change: push to `staging`, or Deployments → latest `staging` deployment → *Redeploy* without the build cache (every variable above is baked in at build time).

### F.2a Topology actually found (audit 2026-12-10)

The live staging frontend does **not** follow F.2. It is a **separate Vercel project, `ziyarati-font-staging`**, connected to the same
`Ziyarati-font` repository, whose **Production** environment tracks `master` (so every push to `master` rebuilds staging as well). Consequences
and what was set on that project only (the production project `ziyarati-font` and production DNS were not changed):

| Item | Found | Action |
|---|---|---|
| Runtime environment | `VERCEL_ENV=production`, so the site was indexable and its canonical/sitemap pointed at the production host | `SITE_INDEXING=off` and `NEXT_PUBLIC_SITE_URL=https://www.<staging-domain>` added (take effect on the next build of a commit that contains the `SITE_INDEXING` code) |
| Node.js | 26.x (build log: `DEP0205`) | set to 24.x |
| Domain | only `ziyarati-font-staging.vercel.app`; login cannot work there (cookie domain and `FRONTEND_ORIGIN` are `<staging-domain>`) | `www.<staging-domain>` added to the project; it stays *Invalid Configuration* until the operator adds `CNAME www.<staging-domain> → <target shown by Vercel>` in the **Route 53** staging zone |
| Variables | `BACKEND_ORIGIN`, `NEXT_PUBLIC_WS_URL` (Production scope); values not readable without Vercel 2FA | the proxy answers `502 Upstream unavailable` while staging is stopped, which shows the target is not the (healthy) production API; confirm the values equal `https://api.<staging-domain>` |
| Deployment Protection | Standard (production domain public) | unchanged; acceptable while only synthetic data exists |

### F.3 Cross-checks between Vercel and the backend

Every row is verified against repository code and staging tfvars. Whether the *live* systems match is a runtime check (section J).

| Concern | Frontend (Vercel, `staging` branch) | Backend (staging tfvars → ECS env) | Why it must match |
|---|---|---|---|
| API URL | `BACKEND_ORIGIN = https://api.<staging-domain>`: `next.config.ts` rewrites `/api/*` there and `app/api/[...path]/route.ts` proxies it | `domain` → ALB at `api.<staging-domain>` (`dns-sync` on start) | Wrong or missing value: every API call fails (Preview falls back to `localhost:3001` without failing the build) |
| WebSocket | `NEXT_PUBLIC_WS_URL = https://api.<staging-domain>` | same host | The Socket.IO handshake must carry the auth cookie |
| CORS / Origin | Browser origin `https://www.<staging-domain>` | `frontend_origins = ["https://www.<staging-domain>"]` → `FRONTEND_ORIGIN` (`cors-origins.ts`, `ws-handshake-admission.ts`) | Exact match; `www.` ≠ apex; a `*.vercel.app` preview URL is **not** allowed |
| Cookies | Cookies are set through the rewrite on host `www.<staging-domain>` | Proxy mode: `cookie_domain = domain` → `COOKIE_DOMAIN=<staging-domain>`; `CSRF_COOKIE_DOMAIN` unset (`environments/staging/main.tf`) | `access_token`, `refresh_token`, `csrf_token` are scoped to `<staging-domain>`, so `www.` and `api.` both get them, and they are never scoped to the production parent domain |
| Auth and payment callbacks | Pages under `https://www.<staging-domain>` | `app_url = https://www.<staging-domain>` → `APP_URL`; Tap webhook `TAP_WEBHOOK_URL = https://api.<staging-domain>/api/v1/payments/webhooks/tap` | Password-reset and login links, email and patient links, and the Tap return URL point at staging, not production. There is no social login, so there is no OAuth callback to register; the integration test OAuth provider is non-production only and also uses `APP_URL` |
| Domain mapping | `www.<staging-domain>` → `staging` branch | `api.<staging-domain>` → ALB, both in the Route 53 staging zone delegated from the parent domain | Only the custom domain works. Opening a deployment by its `*.vercel.app` URL breaks login: the cookie domain does not match that host and the origin is not in `FRONTEND_ORIGIN` |

---

## G. Backend deployment and integration

`deploy-aws.yml` is **production-only** by design. Staging deploys are run by an operator with `ecs-deploy.sh`, the same script CI uses for production.

1. **Build** 🟢 (from `Ziyarati-back`, Node 24.22.1 image per `Dockerfile`):
   ```bash
   TAG="$(git rev-parse HEAD)"          # 40-character SHA, the same convention as CI
   docker build --build-arg APP_REVISION="$TAG" -t ziyaratech-staging/backend:"$TAG" .
   ```
2. **Push** 🔴:
   ```bash
   REG="${TF_VAR_account_id}.dkr.ecr.eu-central-1.amazonaws.com"
   aws ecr get-login-password --region eu-central-1 | docker login --username AWS --password-stdin "$REG"
   docker tag ziyaratech-staging/backend:"$TAG" "$REG/ziyaratech-staging/backend:$TAG"
   docker push "$REG/ziyaratech-staging/backend:$TAG"
   ```
   ECR scans on push. Tags are immutable, so a tag cannot be re-pushed.
3. **Deploy** 🔴 (staging must be running: `staging-power.sh status` shows ALB and services):
   ```bash
   export AWS_REGION=eu-central-1 ECR_REPOSITORY=ziyaratech-staging/backend
   bash infra/scripts/ecs-deploy.sh staging "$TAG" "https://api.<staging-domain>"
   ```
   The script:
   1. Pins the image digest and runs the CRITICAL image-scan gate (the HIGH gate is off by default).
   2. Registers new `migrate`/`api`/`worker` revisions that change only the image.
   3. Runs the **migration task** and requires exit 0.
   4. Updates both services and waits for the rollout.
   5. Verifies the running image digest, then smoke-tests liveness and readiness through the ALB.
   6. Rolls back to the previous revisions if verification or smoke fails.
4. **Ordering.** Image in ECR → secrets complete → migrations (inside the deploy) → services → frontend redeploy if variables changed. Migrations must stay backward-compatible with the previous image.
5. **Health checks:** ALB target health on `/api/v1/health`; readiness at `/api/v1/system/health/readiness` (database and Redis). The worker has a container health check on `:9091/healthz` (its metrics listener), reachable only inside the task.
6. **Note on `start`:** `start` recreates services from the task definitions Terraform last registered (`image_tag` in tfvars). After a `stop`/`start` cycle, re-run step 3 if staging should run a newer tag.

---

## H. Database and background services

- **Database:** RDS `zt-staging-pg` persists across stop/start. Create the application role once with the `psql` ops task ([`../runbooks/db-runtime-role.md`](../runbooks/db-runtime-role.md)), and run [`../runbooks/sql/enable-pg-stat-statements.sql`](../runbooks/sql/enable-pg-stat-statements.sql) once as admin. Then write `zt/staging/database-url`.
- **Migrations:** run automatically by `ecs-deploy.sh` (the `migrate` task, `node dist/src/migrate.js run`). Check them with logs: `aws logs tail /ziyaratech/staging/migrate --since 30m`.
- **Access:** RDS is private. Use a one-off `psql` task (`terraform output task_families` and `run_task_network`). There is no staging bastion (`enable_db_access` is a production-only switch).
- **Valkey:** created empty on every start; `REDIS_URL` is rewritten by Terraform. Nothing to seed.
- **Workers:** service `zt-staging-worker` (`WORKER_ROLE=all`) consumes every BullMQ queue.
- **Seed data and first admin** 🔴: `SEED_ON_STARTUP=false`, so no admin exists. Run the standard seed once as a one-off task on the `zt-staging-migrate` task definition, with `ADMIN_EMAIL` and a **generated one-time** `ADMIN_PASSWORD` passed as overrides for that run only (the same procedure production used, see [`../runbooks/railway-to-aws-migration.md`](../runbooks/railway-to-aws-migration.md) "Create the real super-admin"). Overrides are visible in CloudTrail, so change the password at first login. Approve test tenants directly in the staging database (they cannot pass document verification).
- **Sandbox integrations:** Tap `TAP_ENV=sandbox` with a test key, recurring and booking payments off; a Meta test app; SES sending limits are account-wide (shared with production). If the account is still in the SES sandbox in `eu-central-1`, mail is delivered only to verified addresses; a separate OpenAI key.

> **Prohibited:** production credentials, production secrets, production database dumps or snapshots, and real patient or customer data. Staging holds **synthetic data only**. Test in a browser profile that is not signed in to production, because production cookies on the parent domain are sent to staging hosts. Staging rejects them, but the browser still sends them.

---

## I. DNS, domains and SSL

| Name | Record | Lives in | Written by |
|---|---|---|---|
| `<staging-domain>` (delegation) | 4 × NS → Route 53 nameservers | Vercel DNS (parent domain) | Operator, once 🔴 |
| ACM validation for `api.<staging-domain>` | CNAME | Route 53 staging zone | `staging-power.sh dns-sync` |
| SES DKIM ×3, MAIL FROM MX/TXT, DMARC | CNAME / MX / TXT | Route 53 staging zone | `dns-sync` (from `dns_records_to_create`) |
| `api.<staging-domain>` | CNAME → ALB DNS name (**changes on every start**) | Route 53 staging zone | `dns-sync` during `start`; removed on `stop` |
| `www.<staging-domain>` | CNAME → Vercel target | Route 53 staging zone | Operator, once 🔴 (section F) |

- **TLS:** the API uses ACM (DNS-validated, persists across stops); the frontend uses Vercel's automatic certificate.
- **CORS and origins:** `frontend_origins` must equal the exact Vercel staging origin.
- **Verify** 🟡:
  ```bash
  dig +short NS <staging-domain>
  dig +short api.<staging-domain>
  curl -sI https://api.<staging-domain>/api/v1/health
  curl -sI https://www.<staging-domain>/
  ```

---

## J. Verification checklist

| ✔ | Check | How |
|---|---|---|
| ☐ | Terraform provisioning complete, no drift | `terraform plan -lock=false` in `environments/staging` shows no unexpected changes |
| ☐ | Stack is running | `staging-power.sh status`: state `running`, RDS `available`, services `1/1`, ALB `active`, NAT 1, Valkey `available` |
| ☐ | Health endpoint | `curl -fsS https://api.<staging-domain>/api/v1/health` → `{"status":"ok",...}` |
| ☐ | Database and Redis | `curl -fsS https://api.<staging-domain>/api/v1/system/health/readiness` reports ready |
| ☐ | Migrations up to date | The deploy's migrate step exited 0; `/ziyaratech/staging/migrate` log shows no pending migrations |
| ☐ | Workers running | `aws ecs describe-services --cluster zt-staging --services zt-staging-worker` shows `runningCount` 1; worker logs show queue processing |
| ☐ | Running image is the intended one | `curl -fsS -H "Authorization: Bearer <METRICS_TOKEN>" https://api.<staging-domain>/api/v1/health` returns `revision` = the deployed SHA |
| ☐ | Frontend deployed | `https://www.<staging-domain>/en/auth/login` loads; `robots.txt` disallows all |
| ☐ | Frontend uses the staging API | Browser DevTools → Network: `/api/v1/...` requests return API responses, not 500s from a `localhost` fallback |
| ☐ | Authentication | Sign in with the seeded admin: `access_token`, `refresh_token` and `csrf_token` cookies are scoped to `<staging-domain>`; a POST succeeds (CSRF OK) |
| ☐ | CORS and WebSocket | The AI assistant connects (Socket.IO handshake 101 or polling 200, no `UNAUTHORIZED`) |
| ☐ | Swagger | Disabled by design (`ENABLE_API_DOCS=false`): `/docs` returns 404. Enabling it would expose the full route list publicly; it needs a reviewed tfvars change and its own header set first. Use local Swagger instead. |
| ☐ | Sandbox integrations | Tap test payment uses sandbox; webhook reaches `/api/v1/payments/webhooks/tap`; no live keys in `zt/staging/app` |
| ☐ | Automated staging smoke | `Ziyarati-font`: `STAGING_BASE_URL=https://www.<staging-domain> npm run test:e2e:staging` (or **Actions → Staging smoke**). Public pages, no production/local requests, noindex, `/api` proxy → health, readiness, a database read, the auth guard; with `STAGING_E2E_EMAIL`/`STAGING_E2E_PASSWORD` also cookie scope, Secure/HttpOnly and sign-out. It refuses production and local hosts |
| ☐ | Logs and monitoring | `aws logs tail /ziyaratech/staging/api --since 10m`; the staging alarms (minimal set) are `OK` |

---

## K. Staging shutdown and cleanup

1. **Stop** 🔴: `bash infra/scripts/staging-power.sh stop` (try `--dry-run` first).
2. **What is destroyed:** ECS services and autoscaling, ALB and listeners, WAF, Valkey (snapshot `zt-staging-valkey-last` kept), NAT gateway, EIP and default route, the dashboard, and the `api.` DNS record. The destroy plan is rejected if it contains any other resource type.
3. **What persists:** RDS (stopped), S3 uploads, KMS keys, secrets, ECR images, ACM certificate, SES identity, VPC, IAM, log groups, state.
4. **Verify stopped** 🟡: `staging-power.sh status` shows RDS `stopped`, no load balancer, NAT 0, Valkey `none`, services absent or 0.
5. **Cost:** about **$0.215/hour** running and about **$8/month** stopped (list prices, `STAGING-ON-DEMAND.md` §9). The tag-filtered budget `zt-staging-monthly` ($20) reads $0 until the `Environment` cost-allocation tag is activated in Billing. AWS restarts a stopped RDS after 7 days; run `guard` or `stop` again, or enable the scheduled guard.
6. **Persistent data:** keep it by default. To clean test data, work in the running stack against synthetic tenants only, and review any reset script's source before running it there; never restore production data. Deleting S3 objects, secrets or KMS keys breaks the next start and is out of scope for routine cleanup.
7. **Recreate later:** `staging-power.sh start`, then redeploy the desired image (section G) and redeploy Vercel if its variables changed.
8. **Ownership:** every staging resource is named `zt-staging-*` / `ziyaratech-staging/*` and tagged `Environment=staging`, which keeps cost and ownership separable from production in the shared account.

---

## L. Troubleshooting

| Problem | Cause and fix |
|---|---|
| `REFUSED: account … is not …` | Wrong AWS profile or account. Check `aws sts get-caller-identity`. |
| `status INCOMPLETE` / `ERROR:AccessDenied…` in `status` | The identity cannot read the stack (the `ziyarati-terraform` user is denied staging reads). The values are unknown, not "stopped": open an operator session through the approved MFA process and retry. `start`, `stop` and `guard` refuse to act in this case |
| `REFUSED: AWS_REGION must be eu-central-1` | `export AWS_REGION=eu-central-1` |
| `backend.hcl bucket is not a zt-staging-tfstate bucket` | `backend.hcl` points at production or is a copy of the example; refill it from `staging-state` outputs |
| `No value for required variable account_id` | Manual Terraform run without `export TF_VAR_account_id=...` (the script sets it itself) |
| State lock timeout | Another start/stop is running (both use `-lock-timeout=120s`). Wait; `force-unlock` only if certain. |
| `AccessDenied` on plan or apply | The identity can't manage some `zt-staging-*` resource, or the MFA session expired; re-run `operator-session.sh` |
| `the start plan deletes resources` | Drift between code and staging; run `terraform plan` and review before anything else |
| `plan would delete resources outside the allowed set` (stop) | Code changes added a new ephemeral dependency; review it and only then extend `ALLOWED_DESTROY` in a reviewed change |
| Vercel build fails at config load | `resolveApiRouting` rejected `NEXT_PUBLIC_API_BASE_URL`/`NEXT_PUBLIC_COOKIE_DOMAIN`; leave both unset for staging |
| Frontend loads, every API call fails | `BACKEND_ORIGIN` is missing in the staging (Preview) environment, so it fell back to `localhost:3001`; set it and redeploy |
| Login works, then writes fail with 403 CSRF | Cookie domain mismatch, or the app host isn't under `<staging-domain>`; check `frontend_origins`/`domain` and the cookie scope in DevTools |
| CORS error, or Socket.IO `UNAUTHORIZED` | The frontend origin isn't in `frontend_origins` (exact match, `www.` matters), or `NEXT_PUBLIC_WS_URL` isn't under the cookie domain |
| API returns 503 or readiness fails | `zt/staging/database-url` is wrong or RDS is stopped; or a key from `app_secret_keys` is missing (tasks fail to start; check ECS *Stopped tasks* reason) |
| Redis errors after start | `redis-url` is rewritten on apply; force a new deployment of both services if tasks started before it changed |
| `api.<staging-domain>` doesn't resolve | `dns-sync` failed or the NS delegation is missing; run `dig NS`, then `staging-power.sh dns-sync` |
| ACM stuck `PENDING_VALIDATION` | Validation CNAME missing in Route 53; run `dns-sync` |
| ECS tasks restart in a loop | Check `aws logs tail /ziyaratech/staging/api`; a common cause is a missing production fail-fast variable (staging runs `NODE_ENV=production`) |
| SSM parameter path mangled on Windows | `export MSYS2_ARG_CONV_EXCL="/ziyaratech"` in Git Bash |
| `EBADENGINE` or a build mismatch locally | Use the `.nvmrc` Node version (24.22.1) |
