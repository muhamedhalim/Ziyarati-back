# Terraform (N, §21–24)

> Layout re-checked against `infra/terraform` on 2026-12-19. Current infrastructure values are in [ARCHITECTURE.md](ARCHITECTURE.md); the record of real applies is [APPLY-LOG.md](APPLY-LOG.md).

## 1. Layout

```
infra/terraform/
  bootstrap/                  # once per ACCOUNT, local state: state bucket (+KMS), GitHub OIDC,
                              # tf-plan (read-only) and tf-apply (infra-<env> env only) roles
  modules/
    platform/                 # composition: one call = one environment; fixed runtime contract,
                              # Postgres connection-budget precondition
    network/                  # VPC, 3 tiers × 3 AZ, NAT, S3 gateway endpoint, all security groups
    kms/                      # env data key (+ service principals: Logs, SES/SNS, CloudWatch, EventBridge)
    ecr/                      # immutable tags, scan on push, lifecycle
    alb/                      # ACM (DNS-validated in Vercel), ALB, sticky TG, access-log bucket
    waf/                      # managed rules scoped around webhooks, forwarded-IP rate limits
    rds/                      # PG17, managed master secret, force_ssl, PHI-safe logging
    elasticache/              # Valkey 8, cluster-mode disabled, noeviction, TLS + AUTH
    s3-uploads/               # private, SSE-KMS, versioned, TLS-only, account-only
    ses/                      # identity/DKIM/MAIL FROM, config set, SNS → SQS (+DLQ)
    secrets/                  # database-url, database-url-runtime, redis-url, app (JSON) containers
    ecs/                      # cluster, roles, task defs (api/worker/migrate/psql), services, autoscaling
    monitoring/               # alarm catalogue, log metric filters, dashboard, Route 53 health check
    account-baseline/         # CloudTrail, GuardDuty(+runtime, EventBridge), Security Hub, Config, Inspector,
                              # Access Analyzer, Budgets, security log alarms
    backup/                   # AWS Backup: RDS + S3 plans, vault lock, air-gapped vault, restore testing,
                              # optional DR-region copy (off: dr_backup_region = "")
    db-access/                # SSM bastion for operator database access (no public endpoint)
    log-protection/           # CloudWatch Logs data-protection policy (masks PII patterns)
    github-deploy/            # keyless CI deploy role
    org-guardrails/           # SCPs for the data boundary (residency plan T14) — applied ONCE from the
                              # management account, never from a workload root; policies/ is provider-free
  environments/
    staging/                  # thin root: providers, backend, tfvars (on-demand; see STAGING-ON-DEMAND.md)
    staging-state/            # state bucket for the staging root
    production/
    org-guardrails/           # management-account root for the SCPs (all-empty tfvars until the rollout)
  testing/aws/aws.tfmock.hcl  # shared mock data for `terraform test`
```

**Why this shape rather than one directory per service per environment:** every environment is the *same architecture at a different size*, so architecture lives in `modules/platform` and the env roots only choose sizes, names and accounts. Adding an environment (e.g. a KSA-region production, or a DR region) is a new ~100-line root, not a copy of 16 modules.

**Why no `dev/` root:** development runs locally (`docker-compose.yml`). An always-on AWS dev environment would cost roughly what staging costs and duplicate it.

## 2. State (§23)

| Property | Implementation |
|---|---|
| Backend | S3, **one bucket per account** (`zt-<env>-tfstate-<account>`), key `platform/terraform.tfstate` |
| Locking | Terraform's native S3 lockfile (`use_lockfile = true`, Terraform ≥ 1.10). No DynamoDB table. |
| Encryption | SSE-KMS with a dedicated state key; bucket key on |
| Versioning | on; noncurrent versions kept 90 days (state rollback) |
| Access | Block Public Access, BucketOwnerEnforced, deny non-TLS; only the `tf-plan`/`tf-apply` roles and account admins |
| In git | never (`infra/.gitignore`); `backend.hcl` (bucket/key id) is git-ignored too, with `backend.hcl.example` provided |

**Secrets in state:**
- **Two values unavoidably live there:** the ElastiCache AUTH token (the resource needs it) and the generated `redis-url` secret value that embeds it. The state bucket controls above are the mitigation.
- **Everything else is written out-of-band:** the RDS master password is RDS-managed, and `database-url` and `app` are filled by `aws secretsmanager put-secret-value`.

## 3. Conventions

- **Tags:** provider `default_tags` → `Project=ZiyaraTech`, `Environment`, `ManagedBy=Terraform`; every module adds `Component=<module>`.
- **Names:** `zt-<env>-<thing>`; S3 buckets append the account id (global namespace).
- **Guardrails in code:**
  - `allowed_account_ids` on every provider: a staging plan can't touch production credentials.
  - Variable validations (CIDR, origins, WAF mode…).
  - The **connection-budget precondition** (`terraform plan` fails when autoscaling could exhaust Postgres).
  - `prevent_destroy` on the state bucket; deletion protection on RDS/ALB in production.
- **Providers:** `hashicorp/aws ~> 6.0` (tested with 6.66.0) and `hashicorp/random ~> 3.6`. Commit each root's `.terraform.lock.hcl` after the first `init`.

