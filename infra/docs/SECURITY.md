# Security architecture (I, §14–16, §30, §35, §47)

## 1. Phased controls

| Phase 1 — mandatory | Phase 2 — hardening (month 4+) | Phase 3 — maturity |
|---|---|---|
| Separate staging/prod accounts; SSO (Identity Center), no IAM users | SCPs: deny region outside allow-list, deny CloudTrail/GuardDuty disable, deny leaving the org | Delegated security account (log archive) |
| GitHub OIDC deploy roles, no static keys | Secrets rotation (JWT refresh secret, Redis AUTH) | IAM auth for RDS/ElastiCache |
| ECS task roles, least privilege per role (API ≠ worker) | Security Hub FSBP + AWS Config | Macie on the uploads bucket |
| KMS CMK per env: RDS, S3, ElastiCache, logs, secrets, SNS/SQS | GuardDuty ECS Runtime + S3 Malware Protection | Pen test against the AWS stack |
| Secrets Manager injection; nothing in image/git | CloudTrail S3 data events on uploads (write + read) | Split app DB roles: migrator (DDL) vs runtime (DML) |
| CloudTrail multi-region, log validation, KMS | VPC Flow Logs (REJECT) | Backup Vault Lock (compliance mode) |
| GuardDuty; IAM Access Analyzer (external) | WAF Bot Control if abuse observed | — |
| WAF on ALB (managed rules → COUNT then BLOCK) | ALB mTLS or a Vercel shared secret for REST origin lock | — |
| TLS everywhere: ALB TLS1.2+/1.3, `rds.force_ssl=1`, `rediss://`, S3 TLS-only policy | — | — |
| Data tier without internet route; SGs chained by reference | — | — |
| ECR scan on push, immutable tags | Inspector enhanced scanning | — |

## 2. IAM design

| Principal | Allowed | Explicitly not |
|---|---|---|
| **ECS execution role** (per env) | pull from this env's ECR repo; write its log groups; `secretsmanager:GetSecretValue` on the 3 env secrets; `kms:Decrypt` on the env key | anything at runtime |
| **API task role** | `s3:PutObject/GetObject/DeleteObject` on `<bucket>/*` (keys are `<tenantId>/<docType>/<uuid>.<ext>`, not under an `uploads/` prefix), `s3:ListBucket` on the bucket (for correct 404 semantics); `kms:GenerateDataKey/Decrypt` on the env key via S3 only (`kms:ViaService`); `ses:SendEmail` on the identity + config set (`EMAIL_SYNC` fallback) | SQS, secrets (injected by the execution role) |
| **Worker task role** | same S3 + SES; `sqs:ReceiveMessage/DeleteMessage/GetQueueAttributes/ChangeMessageVisibility` on the SES feedback queue | — |
| **Migrate task role** | none (DB via URL) | — |
| **GitHub deploy role** (app) | ECR push to 1 repo; `ecs:RegisterTaskDefinition`, `UpdateService`, `RunTask`, `Describe*` on this env's cluster; `iam:PassRole` for the 3 task/exec roles only | infra changes |
| **GitHub terraform-plan role** | `ReadOnlyAccess` + state bucket **read-only** (plans run `-lock=false`), explicit **deny** on object/log content reads. Trust: `refs/heads/master` of this repo only (pull requests get offline checks, never the role; F-36) | apply |
| **GitHub terraform-apply role** | admin within the env account, **only from the `infra-<env>` GitHub Environment with required reviewers** | cross-account |
| Humans | Identity Center permission sets: `ReadOnly`, `Operator` (ECS exec, RDS describe, logs), `Admin` (break-glass, MFA) | long-lived keys |

The trust policies pin `token.actions.githubusercontent.com:sub` to `repo:muhamedhalim/Ziyarati-back:environment:<env>`, so a PR from a fork or a different branch can't assume a role.

## 3. Secrets

