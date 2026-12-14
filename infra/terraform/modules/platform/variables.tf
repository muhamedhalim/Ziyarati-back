variable "environment" {
  description = "staging | production"
  type        = string

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production (dev runs locally with docker-compose)."
  }
}

variable "approved_regions" {
  description = <<-EOT
    The ONLY regions this stack may be deployed to. No default on purpose: a region
    is added here after the hosting-location decision is approved in writing
    (infra/docs/SECURITY.md §6, decision D-1). An empty list blocks every plan.
  EOT
  type        = list(string)
}

variable "aws_region" {
  description = "Primary region. Must be a member of approved_regions; changing it on an existing state recreates the stack, so a region move is a NEW state (section 22 of the residency plan), never an in-place edit."
  type        = string

  validation {
    condition     = contains(var.approved_regions, var.aws_region)
    error_message = "aws_region is not in approved_regions. No region is approved until the hosting location is signed off in writing; do not add one without that decision."
  }
}

variable "availability_zone_ids" {
  description = "AZ IDs for subnets, e.g. [\"mec1-az1\",\"mec1-az2\",\"mec1-az3\"]"
  type        = list(string)
}

variable "vpc_cidr" {
  description = "VPC /16 (distinct per env so they can ever be peered)"
  type        = string
}

variable "nat_gateway_count" {
  description = "1 in both environments today (production since 2026-10-16, owner-accepted)"
  type        = number
}

variable "nat_route_mode" {
  description = "spread (default) or first. See modules/network: P1-1 adds NATs with first, then switches to spread."
  type        = string
  default     = "spread"
}

# ── Naming / DNS ─────────────────────────────────────────────────────────────
variable "domain" {
  description = "Registrable domain of the env (production: ziyaratech.com; staging: a DIFFERENT registrable domain — ARCHITECTURE §2.3)"
  type        = string
}

variable "api_subdomain" {
  description = "API host label → <api_subdomain>.<domain>"
  type        = string
  default     = "api"
}

variable "email_domain" {
  description = "SES sending domain"
  type        = string
}

variable "cookie_domain" {
  description = <<-EOT
    COOKIE_DOMAIN, e.g. ziyaratech.com — scopes ALL THREE staff cookies (access, refresh, csrf)
    to the parent domain, shared by www. and api. so a WebSocket on a sibling host carries the
    auth cookie. Same-origin-proxy topology only. "" leaves them host-only (direct API routing:
    set csrf_cookie_domain instead). NO leading dot: the API's env validation (Joi hostname())
    rejects ".ziyaratech.com" and the task would fail to boot; browsers treat both forms alike.
  EOT
  type        = string

  validation {
    condition     = !startswith(var.cookie_domain, ".")
    error_message = "cookie_domain must not start with a dot (the API rejects \".example.com\" at boot); use \"example.com\" — browsers scope it to subdomains either way."
  }
}

variable "csrf_cookie_domain" {
  description = <<-EOT
    CSRF_COOKIE_DOMAIN — scopes ONLY the readable csrf_token / session-hint cookie to the parent
    domain, leaving the access and refresh cookies host-only on the API host. This is the cookie
    layout for direct API routing (residency plan P9): the app host can read the hint, but the
    page-serving tier is never sent a bearer credential. Use with cookie_domain = "". "" = unset
    (the csrf cookie follows cookie_domain). No leading dot.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = !startswith(var.csrf_cookie_domain, ".")
    error_message = "csrf_cookie_domain must not start with a dot; use \"example.com\"."
  }
}

variable "frontend_origins" {
  description = "Exact browser origins (no trailing slash) — REST CORS and the Socket.IO origin check"
  type        = list(string)

  validation {
    condition     = alltrue([for o in var.frontend_origins : can(regex("^https://[^/]+$", o))])
    error_message = "frontend_origins must be https://host with no path or trailing slash."
  }
}

variable "app_url" {
  description = "Base URL for links inside emails (APP_URL) — unset in Railway caused dead links (2026-09 incident)"
  type        = string
}

# ── Application image & runtime ──────────────────────────────────────────────
variable "image_tag" {
  description = "Image tag registered by Terraform; CI replaces it per deploy"
  type        = string
}

variable "cpu_architecture" {
  type    = string
  default = "X86_64"
}

variable "container_port" {
  type    = number
  default = 3000
}

variable "api" {
  description = "API sizing: cpu (units), memory (MiB), desired/min/max count, CPU target %"
  type = object({
    cpu           = number
    memory        = number
    desired_count = number
    min_count     = number
    max_count     = number
    cpu_target    = number
  })
}

