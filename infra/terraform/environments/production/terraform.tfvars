# ZiyaraTech — PRODUCTION (Phase 1). No secrets in this file: secret values
# live in Secrets Manager (zt/production/*). account_id comes from
# TF_VAR_account_id. Sizing rationale: infra/docs/ARCHITECTURE.md.

# Regions this environment may be deployed to. EMPTY ON PURPOSE: no hosting
# location is approved yet (infra/docs/SECURITY.md §6, decision D-1). With an
# empty list every plan fails closed (modules/platform variable validation and
# infra/scripts/region-gate.sh). Add a region ONLY after the hosting-location
# decision is approved in writing; aws_region below must then be a member.
approved_regions = ["eu-central-1"] # D-1 confirmed by the owner in chat, 2026-10-08

aws_region            = "eu-central-1"
availability_zone_ids = ["euc1-az1", "euc1-az2", "euc1-az3"]
vpc_cidr              = "10.20.0.0/16"
nat_gateway_count     = 1 # 2026-10-16: was 2 (owner-approved cost cut; one-AZ egress SPOF accepted)
# 2026-12-14 owner decision (specs/023): exactly ONE NAT gateway; variables.tf refuses any other count.

domain = "ziyaratech.com"
# Every browser origin that opens a socket or sends credentialed requests: the marketing/dashboard site
# AND the patient marketplace (book.), whose AI widget dials wss://api.ziyaratech.com directly.
frontend_origins = ["https://www.ziyaratech.com", "https://ziyaratech.com", "https://book.ziyaratech.com"]
app_url          = "https://www.ziyaratech.com"

# First apply: a tag already pushed to ECR (see DEPLOYMENT.md §2).
image_tag = "bootstrap"

# 0.5 vCPU = half a Node core (~110 req/s per task at the k6 per-core rate, SCALING-ROADMAP).
# Measured 2026-10-08..14 (AWS-COST-FORENSICS.md F-2): CPU avg 0.66%, memory max 266 MB, peak 4.6 req/s.
# Was 1024/2048. Autoscaling (60% CPU target, max 6) still scales out; min_count stays 2 for AZ resilience.
api = {
  cpu           = 512
  memory        = 1024
  desired_count = 2
  min_count     = 2
  max_count     = 6
  cpu_target    = 60
}

# Kept at 512/1024 (the live value). Avg CPU 3%, but 5-min peaks hit 64-74% of 0.5 vCPU several times a
# week (2026-10-12..16), which would saturate 0.25 vCPU; the saving was only ~$8.5/mo. Revisit 256/1024
# once job volume is characterised. Memory max 281 MB of 1024 MB; the OOM-kill alarm is at 85%.
worker = {
  cpu           = 512
  memory        = 1024
  desired_count = 1
  min_count     = 1 # 2026-12-14 owner decision (specs/023): stays 1; 2 was verified safe (REPORT P1-2), not adopted
  max_count     = 3
  cpu_target    = 70
}

# Budget: 6×2×(10+2) + 3×2×(10+1) + 10 = 220 <= 0.8 × 300 = 240 (checked at plan)
api_db_pool_max    = 10
worker_db_pool_max = 10

db = {
  engine_major_version = "17"          # must be >= the Railway major (MIGRATION.md M0)
  instance_class       = "db.t3.small" # TRIAL-PHASE cost cut 2026-10-16 (was db.t3.medium live; db.t4g.medium was proposed, never applied). 2 vCPU burstable / 2 GB.
  # 2026-10-08 note said t4g.medium was not orderable here; DescribeOrderableDBInstanceOptions (PostgreSQL 17.9, gp3, Multi-AZ,
  # eu-central-1a/b/c) lists it on 2026-10-15. The modify call fails fast, before any change, if the account still cannot order it.
  multi_az                 = false # OWNER DECISION 2026-11-16 (V-1): Multi-AZ postponed, accepted risk, matches live Single-AZ. Was true since P1-7 / REL-01 (2026-11-14, about +USD 30/month, one AZ is a single point of failure). To enable later: set true in its own reviewed change.
  max_connections          = 300
  allocated_storage_gb     = 50
  max_allocated_storage_gb = 200
  backup_retention_days    = 35    # PITR window AND AWS Backup vault retention (was 14; 35 per AWS-RDS-DATABASE-STRATEGY-2026-10-30.md, ~$0 at 21 MB)
  backup_enabled           = true  # re-enabled 2026-10-16: retention = backup_retention_days; trial phase over
  apply_immediately        = false # was true for the 2026-10-16 changes (applied); keep false
}

