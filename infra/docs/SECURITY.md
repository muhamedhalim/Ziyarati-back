# AWS security controls

This document covers the infrastructure-side controls of the ZiyaraTech platform on AWS: accounts and guardrails, IAM, secrets, WAF, isolation, the data boundary, detection, and what is proven. Application-level security (authentication, RBAC, CSRF, tenant isolation in code, encryption of fields) is in [../../docs/SECURITY.md](../../docs/SECURITY.md).

Section numbers are stable because Terraform cites them:
- §2: `modules/ecs/iam.tf`
- §3: `modules/secrets/main.tf`
- §4: `modules/waf/main.tf`
- §5: staging tfvars
- §6: decision D-1 in the production and staging tfvars, `modules/platform/variables.tf` and `modules/s3-uploads/main.tf`

**Status labels for infrastructure facts** (see [../../docs/README.md](../../docs/README.md#verification-labels)):
- **TF-defined [VERIFIED]**: read from `infra/terraform` at `cfaa1ffe` on 2026-12-19.
- **Deployed [NOT VERIFIED]**: no AWS call was made for this document. The newest recorded apply is in [APPLY-LOG.md](APPLY-LOG.md), last row 2026-11-24.
- **Runtime-verified**: only where a dated record exists, and that record is cited.
- **[PLANNED]**: written but not applied, or design only.

## 1. Control overview

| Area | Control | State |
|---|---|---|
| Account | One AWS account holds production **and** the on-demand staging stack (owner decision 2026-11-10; `environments/staging/terraform.tfvars`). | TF-defined |
| Organisation | Three SCPs (region boundary, data-copy guard, audit guard) in `modules/org-guardrails` / `environments/org-guardrails` | **[PLANNED]**: written and tested, **not applied** (module header; `infra/runbooks/org-guardrails-rollout.md`) |
| Region | `approved_regions = ["eu-central-1"]`. Plans fail closed for any other region (`modules/platform/variables.tf`, `infra/scripts/region-gate.sh`). | TF-defined |
| Encryption | Per-environment CMK `alias/<name>-data` for RDS, S3, ElastiCache, logs, secrets and SNS/SQS. A separate CMK `alias/<name>-patient-identifiers` for application field encryption (`modules/kms`). A DR key exists only when a DR region is set. | TF-defined |
| Transport | ALB TLS 1.2/1.3, with port 80 redirecting; `rds.force_ssl`; Valkey `transit_encryption_mode = "required"`; S3 TLS-only policy | TF-defined |
| Edge | WAF on the ALB (§4); the `EDGE_PROXY_TOKEN` shared secret between Vercel and the API | TF-defined; block mode applied 2026-11-24 |
| Detection | CloudTrail (two trails), GuardDuty with runtime monitoring, Security Hub (Foundational standard), AWS Config, Inspector (ECR), IAM Access Analyzer, VPC flow logs, Route 53 DNS Firewall (`ALERT`), security log alarms (§7) | TF-defined (`enable_detection_services`, `enable_runtime_monitoring`) |
| Malware | GuardDuty Malware Protection for S3 on the uploads bucket. The app uses a file only when it is clean (`MALWARE_SCAN_MODE=require-clean`). | TF-defined (`enable_malware_scan`) |
| Backups | AWS Backup with an air-gapped vault option, restore testing and freshness alarms. The cross-region copy is off (`dr_backup_region = ""`). | TF-defined; see [ARCHITECTURE.md §9](ARCHITECTURE.md#9-backup-and-recovery-tf-defined-restore-results-not-verified) |

## 2. IAM design [TF-defined]

No task role has `*` actions (`modules/ecs/iam.tf`). There are no IAM users for people and no static keys.

| Principal | Allowed | Explicitly not |
|---|---|---|
| ECS execution role | Pull from this environment's ECR repository, write its log groups, `secretsmanager:GetSecretValue` on the environment's app secrets, `kms:Decrypt` | Anything at runtime |
| Ops execution role | The same, for the break-glass `psql` task only. It is separate so that the app deploy role can never create a task definition that injects the RDS master password. | Use by the app services |
| API task role | S3 object read/write on the uploads bucket (keys `<tenantId>/…`), `kms:GenerateDataKey`/`Decrypt`, `ses:SendEmail`, logs, ECS Exec only when enabled | Permanent version purge (worker only, when `restrict_api_version_purge = true`) |
| Worker task role | The same, plus `s3:DeleteObjectVersion` / `ListBucketVersions` for patient erasure, plus SQS receive/delete on the SES feedback queue | — |
| Migrate task role | Nothing; it reaches the database through `DATABASE_URL` | — |
| GitHub deploy role (`modules/github-deploy`) | ECR push to one repository; register task definitions, update services and run tasks on this environment's cluster; `iam:PassRole` for its task roles; Inspector read for the image-scan gate | Infrastructure changes |
| Terraform plan role (`bootstrap`) | `ReadOnlyAccess`, the state bucket read-only, an explicit deny on reading object and log content, and the one managed secret the plan needs | Writes |
| Terraform apply role (`bootstrap`) | Administration within the account, only through the reviewed `terraform.yml` apply path | — |
| Operator role (`bootstrap`) | Human operator sessions with MFA (`infra/scripts/operator-session.*`), with guardrail policy | Long-lived keys |

Every GitHub OIDC trust is pinned to `repo:<owner>/<repo>:environment:<env>`. A pull request from a fork or another branch cannot assume a role. The trust is set by `var.github_repository` and `var.github_environment`.

## 3. Secrets [TF-defined]

Terraform creates the secret containers (`modules/secrets`). The values are written outside Terraform with `aws secretsmanager put-secret-value`, so they never enter state or git. The one exception is the Valkey AUTH token.

| Secret | Contents | Written by | In Terraform state |
|---|---|---|---|
| `zt/<env>/database-url` | Connection URL of the schema-owner role. No `sslmode` parameter, because it would override the CA the app supplies. | Operator | No |
| `zt/<env>/database-url-runtime` | URL of the `ziyarati_runtime` role, which has no DDL rights. It is used by the API and worker only when `db_runtime_role_enabled = true` (default `false`). | Operator | No |
| `zt/<env>/redis-url` | `rediss://` URL with the AUTH token | Terraform | **Yes**. ElastiCache needs the token. Mitigation: the state bucket is KMS-encrypted, versioned, TLS-only and readable only by the Terraform roles. |
| `zt/<env>/app` | JSON of the app secrets listed in `app_secret_keys` (production tfvars). ECS injects each key as `"<arn>:<KEY>::"`. | Operator | No |
| RDS master | RDS-managed (`manage_master_user_password`) | AWS | No |

- A missing key fails the task at start. This is intentional: it fails closed.
- `CREDENTIALS_ENCRYPTION_KEY` is never regenerated in place. Rotate it with `npm run credentials:reencrypt` and the `_PREVIOUS` key.
- Rotation runbooks: `infra/runbooks/secret-rotation.md`, `valkey-token-rotation.md`.

## 4. WAF [TF-defined; block applied 2026-11-24 per APPLY-LOG]

The web ACL is attached to the ALB (`modules/waf`). The traffic mix decides the rules:
- REST arrives from Vercel egress, with the client address in `X-Forwarded-For`.
- WebSocket traffic and webhooks arrive from real client and provider addresses.

| Rule | Scope | Production mode |
|---|---|---|
| Webhook allow path (`/api/v1/whatsapp/webhooks/*`, `/api/v1/payments/webhooks/*`, …) | Skips managed rules, because provider payloads trip SQLi/XSS/size signatures. These requests are verified in the app (HMAC). | — |
| `aws-ip-reputation`, `aws-known-bad-inputs`, `aws-common` (with `SizeRestrictions_BODY` kept at COUNT, because the ALB inspects only 8 KB) | Non-webhook | BLOCK (`waf_mode = "block"`) |
| `aws-sqli`, `aws-linux` (multipart/form-data scoped out after a false positive on 2026-11-24) | Non-webhook | BLOCK (`waf_extended_rule_groups_block`) |
| `aws-anonymous-ip` | All | Anonymous-proxy list BLOCK; hosting-provider list COUNT |
| `aws-bot-control` | — | Off (`waf_bot_control = false`; paid add-on) |
| `rate-auth` (100 per 5 min), `rate-public` (300), `rate-socketio` (600), `rate-global-forwarded` (3000) | Forwarded client IP | **BLOCK** (`waf_rate_rules_block_only`) |
| `rate-auth-source-ip`, `rate-public-source-ip`, `rate-source-ip-flood`, `rate-webhook-monitor` | Socket source IP | COUNT |

- REST rate rules never key on the socket source IP. That would put every user behind a few Vercel addresses into one bucket.
- The ALB runs X-Forwarded-For in `append` mode, and the app trusts one hop (`TRUST_PROXY_HOPS=1`) only together with `EDGE_PROXY_TOKEN`.
- **Logging.** WAF logs (`aws-waf-logs-<name>`) keep BLOCK/COUNT events only, with the `authorization` and `cookie` headers redacted.
- **Alarms.** `warning-waf-*` alarms watch the rate rules, and `waf-webhook-flood` watches webhook abuse.
- **Fail-open.** WAF fails open: if it has an issue, the ALB keeps serving, and the in-app throttles still apply.

The history of the block decisions is in the production tfvars comments and in [../../docs/RATE-LIMITING-DOS-AUDIT.md](../../docs/RATE-LIMITING-DOS-AUDIT.md).

## 5. Multi-tenant isolation and staging

The infrastructure is **pooled**: one database, one bucket and one Valkey for all clinics. The isolation boundary is the application ([../../docs/SECURITY.md §4](../../docs/SECURITY.md#4-tenant-isolation)). Database row-level security is not implemented.

| Surface | Control | Residual risk |
|---|---|---|
| Database rows | Tenant-predicated queries, composite tenant foreign keys, schema guards | A query bug is not caught by the database (no RLS) |
| S3 objects | The server builds the `<tenantId>/` prefix and checks it on every read and delete; presigned GET URLs are short-lived | A leaked presigned URL works until it expires |
| Valkey | Jobs carry `tenantId` and are re-authorized in the worker; private subnets, TLS, AUTH | The AUTH token gives read access to every clinic's queued payloads |
| Logs | Application scrubbing plus the CloudWatch Logs data-protection policy (`modules/log-protection`) | A CloudWatch reader sees operational data across clinics |
| Backups | Whole-database snapshots | A restore restores every clinic; restore only into production |

**Staging** uses **synthetic data only**. Never restore production data into it. It shares the AWS account with production, but has its own VPC, cluster, database and secrets (`zt-staging-*`). It lives on a subdomain of the production domain, so production cookies scoped to the parent domain reach staging hosts. The mitigations are:
- staging cookies are host-only;
- test in a browser profile that is not signed in to production;
- `staging-isolation.spec.ts` pins both rules.

## 6. Data privacy, region and data boundary (decision D-1)

**Region (D-1).**
- The owner confirmed eu-central-1 as the single hosting region on 2026-10-08, and for staging on 2026-11-10.
- Every plan for another region fails closed.
- **Whether hosting health data outside KSA meets PDPL and sector rules is a legal question that remains open.** Analysis and transfer conditions: [DATA-RESIDENCY.md](DATA-RESIDENCY.md).
- A DR copy region is a separate approval: [DR-REGION-DESIGN.md](DR-REGION-DESIGN.md).

**Encryption.**
- At rest: RDS and its snapshots, S3, ElastiCache, CloudWatch Logs, SQS and Secrets Manager use the environment CMK. National-id fields are additionally field-encrypted in the app under the patient-identifiers key.
- In transit: TLS end to end, including Postgres (verify-full against the RDS CA) and Valkey (`rediss://`).

**Logs.**
- The app refuses `TYPEORM_LOGGING=true` in production.
- RDS uses `log_parameter_max_length = 0`.
- WAF logs redact cookies and the authorization header.
- AI prompts are not logged.
- The CloudWatch Logs data-protection policy masks e-mail addresses, Saudi mobile numbers, national-id patterns, JWTs and presigned signatures.

**Retention** [TF-defined]:

| Data | Retention |
|---|---|
| Application log groups | 30 days (`log_retention_days` default) |
| CloudTrail | 365 days |
| RDS point-in-time recovery and AWS Backup | 35 days |
| Valkey snapshots | 7 days |
| Application data (by policy) | [RETENTION-POLICY.md](RETENTION-POLICY.md) |

**Clinical-record retention is a legal decision.** The uploads bucket has no expiry on current objects until that decision is made (`modules/s3-uploads/main.tf`).

**Deletion and off-boarding.**
- `npm run tenant:offboard` and the data-subject erasure in `data-governance` delete rows and S3 objects. The worker holds the version-purge permission (§2).
- Backups age out on their retention schedule.

## 7. Detection and alerting [TF-defined]

`modules/account-baseline` creates:
- a CloudTrail organisation-style trail with log-file validation, KMS and S3 data events on uploads, plus a security trail feeding CloudWatch metric filters (the `sec-*` alarms);
- GuardDuty with ECS runtime monitoring; findings of severity 7 or more page;
- Security Hub with the AWS Foundational standard;
- AWS Config;
- Inspector enhanced scanning for ECR;
- IAM Access Analyzer;
- account-level S3 public-access block, EBS encryption by default, and the IAM password policy.

EventBridge security rules mail on changes to KMS, the trail, the backup vault, RDS deletion or deletion protection, S3 bucket policy, secret deletion and security-group ingress.

Network detection: VPC flow logs (REJECT, plus ACCEPT on the data subnets), a data-subnet network ACL, and a DNS Firewall for tunnelling, DGA and managed threat lists, in `ALERT` mode (`modules/network/defense_in_depth.tf`).

Alert routing (email severity, the paging topic) is described in [ARCHITECTURE.md §10](ARCHITECTURE.md#10-monitoring-and-alerting).

## 8. Control map (where each boundary control lives)

| Control | Module or file | Test |
|---|---|---|
| Region allow-list; region must be a member | `modules/platform/variables.tf`, environment `variables.tf` | `platform.tftest.hcl` |
| Backup copy only to approved destinations | `platform` `approved_dr_destinations` | `platform.tftest.hcl` |
| No region literals and no replication, multi-region, CloudFront or Bedrock constructs in source | `infra/scripts/region-gate.sh` | CI `static` |
| Single-region KMS keys | `modules/kms`, `modules/backup` | `kms.tftest.hcl`, `backup.tftest.hcl` |
| S3: public access blocked, TLS-only, CMK, versioning, replication denied | `modules/s3-uploads` | `s3.tftest.hcl` |
| RDS: CMK, not public, TLS forced | `modules/rds` | `rds.tftest.hcl` |
| Valkey: transit and at-rest encryption, Multi-AZ failover, no global datastore | `modules/elasticache` | `elasticache.tftest.hcl` |
| Secrets: no replicas | `modules/secrets` | `secrets.tftest.hcl` |
| Organisation SCPs [PLANNED] | `modules/org-guardrails` | `policies.tftest.hcl`, `org-guardrails.tftest.hcl`, `scp-semantics.test.cjs` |
| CloudWatch Logs data protection | `modules/log-protection` | module tests |
| AWS API calls over PrivateLink instead of NAT (**off**: `enable_interface_endpoints = false`) | `modules/network/interface_endpoints.tf` | `network.tftest.hcl` |
| Least-privilege task roles (API ≠ worker) | `modules/ecs/iam.tf` | `ecs.tftest.hcl` |
| Production release gate | `compliance/production-gate.yaml`, `infra/scripts/production-gate.cjs` | `production-gate.test.cjs` |
| Destructive-plan guard | `infra/scripts/tf-plan-guard.cjs` | its tests; see [APPLY-LOG.md](APPLY-LOG.md) |

## 9. Not proven, or open

| Item | State |
|---|---|
| SCPs applied to the organisation | Not applied |
| Break-glass role with MFA | Runbook item, not provisioned |
| External penetration test | Scope drafted, not approved (`archive/PENTEST-SCOPE-2026-11.md`) |
| `enable_ses` toggle (residency plan T19) | Not implemented; the SES module is always created |
| Default tags `DataClass` / `Residency` (T18) | Partial: `DataClassification` and `Region` are present |
| Task start under SCPs, a real RDS PITR restore, SES sending under the endpoint policy | Provable only in a real account. Restore testing is defined (`enable_backup_restore_testing`); its results are not recorded here. |
| Live state equals Terraform | Use the nightly drift job (`terraform.yml`) and a reviewed `terraform plan`. This document does not assert it. |