variable "worker" {
  description = "Worker sizing"
  type = object({
    cpu           = number
    memory        = number
    desired_count = number
    min_count     = number
    max_count     = number
    cpu_target    = number
  })
}

variable "worker_role" {
  description = "WORKER_ROLE for the worker service (all | critical); dispatch split is Phase 2"
  type        = string
  default     = "all"
}

variable "api_db_pool_max" {
  description = "API_DB_POOL_MAX per API task (k6: demand <= 5 at 100 it/s)"
  type        = number
  default     = 10
}

variable "worker_db_pool_max" {
  description = "WORKER_DB_POOL_MAX per worker task"
  type        = number
  default     = 10
}

variable "app_environment" {
  description = "Non-secret app config (EMAIL_FROM, AUTH_REGISTER_OWNER_ENDPOINT_CEILING, AI flags, ...). Fixed keys in platform/main.tf win."
  type        = map(string)
  default     = {}
}

variable "api_app_secret_keys" {
  description = "Keys of zt/<env>/app injected into the API"
  type        = list(string)
}

variable "worker_app_secret_keys" {
  description = "Keys of zt/<env>/app injected into the worker"
  type        = list(string)
}

variable "migrate_app_secret_keys" {
  description = "Keys of zt/<env>/app injected into the migrate task"
  type        = list(string)
}

# ── Data tier ────────────────────────────────────────────────────────────────
variable "db" {
  description = "RDS settings"
  type = object({
    engine_major_version     = string
    instance_class           = string
    multi_az                 = bool
    max_connections          = number
    allocated_storage_gb     = number
    max_allocated_storage_gb = number
    backup_retention_days    = number
    # Phase switch. false = trial phase: automated backups OFF (RDS retention 0,
    # no AWS Backup plan) while backup_retention_days is kept for re-enable.
    backup_enabled    = optional(bool, true)
    apply_immediately = optional(bool, false) # true = apply RDS class/retention changes now, not in the maintenance window
  })
}

variable "redis" {
  description = "ElastiCache settings"
  type = object({
    node_type               = string
    num_cache_clusters      = number
    snapshot_retention_days = number
  })
}

variable "uploads_cors_allowed_origins" {
  type    = list(string)
  default = []
}

# ── Edge ─────────────────────────────────────────────────────────────────────
variable "waf_mode" {
  description = "count (first 14 days) | block"
  type        = string
  default     = "count"
}

variable "waf_rate_rules_block" {
  description = "With waf_mode = block, also enforce the WAF rate rules (false = rate rules stay COUNT)."
  type        = bool
  default     = true
}

variable "edge_proxy_token" {
  description = "RL-01/RL-02: shared secret between the Vercel proxy, the WAF and the API (EDGE_PROXY_TOKEN). From TF_VAR_edge_proxy_token, sourced from Secrets Manager. null = header-blind WAF (pre-RL-02)."
  type        = string
  default     = null
  sensitive   = true
}

variable "api_requests_per_target_per_min" {
  description = "RL-03: ALBRequestCountPerTarget scaling target per API task per minute; null (default) = CPU scaling only. If enabled, ~1200 sits under the measured ~50-100 req/s per-core knee for a 0.5 vCPU task."
  type        = number
  default     = null
}

variable "waf_rate_limits" {
  description = "Requests per 5 min"
  type = object({
    auth      = number
    public    = number
    socketio  = number
    global    = number
    source_ip = number
  })
  default = {
    auth      = 100
    public    = 300
    socketio  = 600
    global    = 3000
    source_ip = 50000
  }
}

# ── Email ────────────────────────────────────────────────────────────────────
variable "dmarc_rua" {
  description = "DMARC aggregate report mailbox"
  type        = string
}

variable "ses_tls_policy" {
  type    = string
  default = "REQUIRE"
}

# ── Operations ───────────────────────────────────────────────────────────────
variable "alert_emails" {
  description = "Alarm / budget recipients"
  type        = list(string)
}

variable "monthly_budget_usd" {
  description = "AWS Budgets monthly limit"
  type        = number
}

variable "enable_account_baseline" {
  description = "CloudTrail/GuardDuty/Access Analyzer/Budgets (once per account)"
  type        = bool
  default     = true
}

variable "worker_health_requires_200" {
  description = "P3-02: worker container health check needs a real 200 from /healthz. Default false; set true only after the image with the /healthz route is the running one."
  type        = bool
  default     = false
}

# P1-3 (specs/023): roll an API deployment back when the 5xx-rate or unhealthy-target alarm fires
# during the rollout. The two alarms are created even with minimal_alarms (staging), and the monitoring
# module refuses at plan time to name an alarm it does not create. Off until rehearsed on staging.
variable "enable_ecs_deployment_alarms" {
  description = "Attach critical-api-5xx-rate and warning-alb-unhealthy-targets to the API deployment (rollback = true)."
  type        = bool
  default     = false
}