redis = {
  node_type               = "cache.t4g.micro" # was cache.t4g.small; memory 2.7% max, engine CPU 1.4% (AWS-COST-FORENSICS.md F-4)
  num_cache_clusters      = 2                 # primary + replica, Multi-AZ failover
  snapshot_retention_days = 7
}

# RL-02 — owner-approved 2026-10-22: switch to "block" only AFTER the edge
# token is live (RL-01) and the edge-aware rules have run a few days in "count"
# with acceptable counts (see docs/RATE-LIMITING-DOS-AUDIT.md G.9 step 5).
# Already in place for block mode: NoUserAgent_HEADER pinned to COUNT, and
# /api/v1/integrations/* exempt from ip-reputation.
# P0.6 (2026-10-31): flip APPLIED (waf_mode = "block" below; the managed groups block, verified live 2026-11-12). 7-day Logs Insights review
# (docs/security-compliance/assessment/P0-6-WAF-OBSERVATION.md) found the only
# counted traffic was scanner noise; no real route, webhook or clinic hit.
# Rollback = set back to "count". rate-source-ip-flood stays COUNT while the
# edge token is unset (module logic); SizeRestrictions_BODY stays COUNT.
waf_mode = "block"
# 2026-11-24 (owner: enforce now, no 14-day wait). Evidence: zero CountedRequests on every rate rule in 7 days.
# Only the rules keyed per REAL client block: the forwarded-IP rules (X-Forwarded-For set by the Vercel proxy)
# and Socket.IO (browsers connect directly). rate-auth-source-ip and rate-source-ip-flood key on the SOURCE
# address, which for REST is Vercel's shared egress: they stay COUNT until edge_proof >= 95 % (Vercel sends
# EDGE_PROXY_TOKEN; measured 0 % on 2026-11-24). Then the WAF becomes edge-aware (WAF_EDGE_TOKEN_FROM_SECRET)
# and those two join this list. Rollback: waf_rate_rules_block = false (all COUNT) or shorten the list.
waf_rate_rules_block      = true
waf_rate_rules_block_only = ["rate-auth", "rate-public", "rate-socketio", "rate-global-forwarded"]
dmarc_rua                 = "dmarc@ziyaratech.com"

# R3-3 / F-23 release safety. api_container_health_check is APPLIED (live task definition has the health check,
# verified 2026-11-12). The two flags after it were still PENDING an apply on 2026-11-12 (no last-good-SHA parameter
# existed yet); they only grant the CI deploy role narrow permissions.
# GitHub repository variables PREDEPLOY_* and LAST_GOOD_SHA_PARAM are the owner's step
# (infra/runbooks/phase3-operator-steps.md section 1). enable_malware_scan stays false
# until infra/runbooks/malware-scan.md is followed.
api_container_health_check      = true
enable_predeploy_recovery_point = true
enable_last_good_sha_parameter  = true

# R1-6 / F-04 (APPLIED: the root-usage and IAM-change alarms fired on 2026-11-11): second management-only trail -> CloudWatch Logs ->
# root-usage, IAM-change, console-login-failure and unauthorized-call alarms. Read
# infra/runbooks/security-log-alarms.md and the plan before applying; do the live IAM test afterwards.
enable_security_log_alarms = true

# Stage 6 IAM hardening (2026-11-16): bucket NAMES whose policy / lifecycle / replication changes alarm (the
# CloudTrail bucket is always included). The legacy key alarm stays empty until the owner has cut over to the
# MFA operator role and deactivated the key (runbooks/iam-admin-user-hardening.md): set it to
# "ziyarati-terraform" in that same change, otherwise it fires on every workstation call.
protect_state_bucket   = true # = zt-production-tfstate-<account_id>, built from TF_VAR_account_id
legacy_admin_user_name = ""

