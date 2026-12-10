# ZiyaraTech AWS Infrastructure (Terraform)

This directory defines the AWS infrastructure that runs the ZiyaraTech backend: the API and worker on ECS Fargate, RDS PostgreSQL, ElastiCache Valkey, S3, SES, WAF, monitoring, backup and account security controls. The frontend is **not** here; it is hosted on Vercel.

> **Read this first.** `terraform apply` and `terraform destroy` change real infrastructure that holds patient health data. In normal operation, production is applied **only** through the reviewed GitHub Actions workflow (`.github/workflows/terraform.yml`, manual dispatch, `infra-production` environment). Never run `apply` or `destroy` from a laptop unless an approved runbook tells you to.

Related documents (all in this repository):

- [`../README.md`](../README.md): index of infrastructure documents and open go-live decisions
- [`../docs/TERRAFORM.md`](../docs/TERRAFORM.md): layout rationale, state, conventions, test catalogue
- [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md), [`../docs/SECURITY.md`](../docs/SECURITY.md), [`../docs/AWS-SECURITY.md`](../docs/AWS-SECURITY.md)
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

---

## 1. Infrastructure overview

| Item | Value |
|---|---|
| Cloud provider | AWS |
| Primary region | `eu-central-1` (production and staging `terraform.tfvars`; data-residency decision D-1, see [`../docs/DATA-RESIDENCY.md`](../docs/DATA-RESIDENCY.md)) |
| Availability zones | 3 (by AZ ID, set in tfvars) |
| DR region | None. `dr_backup_region = ""` until the DR scenario is approved |
| Environments | `production` (live), `staging` (on-demand; see `STAGING-ON-DEMAND.md` for its current status) |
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
| Terraform | `required_version = ">= 1.10.0"` (needed for the native S3 lockfile) | CI: **1.16.4** (`TF_VERSION` in `terraform.yml`) |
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
| `operator_principal_arns`, `mfa_enforced_group_names`, `operator_source_ips`, `operator_extra_regions` | `[]` | MFA operator role configuration |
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
| `bootstrap/production.tfvars` | Passed explicitly with `-var-file`; includes the account ID and IAM phase switches |

Rules:

- **No secrets in tfvars.** Environment roots take the account ID as `TF_VAR_account_id`, and sensitive inputs always come from `TF_VAR_*`. Secret values (`database-url`, `app`) are written to Secrets Manager out-of-band with `aws secretsmanager put-secret-value`. Terraform only creates the containers.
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
terraform -chdir=infra/terraform/bootstrap init
terraform -chdir=infra/terraform/bootstrap plan  -var-file=production.tfvars -out tfplan
terraform -chdir=infra/terraform/bootstrap apply tfplan
```

`production.tfvars` already holds `environment`, `account_id`, regions and the IAM phase switches.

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
| Release gate | `compliance/production-gate.yaml` evidence is enforced before a production apply and a production deploy |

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