variable "create_ecs_deployment_alarms" {
  description = "Create the two deployment-protection alarms WITHOUT attaching them (first apply of a rehearsal), so the apply that attaches them never references an alarm that does not exist yet."
  type        = bool
  default     = false
}

variable "email_all_alarm_states" {
  description = "Alert-noise policy rollback switch (specs/023): true = every alarm mails on ALARM and OK again. Default false."
  type        = bool
  default     = false
}

variable "backup_restore_testing_schedule" {
  description = "When the monthly restore test runs (AWS Backup cron, UTC). A staging rehearsal sets a time an hour ahead."
  type        = string
  default     = "cron(0 5 1 * ? *)"
}

variable "minimal_alarms" {
  description = "On-demand environments (staging): create no operational metric alarms (billed per month, and a stopped stack reads as breaching). Default false."
  type        = bool
  default     = false
}

variable "enable_security_event_rules" {
  description = "EventBridge tamper/destructive-call rules. They are ACCOUNT-wide; in a shared account only one stack should own them (production does), so staging sets false."
  type        = bool
  default     = true
}

variable "ecr_repository_name" {
  description = "ECR repository for the backend image. The default is the production name; a second environment in the SAME account (staging) must use its own so the two never share images."
  type        = string
  default     = "ziyaratech/backend"
}

variable "api_container_health_check" {
  description = "T-305: ECS container health check on the API task (liveness only). Default false; see modules/ecs."
  type        = bool
  default     = false
}

variable "restrict_api_version_purge" {
  description = "P2-05: take s3:DeleteObjectVersion / ListBucketVersions away from the API task role (the worker keeps them). Default false; flip only after infra/docs/STORAGE-PURGE-ROLLOUT.md is satisfied."
  type        = bool
  default     = false
}

variable "enable_backup_freshness_alarm" {
  description = "P2-01: alarm when AWS Backup completes no job for 26 hours. Default off until `aws cloudwatch list-metrics --namespace AWS/Backup --metric-name NumberOfBackupJobsCompleted` confirms the metric exists in this account."
  type        = bool
  default     = false
}

variable "enable_security_log_alarms" {
  description = "Root-login / IAM-change / console-without-MFA alarms via a management-only CloudTrail trail -> CloudWatch Logs in the platform region (no resources outside the platform region). See modules/account-baseline/security-log-alarms.tf for cost and coverage limits. Default off until approved."
  type        = bool
  default     = false
}

variable "legacy_admin_user_name" {
  description = "IAM user whose long-lived key is being retired (ziyarati-terraform). When set, any API call by it raises an alarm. Leave empty until the cutover to the MFA-gated operator role (bootstrap runbook iam-admin-user-hardening.md)."
  type        = string
  default     = ""
}

variable "protected_bucket_names" {
  description = "Extra S3 bucket names (for example the Terraform state bucket) whose policy, ACL, Block Public Access, lifecycle or replication changes raise the log-bucket-policy-change alarm, in addition to the CloudTrail bucket."
  type        = list(string)
  default     = []
}

variable "enable_external_health_check" {
  type    = bool
  default = true
}

variable "external_health_check_regions" {
  description = "Route 53 checker locations (>= 3, or empty for the AWS default of all). See modules/monitoring."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.external_health_check_regions) == 0 || length(var.external_health_check_regions) >= 3
    error_message = "Route 53 needs at least 3 health-checker regions, or an empty list for the AWS default."
  }
}

variable "approved_dr_destinations" {
  description = "Regions a backup copy may leave the primary region for. Empty until the DR scenario is approved in writing: a backup is patient data and a foreign copy is a cross-border transfer."
  type        = list(string)
  default     = []
}

variable "dr_backup_region" {
  description = "Decision D-1: region for daily cross-region RDS backup copies (\"\" = disabled)"
  type        = string
  default     = ""

  validation {
    condition     = var.dr_backup_region == "" || var.dr_backup_region != var.aws_region
    error_message = "dr_backup_region must differ from aws_region: a same-region copy gives no protection against a regional loss (use \"\" to disable)."
  }

  validation {
    condition     = var.dr_backup_region == "" || contains(var.approved_dr_destinations, var.dr_backup_region)
    error_message = "dr_backup_region is not in approved_dr_destinations. A backup copy is a transfer of patient data; approve the destination in writing first."
  }
}