# 2026-11-11 owner-requested: GuardDuty malware scan on the uploads bucket (R2-5) and the KMS key
# that wraps identifier data keys (R2-3). Application switches (MALWARE_SCAN_MODE,
# FIELD_ENCRYPTION_MODE) are separate, later steps; see the two runbooks.
enable_malware_scan         = true
enable_field_encryption_key = true

# Non-secret application config. Fixed platform keys (NODE_ENV, DB_SSL_CA,
# STORAGE_PROVIDER, S3_BUCKET, SES_CONFIGURATION_SET, ...) are set by the platform module.
app_environment = {
  EMAIL_FROM                           = "no-reply@ziyaratech.com"
  EMAIL_FROM_NAME                      = "ZiyaraTech"
  EMAIL_ENABLED                        = "true"
  PAYMENT_PROVIDER                     = "tap"
  MIGRATIONS_ON_BOOT                   = "false" # P1-8 / CICD-03 (2026-11-14): the deploy migrate task owns schema changes (verified by the 2026-11-12 deploy). A from-scratch rebuild must run ecs-deploy.sh right after apply.
  AUTH_REGISTER_OWNER_ENDPOINT_CEILING = "60"    # RL-07: owner-approved 2026-10-22 (was 1000); 1 sign-up in 14 days
  # RL-07 FLIP — owner-approved 5/h per client; uncomment ONLY after RL-01 is
  # live (before that, browser sign-ups share Vercel's egress addresses).
  # AUTH_REGISTER_OWNER_MAX_PER_CLIENT = "5"
  DEFAULT_LOCALE           = "ar"
  ENABLE_API_DOCS          = "false"
  ENABLE_INTEGRATION_DOCS  = "false"
  PLATFORM_API_LOG_ENABLED = "false"

  # F-37 / R2-9 retention schedule. PROPOSED durations for operational records only (no clinical or
  # financial records); counsel confirms them before RETENTION_SWEEP_APPLY is ever set. While that
  # flag is unset the weekly worker sweep only REPORTS what it would remove (a dry run), so applying
  # this block deletes nothing. Procedure: infra/runbooks/retention-schedule.md.
  RETENTION_EMAIL_LOGS_DAYS                       = "365"
  RETENTION_WHATSAPP_WEBHOOKS_DAYS                = "90"
  RETENTION_SCHEDULED_NOTIFICATION_VARIABLES_DAYS = "90"
  RETENTION_AI_TRANSCRIPTS_DAYS                   = "365"

  # P0.9 (2026-10-31, PROPOSED, not applied): pin the AI privacy flags to the
  # values the code already defaults to, so a missing variable can never loosen
  # them. AI_DATA_RESIDENCY_ENABLED is deliberately NOT pinned - owner decision (G-D).
  AI_MINIMIZER_ENABLED = "true"
  AI_VISION_ENABLED    = "false"

  # R2-5 / F-51: refuse files whose GuardDuty verdict is not NO_THREATS_FOUND (pending, failed, unsupported
  # and infected all answer 404). Rollback: set "off" and redeploy. infra/runbooks/malware-scan.md.
  MALWARE_SCAN_MODE = "require-clean"

  # R2-3 / F-20: encrypt staff (and new customer) identifiers before they reach the database.
  # infra/runbooks/field-encryption-rollout.md. Rollback: decrypt-all first, then "off".
  FIELD_ENCRYPTION_MODE       = "on"
  FIELD_ENCRYPTION_KMS_KEY_ID = "alias/zt-production-patient-identifiers"

  # SIA-17: CSRF tokens must be bound to the session (the code default since SIA-17; pinned so the
  # intent is visible here). "true" is refused by env validation in production.
  CSRF_ALLOW_LEGACY_TOKEN = "false"

  # MFA rollout (approved policy). NOT ENFORCED while these are commented out.
  # Uncomment ONLY after infra/runbooks/mfa-rollout.md preconditions 1-5 are verified, then
  # Review the plan first - a bare ECS target also pulls in RDS and Tap changes (see the runbook).
  # Tier 1 (super admin, platform staff, clinic owner/manager/branch manager): MFA_ENFORCE_FROM.
  # Tier 2 (doctors, nurses, anyone with clinical-records access): MFA_ENFORCE_CLINICAL_FROM.
  # Removing the line and re-applying is the rollback. ISO 8601, UTC.
  # MFA_ENFORCE_FROM = "2026-11-08T00:00:00Z"
  # Step-up code for money-moving platform actions (refunds, payout approval, billing mode).
  # Enable AFTER the frontend with MfaStepUpDialog is live and every super admin is enrolled.
  # MFA_STEP_UP_ENABLED = "true"

  # Tap — production boots only with the credentials below (env.validation.ts fails closed).
  # Follow the checklist in infra/runbooks/tap-payments-rollout.md §5 before the first deploy.
  # The two flags stay "false" until their own rollout step (runbook §5 steps 6 and 8).
  TAP_ENV                      = "live"
  TAP_WEBHOOK_URL              = "https://api.ziyaratech.com/api/v1/payments/webhooks/tap"
  TAP_RECURRING_ENABLED        = "false"
  TAP_BOOKING_PAYMENTS_ENABLED = "false"
  # PHASE 8 FLIP: the dashboard "Merchant ID" (an identifier, not a secret) — runbook §5 step 3:
  # TAP_MERCHANT_ID = "<numeric id>"
}