## 4. Workflow

**Once per account (admin, local):**

```bash
terraform -chdir=infra/terraform/bootstrap init
terraform -chdir=infra/terraform/bootstrap apply -var environment=production -var account_id=<id>
```

**Every change:**

```bash
cd infra/terraform/environments/production
cp backend.hcl.example backend.hcl        # fill from bootstrap outputs
terraform init -backend-config=backend.hcl
TF_VAR_account_id=<id> terraform plan -out tfplan
TF_VAR_account_id=<id> terraform apply tfplan
```

CI (`.github/workflows/terraform.yml`) does the same:
- `fmt -check` → `validate` (3 roots) → `terraform test` (6 suites) on every PR
- `plan` for both environments with the read-only role
- `apply` only by manual dispatch from the `infra-<env>` GitHub Environment.

**First apply of an environment:**
1. It creates the ACM certificate and **waits** (up to 2 h) for its validation CNAME. Add the record from `terraform output dns_records_to_create` in Vercel DNS while it waits.
2. ECS services need an image. Either push a first image and set `image_tag` to it, or set `api.desired_count`/`worker.desired_count` to 0 until the first deploy.

## 5. Dependencies between applies

```mermaid
flowchart LR
  B[bootstrap<br/>state + OIDC + tf roles] --> E[environment apply]
  E -->|outputs dns_records_to_create| D[Vercel DNS records]
  D -->|ACM validates| E
  E -->|secret containers exist| S[operator: put-secret-value<br/>app + database-url]
  S --> DB[psql task: create ziyarati_app role]
  DB --> CI[deploy-aws.yml: image → migrate → services]
```

## 6. Tests (`terraform test`, mocked AWS)

| Suite | Asserts |
|---|---|
| `modules/network` | only the ALB accepts 0.0.0.0/0; RDS/Redis reachable by SG reference only; no subnet auto-assigns public IPs; subnet layout; /16 validation |
| `modules/rds` | not public; encrypted with the env CMK; RDS-managed master password; deletion protection, final snapshot, 14-day PITR; Multi-AZ; `rds.force_ssl=1`, `log_parameter_max_length=0`, explicit `max_connections` |
| `modules/elasticache` | Valkey; TLS + at-rest encryption; Multi-AZ failover with 2 nodes, none with 1; `noeviction`; plan-time-known replication group id |
| `modules/s3-uploads` | Block Public Access ×4; BucketOwnerEnforced; SSE-KMS with env key; versioning; no CORS by default |
| `modules/ecs` | secrets only via `valueFrom` (never plain env); migrate gets no Redis secret; no public IPs; read-only root FS; circuit breaker + rollback; worker command; **no wildcard IAM actions**; ECS Exec ⇒ writable root |
| `modules/network` (T15) | interface endpoints are off by default; the plan list (Secrets Manager, KMS, ECR api+dkr, Logs, SQS, SES, STS) when on; private DNS; reachable from API/worker security groups only; endpoint policy pins the account; service list is an allow-list |
| `modules/org-guardrails/policies` | provider-free: each SCP ≤ 5,120 characters (and ≤ ~85 % of it); every statement is a Deny with a Sid; region deny exempts only global services; the us-east-1 exception cannot carry a payload; the plan T14(b) action list; backup copy denied until a vault is approved; invalid regions / empty exemptions rejected |
| `modules/org-guardrails` | three SCPs attached once per target; attachments multiply over targets; refuses when SERVICE_CONTROL_POLICY is not enabled; empty or malformed targets rejected |
| `modules/platform` | whole-environment plan; budget = `220 / 240`; fixed env overrides tfvars; `WORKER_ROLE` worker-only; no DR copy until D-1; **budget precondition rejects `api.max_count=10`**; DR module appears when a region is set; trailing-slash origin rejected |

The platform suite caught one real defect before any account existed: alarm `for_each` keys were derived from an apply-time attribute, which would have failed the first real `terraform plan`.

**Behaviour of the SCPs** is proven separately: `node --test infra/scripts/tests/scp-semantics.test.cjs` renders the documents (`terraform console`, read-only, no provider) and evaluates concrete API requests against them — an unapproved region, the us-east-1 exception, replication, multi-region keys, backup copy, the audit-guard exemption and its look-alike-ARN trap. It runs in the `static` CI job.

**What mocked tests cannot prove:** IAM policy *semantics*, service quotas, ACM/SES verification, real connectivity. Those are runtime checks in Ziyarati-back/infra/runbooks/railway-to-aws-migration.md (Part B) §Verification.

## Production release gate

`compliance/production-gate.yaml` lists the evidence for a production release (legal approval, DPAs, SCCs, SCPs applied, restore drill, incident runbook; technical items are proven by CI). `node infra/scripts/production-gate.cjs validate` runs on pull requests and pushes; `enforce` runs in the `preview`/`apply` jobs here and in `deploy-aws.yml` before a production deploy (not before a rollback). `enforce` blocks on technical items and manifest integrity. The seven legal and document items are **open** and deferred: reported on every run, never blocking. See `compliance/README.md`.