variable "enable_air_gapped_backup" {
  description = "P0-3: copy every AWS Backup recovery point into a logically air-gapped vault in the primary Region (no data leaves the Region)."
  type        = bool
  default     = false
}

variable "log_retention_days" {
  description = "CloudWatch retention for the app, WAF, RDS and ElastiCache log groups. SIA-21: production keeps 90 days for investigations."
  type        = number
  default     = 30
}

variable "alb_access_log_retention_days" {
  description = "SIA-21: days the ALB access logs (S3) are kept. They hold query strings, so keep this bounded."
  type        = number
  default     = 30

  validation {
    condition     = var.alb_access_log_retention_days >= 1 && var.alb_access_log_retention_days <= 400
    error_message = "alb_access_log_retention_days must be 1..400."
  }
}

variable "deletion_protection" {
  description = "RDS + ALB deletion protection"
  type        = bool
  default     = true
}

variable "kms_deletion_window_days" {
  type    = number
  default = 30
}

variable "secret_recovery_window_days" {
  type    = number
  default = 30
}

variable "enable_execute_command" {
  type    = bool
  default = false
}

variable "db_runtime_role_enabled" {
  description = "SIA-10: api + worker read DATABASE_URL from <prefix>/database-url-runtime (ziyarati_runtime, no DDL). Set true only after infra/runbooks/db-runtime-role.md steps 1-3; the migrate task always keeps the owner URL."
  type        = bool
  default     = false
}

variable "readonly_root_filesystem" {
  type    = bool
  default = true
}

variable "allow_worker_egress_any_port" {
  type    = bool
  default = false
}

# ── CI ───────────────────────────────────────────────────────────────────────
variable "github_oidc_provider_arn" {
  description = "From bootstrap/ output"
  type        = string
}

variable "github_repository" {
  description = "owner/repo allowed to deploy"
  type        = string
}

variable "github_environment" {
  description = "GitHub Environment allowed to deploy (staging | production)"
  type        = string
}

variable "tags" {
  description = "Extra tags (Project/Environment/ManagedBy come from provider default_tags)"
  type        = map(string)
  default     = {}
}

variable "enable_interface_endpoints" {
  description = "Residency plan T15: PrivateLink interface endpoints (Secrets Manager, KMS, ECR api+dkr, CloudWatch Logs, SQS, SES, STS) so the tasks' AWS API calls stay off the NAT path. Billed per endpoint per AZ-hour (infra/docs/COST-MODEL.md). Default false = current behaviour."
  type        = bool
  default     = false
}

variable "enable_log_data_protection" {
  description = "Residency plan T16: attach a CloudWatch Logs data-protection policy (mask e-mail, Saudi mobile / national ID patterns, JWTs, pre-signed signatures) to every log group this stack owns. A backstop behind application-side scrubbing. Needs logs:PutDataProtectionPolicy on the apply role; set false only if that is refused and record why."
  type        = bool
  default     = true
}

variable "enable_db_access" {
  description = "Human DB access: an SSM-only bastion (no inbound, no public IP) in an app subnet, one extra RDS ingress rule from it, and an empty Secrets Manager container for the read-only credential. Default false = nothing created."
  type        = bool
  default     = false
}

variable "db_access_operator_arns" {
  description = "IAM user/role ARNs allowed to read the human read-only DB credential (used only when enable_db_access is true)."
  type        = list(string)
  default     = []
}

variable "enable_predeploy_recovery_point" {
  description = "P2-08: give the CI deploy role the narrow permission to START (never delete) an AWS Backup recovery point before a migration. Also set the PREDEPLOY_* repository variables to use it. Default off."
  type        = bool
  default     = false
}

variable "enable_last_good_sha_parameter" {
  description = "P4-04c: give the CI deploy role ssm:PutParameter on the single last-good-sha parameter. Also set the LAST_GOOD_SHA_PARAM repository variable. Default off."
  type        = bool
  default     = false
}

variable "enable_malware_scan" {
  description = "F-51 / R2-5: scan new uploads with GuardDuty Malware Protection for S3 (tags each object with its verdict). Default false; see infra/runbooks/malware-scan.md."
  type        = bool
  default     = false
}

variable "enable_field_encryption_key" {
  description = "F-20: create the dedicated KMS key for patient-identifier envelope encryption and grant the API/worker task roles use of it. Default false."
  type        = bool
  default     = false
}

variable "waf_rate_rules_block_only" {
  description = "T-201: staged rate-rule enforcement. null = all rate rules follow waf_rate_rules_block. A list of rule names = only those block (see modules/waf)."
  type        = list(string)
  default     = null
}