# Every key MUST exist in the zt/production/app JSON secret. Values are generated for production and
# live ONLY in Secrets Manager: never copy them to or from a workstation .env (SIA-01). Rotation:
# infra/runbooks/secret-rotation.md (JWT_* hard rotation without _PREVIOUS; CREDENTIALS_ENCRYPTION_KEY
# through CREDENTIALS_ENCRYPTION_KEY_PREVIOUS + re-encryption, or stored tenant credentials become unreadable).
app_secret_keys = [
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "CREDENTIALS_ENCRYPTION_KEY",
  "METRICS_TOKEN",
  "OPENAI_API_KEY",
  "META_APP_ID",
  "META_APP_SECRET",
  "META_EMBEDDED_SIGNUP_CONFIG_ID",
  "META_WEBHOOK_VERIFY_TOKEN",
  "EMAIL_UNSUBSCRIBE_SECRET",
  # RL-01 FLIP — done 2026-11-03: the key now exists in zt/production/app (a listed
  # key that is absent stops every task from starting). Until Vercel sends the
  # header, the API ignores it.
  "EDGE_PROXY_TOKEN",
  # PHASE 8 FLIP — add ONLY after `aws secretsmanager put-secret-value` has stored the key in
  # zt/production/app; a key listed here but absent from the JSON stops every ECS task from
  # starting. Production carries the LIVE key only (never TAP_TEST_SECRET_KEY).
  "TAP_LIVE_SECRET_KEY",
  "TAP_MERCHANT_ID",
  # Branch map location picker (docs/BRANCH-MAP-LOCATION.md). Private Geoapify geocoding
  # key, stored in zt/production/app on 2026-11-05 (value never in git/state). The key is
  # restricted in the Geoapify dashboard to the NAT gateway EIP. Deploy ORDER: the key must
  # already be in the JSON (it is) before this list ships, or every task fails to start.
  "GEOAPIFY_API_KEY",
  # R2-3: HMAC key for the identifier blind index. Added to zt/production/app on 2026-11-11 (random 32 bytes,
  # value never in git/state). Required by FIELD_ENCRYPTION_MODE=on; boot refuses mode on without it.
  "FIELD_BLIND_INDEX_KEY",
]

# Owner decision 2026-11-11: alerts go to this one confirmed mailbox. alerts@ziyaratech.com was removed: ziyaratech.com
# has no MX record, so its subscription could never be confirmed. Add a second address only once it is reachable.
# 2026-11-14 (P1-1): Dev@ziyaratech.com added at the owner's request. It stays PendingConfirmation until ziyaratech.com
# has an MX record (or the address is moved to a mailbox that can receive mail); check with: nslookup -type=mx ziyaratech.com
alert_emails       = ["mohamedhalemm40@gmail.com", "Dev@ziyaratech.com"]
monthly_budget_usd = 450 # GROSS usage (credits excluded since 2026-10); was 650 incl. credits, which never alerted

# Decision D-1 — OPEN (DISASTER-RECOVERY.md). Do NOT fill this in without the
# residency sign-off: the copy moves encrypted patient data out of eu-central-1.
# Empty = no cross-region copy (region loss => unbounded RPO, accepted only if
# recorded in writing). Must differ from aws_region.
dr_backup_region = ""