| Secret (Secrets Manager) | Keys | Written by | In TF state? |
|---|---|---|---|
| `zt/<env>/database-url` | plain string `postgresql://ziyarati_app:<url-encoded>@<rds-endpoint>:5432/ziyarati`. **No `sslmode=` parameter:** node-pg lets connection-string params override the explicit `ssl` object, which would drop the RDS CA the app supplies from `DB_SSL_CA` | operator, after creating the app role (MIGRATION §2) | **No** |
| `zt/<env>/redis-url` | `rediss://:<token>@<primary>:6379/0` | Terraform | **Yes**: the AUTH token must be passed to ElastiCache. Mitigation: state bucket is KMS-encrypted, versioned, TLS-only and readable only by the terraform roles |
| `zt/<env>/app` | JSON: `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `CREDENTIALS_ENCRYPTION_KEY`, `METRICS_TOKEN`, `OPENAI_API_KEY`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `TAP_LIVE_SECRET_KEY` (production) / `TAP_TEST_SECRET_KEY` (staging) — only the active environment's key, `EMAIL_UNSUBSCRIBE_SECRET`, … | operator (`aws secretsmanager put-secret-value`) | **No** (TF creates the container only) |
| RDS master | RDS-managed (`manage_master_user_password`) | AWS | **No** |

- ECS resolves `secretArn:KEY::` at task start. A **missing key fails the task start**. That's intentional: fail-closed, and consistent with the app's own fail-fast.
- `CREDENTIALS_ENCRYPTION_KEY` **must be copied from Railway, not regenerated**. A new value makes every stored tenant provider credential undecryptable.
- Never in: git, image (`.dockerignore` excludes `.env*`), frontend, TF variables committed to git, CloudWatch (see §6).

## 4. WAF (§16)

Attached to the ALB. The traffic mix decides the rules:
- **REST** arrives from **Vercel egress IPs**, with the client IP in `X-Forwarded-For` (Vercel overwrites client-supplied XFF).
- **WebSocket and webhooks** arrive from real client/provider IPs.

| Pri | Rule | Scope | Mode (launch → after 14 days clean) | Why |
|---|---|---|---|---|
| 0 | Allow-list: `GET/POST /api/v1/whatsapp/webhooks/*`, `POST /api/v1/payments/webhooks/*` | — | label + **skip managed rules** | Meta/Tap payloads (large JSON, free text) trip SQLi/XSS/size signatures; they're HMAC/secret-verified in-app instead |
| 1 | `AWSManagedRulesAmazonIpReputationList` | all | COUNT → BLOCK | known-bad sources |
| 2 | `AWSManagedRulesKnownBadInputsRuleSet` | non-webhook | **BLOCK** | Log4j/SSRF-pattern/host-header exploits; very low FP |
| 3 | `AWSManagedRulesCommonRuleSet` | non-webhook | COUNT → BLOCK, with **`SizeRestrictions_BODY` permanently COUNT** | the ALB inspects only 8 KB of body, so this rule would block every upload (10 MB) and long AI prompts. Body size is enforced by the app (multer 10 MB / guest 5 MB) |
| 4 | Rate: **auth** `/api/v1/auth/*` | forwarded IP (XFF, fallback MATCH) | 100 / 5 min → BLOCK | credential stuffing; the app also has per-account lockout |
| 5 | Rate: **public booking + guest AI** `/api/v1/public/*`, `/socket.io/*` | forwarded IP / source IP | 300 / 5 min | anonymous, costs money (AI) |
| 6 | Rate: global | forwarded IP | 3000 / 5 min | backstop, far above normal use |
| 7 | Rate: webhooks | source IP | 3000 / 5 min | Meta bursts; per-provider IP |

- **Rate rules never key on the socket source IP for REST.** That would put all users behind a handful of Vercel IPs into one bucket.
- **Limitation:** someone calling the ALB directly can spoof XFF to *spread* their own counts. That enables evasion, not harm to others. Origin-lock (Vercel → ALB shared secret) is Phase 2.
- **Logging:** WAF logs to `aws-waf-logs-zt-<env>` keep **only BLOCK/COUNT** events, redact the `authorization` and `cookie` headers, and are retained 30 days.
- **Fail-open:** if WAF has an issue the ALB keeps serving. WAF doesn't replace in-app throttling.

## 5. Multi-tenant isolation (§15)

Infrastructure is **pooled** (shared DB, bucket, Redis). The isolation boundary is the application, and the audit confirmed it's in place: `TenantContextService` (AsyncLocalStorage per request), `TenantContextInterceptor`, `ActiveTenantGuard`, tenant-scoped repositories, and `tenant_id` FKs (43 schema guards boot-checked).

| Surface | Current control | Residual risk | Action |
|---|---|---|---|
| DB rows | tenant-scoped queries, FKs, schema-guard catalog | 15 tenant columns lacked FKs (P0.7; migrations written) | apply the P0.7 migrations before or at cutover |
| S3 objects | server-built `<tenantId>/` prefix + `assertKeyBelongsToTenant` on every read/delete; presigned GET 5 min | a leaked presigned URL is bearer access for ≤5 min | keep TTL short; don't log presigned URLs |
| Redis keys | BullMQ payloads carry `tenantId`; `TenantContextRunner` + `WorkerAuthorizationService` re-authorize jobs | Redis AUTH token = read of all tenants' queued payloads | private subnets + TLS + AUTH; token only in Secrets Manager |
| Cache keys | analytics cache keyed by tenant | — | — |
| Logs | request id, tenant id; `failedReason` may include addresses (F-9) | a CloudWatch reader sees cross-tenant data | log access = `Operator` set only; 30-day retention |
| Metrics | no tenant labels (cardinality) | — | tenant usage from DB tables (`ai_execution_metrics`, usage) |
| Backups | whole-DB snapshots | restore = all tenants | restore only into the prod account; no prod data in staging |
| Admin/support access | super-admin RBAC, platform-admin audit | — | human AWS access via SSO + CloudTrail |
| Staging | **separate account + separate registrable domain** | prod cookies to staging hosts if under the same parent domain | see ARCHITECTURE §2.3 |

## 6. Data privacy (§35)

- **Encryption at rest:** RDS, snapshots, S3, ElastiCache, CloudWatch Logs, SQS and Secrets Manager all use the env CMK. ALB/CloudTrail log buckets use SSE-S3 (the ALB log delivery requirement) or KMS.
- **In transit:** TLS end to end, including Postgres (verify-full against the RDS CA) and Redis (`rediss`).
- **Logs:**
  - `TYPEORM_LOGGING=true` is refused in production by the app.
  - RDS logs have `log_parameter_max_length=0`.
  - ALB access logs may contain query strings (e.g. search terms): private bucket, 30-day expiry.
  - WAF logs redact cookies/authorization.
  - AI prompts are not logged by the platform.
- **Retention:**
  - CloudWatch 30 days (prod), 14 (staging); ALB/WAF logs 30 days; CloudTrail 365 days.
  - S3 noncurrent versions 30 days.
  - RDS PITR 14 days.
  - **Clinical record retention is a legal decision** (KSA MoH/PDPL). No lifecycle expiry on current objects until it's defined.
- **Residency (decision D-1, blocking):** `me-central-1` is outside KSA, as is Railway today. Confirm with counsel before go-live that hosting health data in the UAE, and (if enabled) DR copies in the selected DR region, meets PDPL/sector rules. Re-evaluate when the KSA region is GA. This is not legal advice. The boundary, its controls and the open decisions are in `DATA-RESIDENCY.md`, `AWS-SECURITY.md` and `Ziyarati-back/infra/docs/DATA-RESIDENCY.md (Part E)`; the release gate is `compliance/production-gate.yaml`.
- **Deletion:** there is no tenant-delete code path today (P0.7). Offboarding needs a defined runbook: DB rows + `s3 rm --recursive s3://…/<tenantId>/` + versions + backups age out after 14 days.

## 7. Security cost vs risk (§30)

| Control | Security value | Ops value | Cost | Phase | Trigger if deferred |
|---|---|---|---|---|---|
| CloudTrail | forensic record of every AWS API call | change history | ~$1–3 | 1 | — |
| GuardDuty | detects leaked keys, crypto-mining, recon | low noise | $5–25 | 1 | — |
| KMS CMK | key policy + decrypt audit, crypto-shred | — | ~$1 + requests | 1 | — |
| WAF | blocks exploit traffic before compute | rate limits | $12–20 | 1 | — |
| Security Hub + Config | continuous misconfiguration detection | compliance evidence | $20–40 | 2 | month 4 / questionnaire |
| GuardDuty Malware (S3) | malicious guest uploads | — | $5–20 | 2 | guest uploads in production |
| Macie | PII discovery in S3 | — | $$ per GB scanned | 3 | data classification requirement |
| Shield Advanced | DDoS cost protection + DRT | — | $3,000 | ✗ | sustained L7 DDoS |

## 8. Pre-completion verification checklist (§47)

Items marked **[TF-test]** are asserted by `terraform test` (mocked provider; see TERRAFORM.md). Items marked **[runtime]** can only be proven against a real account, and they are **not yet proven**.

- [ ] No AWS credentials in git: `git grep -nE "AKIA[0-9A-Z]{16}|aws_secret_access_key"` → none **[done in this change]**
- [ ] No secrets in Docker image: `.dockerignore` excludes `.env*`; image contains no `.env` **[runtime: `docker run --rm img ls -a /app`]**
- [ ] RDS `publicly_accessible=false`, data subnets without IGW route **[TF-test]**
- [ ] Redis only in data subnets, SG from app SGs only **[TF-test]**
- [ ] S3 BPA ×4, BucketOwnerEnforced, TLS-only policy **[TF-test]**
- [ ] No `0.0.0.0/0` ingress except ALB 80/443 **[TF-test]**
- [ ] TLS: ALB 443 policy TLS1.3/1.2; 80 → redirect; `rds.force_ssl=1`; Redis transit encryption **[TF-test]**
- [ ] IAM least privilege: no `*` actions on task roles **[TF-test]**
- [ ] Tenant isolation preserved: no app code path changed except the provider adapters **[this change]**
- [ ] Logs free of PHI: sample 1 h of prod logs after cutover **[runtime]**
- [ ] Webhook signatures verified: Meta HMAC, Tap HMAC, SES via IAM/SQS **[code]**
- [ ] Payment webhooks idempotent: event-id dedupe + UNIQUE **[code]**; REL-002/005 still open **[payments gate]**
- [ ] SES credentials not exposed: none exist (task role) **[code]**