variable "dmarc_policy" {
  description = "F-40: DMARC policy published in the SES DNS record output (none, quarantine, reject). See modules/ses."
  type        = string
  default     = "none"
}

variable "dmarc_pct" {
  description = "F-40: DMARC pct while ramping a quarantine/reject policy."
  type        = number
  default     = 100
}

variable "enable_queue_emf_alarms" {
  description = "P1-3 / A6: alarm on the queue backlog metrics the worker emits (EMF). Safe before the image is live (missing data does not breach)."
  type        = bool
  default     = false
}

variable "enable_synthetics_canary" {
  description = "P1-5 / A9: external Synthetics canary on the health and readiness endpoints (about USD 10/month)."
  type        = bool
  default     = false
}

variable "enable_uploads_backup" {
  description = "P2-4 / BDR-04: back up the patient-uploads bucket with AWS Backup (daily, same retention as the database)."
  type        = bool
  default     = false
}

variable "enable_backup_restore_testing" {
  description = "P2-4 / BDR-02: monthly AWS Backup restore test of the latest RDS recovery point."
  type        = bool
  default     = false
}

# P1-4 (specs/023): data checks on each restore test (modules/backup/restore-validation.tf and the
# restore-validator task in modules/ecs). Off until the owner approves the apply.
variable "enable_restore_validation" {
  description = "Run read-only data checks on the instance each monthly restore test creates and report them to AWS Backup."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_restore_validation || var.enable_backup_restore_testing
    error_message = "enable_restore_validation needs enable_backup_restore_testing = true."
  }
}

variable "restore_validation_max_data_age_hours" {
  description = "Fail when the restored copy's newest appointment/user row is older than this many hours. 0 = off (pre-launch). After launch: 192 (7-day selection window + a day)."
  type        = number
  default     = 0
}

variable "enable_detection_services" {
  description = "P2-8 / SEC-05: scoped Config recorder, Security Hub and Inspector ECR (recurring cost, estimate USD 10-25/month)."
  type        = bool
  default     = false
}

variable "enable_aws_backup_plan" {
  description = "P3-3 / MON-09: the AWS Backup vault and daily plan. Turn off for an on-demand environment (staging) whose database is stopped most of the time: a backup job against a stopped instance FAILS every night. The vault and plan stay (a locked vault cannot simply be deleted); only the database selection is removed. RDS automated backups and PITR (db.backup_retention_days) stay on."
  type        = bool
  default     = true
}

variable "enable_cost_allocation_tags" {
  description = "P3-1 / COST-01: activate Project/Environment/Component cost-allocation tags (free; enable from one root per account)."
  type        = bool
  default     = false
}

variable "enable_paging" {
  description = "SIA-03: paging SNS topic for critical-*/sec-* alarms and GuardDuty >= 7"
  type        = bool
  default     = false
}

variable "paging_endpoints" {
  description = "SIA-03: paging subscriptions ({ protocol, endpoint }); pass with TF_VAR_paging_endpoints, never committed"
  type = list(object({
    protocol = string
    endpoint = string
  }))
  default   = []
  sensitive = true
}

variable "enable_runtime_monitoring" {
  description = "SIA-18: GuardDuty Runtime Monitoring (ECS Fargate managed agent)"
  type        = bool
  default     = false
}

variable "waf_extended_rule_groups" {
  description = "SIA-13: SQLi, Linux/POSIX, anonymous-IP groups + manual block IP set + webhook monitor (Count)"
  type        = bool
  default     = false
}

variable "waf_extended_rule_groups_block" {
  description = "SIA-13: enforce the SQLi and Linux groups (after 14 days of clean Count logs)"
  type        = bool
  default     = false
}

variable "waf_anonymous_ip_block" {
  description = "SIA-13: the AnonymousIPList rule (VPN, Tor, proxies) blocks in block mode; HostingProviderIPList always stays Count"
  type        = bool
  default     = false
}

variable "waf_bot_control" {
  description = "SIA-13: Bot Control common (paid) on auth and public paths, Count only"
  type        = bool
  default     = false
}

variable "enable_data_subnet_nacl" {
  description = "SIA-14: custom NACL on the data subnets"
  type        = bool
  default     = false
}

variable "enable_dns_firewall" {
  description = "SIA-14: Route 53 Resolver DNS Firewall with AWS managed threat lists"
  type        = bool
  default     = false
}

variable "dns_firewall_action" {
  description = "SIA-14: ALERT or BLOCK for the managed threat lists"
  type        = string
  default     = "ALERT"

  validation {
    condition     = contains(["ALERT", "BLOCK"], var.dns_firewall_action)
    error_message = "dns_firewall_action must be ALERT or BLOCK."
  }
}