# P0-3 / BDR-01 (infra audit 2026-11-13): a logically air-gapped vault in eu-central-1. Every daily
# recovery point is also copied there, outside the reach of the production vault and of any admin
# credential. Data stays in the account and the Region, so this needs no residency sign-off.
enable_air_gapped_backup = true

# Route 53 health-check probe locations (audit P3-1). The default is all ~15
# locations: ~1,800 probes/hour = ~95 % of ALB requests, which makes the ALB
# request/latency metrics unreadable. Three locations is the AWS minimum.
external_health_check_regions = ["eu-west-1", "us-east-1", "ap-southeast-1"]

enable_db_access              = true
db_access_operator_user_names = ["ziyarati-terraform"] # ARN built from TF_VAR_account_id

# P1-3 / P1-5 (2026-11-14). The queue backlog alarms are safe before the worker image that emits the metrics is live
# (missing data does not breach). The canary adds about USD 10/month.
enable_queue_emf_alarms  = true
enable_synthetics_canary = true

# P2-4 (2026-11-14): patient uploads in AWS Backup (BDR-04) and a monthly restore test of the latest RDS recovery point (BDR-02).
enable_uploads_backup         = true
enable_backup_restore_testing = true

# Infra readiness P0-6 (2026-12-14, specs/023): a backup that silently stops running must page. NOT live until the
# reviewed apply; prerequisite for that apply: list-metrics (above, in variables.tf) shows the RDS/primary-vault series.
enable_backup_freshness_alarm = true

# P3-1 / COST-01 (2026-11-14): free; lets Cost Explorer group by Project / Environment / Component (new usage only).
enable_cost_allocation_tags = true

# ── SIA (019 security & infrastructure audit, 2026-11-23) ────────────────────────────────────────
# Code-reviewed switches. NOTHING here is live until a reviewed, approved plan is applied
# (specs/019-security-infrastructure-audit/REMEDIATION-STATUS.md lists the order and checks).

# SIA-03: paging topic + EventBridge rule (critical-*/sec-* alarms, GuardDuty >= 7). Phone numbers or
# incident-tool URLs are personal/secret: pass them as TF_VAR_paging_endpoints, never in this file.
enable_paging = true

# SIA-12: Security Hub (FSBP), a scoped AWS Config recorder and Inspector for ECR. No AWS Organizations,
# no Trusted Advisor. Cost: tens of USD per month at this size.
enable_detection_services = true

# SIA-13: SQLi, Linux/POSIX and anonymous-IP managed groups, manual block IP set, webhook monitor.
# 2026-11-24 (owner: block now): SQLi + Linux BLOCK (zero matches in Count); the anonymous-proxy list BLOCKS,
# the hosting-provider list stays COUNT (all 36 matches in 24 h were hosting addresses, mostly scanners on the
# raw IP; partners and Vercel are hosting addresses too). Webhooks + /api/v1/integrations/ are scoped out.
# The webhook monitor rule is never a block. Rollback per group: set the flag back to false and apply.
waf_extended_rule_groups       = true
waf_extended_rule_groups_block = true
waf_anonymous_ip_block         = true
waf_bot_control                = false # paid add-on; enable after a cost decision (Count only)

# SIA-14: data-tier NACL (5432/6379 from app subnets only) + ACCEPT flow logs on the data subnets, and
# the Route 53 Resolver DNS Firewall in ALERT (tunnelling + DGA). BLOCK after reviewing the query log.
enable_data_subnet_nacl = true
enable_dns_firewall     = true
dns_firewall_action     = "ALERT"

# SIA-18: GuardDuty Runtime Monitoring with the managed ECS Fargate agent (non-essential sidecar).
enable_runtime_monitoring = true

# SIA-19 / P2-05: the API role loses s3:DeleteObjectVersion / ListBucketVersions; the worker purges.
# Code side proven by storage-purge.boundary.spec.ts. Run STORAGE-PURGE-ROLLOUT.md steps 3, 6 and 7
# around the apply (IAM simulation: API denied, worker allowed). Rollback: false + apply.
restrict_api_version_purge = true
