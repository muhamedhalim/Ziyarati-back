variable "account_id" {
  description = "Production AWS account id (CI: TF_VAR_account_id from a repository variable)"
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "environment" {
  type    = string
  default = "production"
}

variable "approved_regions" {
  description = "Regions this environment may deploy to. Empty until the hosting location is approved in writing."
  type        = list(string)
}

variable "aws_region" {
  type = string
}

variable "approved_dr_destinations" {
  description = "Regions a backup copy may be sent to. Empty until the DR scenario is approved in writing."
  type        = list(string)
  default     = []
}

variable "availability_zone_ids" {
  type = list(string)
}

variable "vpc_cidr" {
  type = string
}

variable "nat_gateway_count" {
  type = number

  # OWNER DECISION 2026-12-14 (specs/023): exactly one NAT gateway; every private app subnet leaves through it.
  # The single-AZ egress risk is accepted. Changing this needs a new written decision AND this check edited.
  validation {
    condition     = var.nat_gateway_count == 1
    error_message = "Production runs exactly one NAT gateway (owner decision 2026-12-14, specs/023). Record a new decision before changing it."
  }
}

# P1-1 (specs/023 REPORT §16): "first" while new NATs are added and partner allow-lists updated,
# then "spread" for one NAT per AZ. Owner decision; the default changes nothing at today's count of 1.
variable "nat_route_mode" {
  type    = string
  default = "spread"
}

variable "domain" {
  type = string
}

variable "direct_api_routing" {
  description = "Residency plan P9: the browser calls api.<domain> directly instead of through the Next.js /api rewrite. Switches the cookie layout (csrf hint shared across the domain, auth cookies host-only on the API host). Must match the frontend build (NEXT_PUBLIC_API_BASE_URL set + no /api rewrite). Default false = current same-origin-proxy topology."
  type        = bool
  default     = false
}

variable "enable_interface_endpoints" {
  description = "Residency plan T15: PrivateLink interface endpoints for the tasks' AWS API calls. Billed per AZ-hour; default false."
  type        = bool
  default     = false
}

variable "frontend_origins" {
  type = list(string)
}

variable "app_url" {
  type = string
}

variable "image_tag" {
  description = "Must exist in ECR before the first apply (or set api/worker desired_count = 0)"
  type        = string
}

variable "api" {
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
  type = object({
    cpu           = number
    memory        = number
    desired_count = number
    min_count     = number
    max_count     = number
    cpu_target    = number
  })
}

variable "api_db_pool_max" {
  type = number
}

variable "worker_db_pool_max" {
  type = number
}

variable "app_environment" {
  type = map(string)
}

variable "app_secret_keys" {
  description = "Keys that MUST exist in the zt/production/app secret JSON (a missing key blocks task start)"
  type        = list(string)
}

variable "db" {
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
  type = object({
    node_type               = string
    num_cache_clusters      = number
    snapshot_retention_days = number
  })
}

variable "waf_mode" {
  type = string
}

# RL-01/RL-02: from TF_VAR_edge_proxy_token, read from the EDGE_PROXY_TOKEN key
# of zt/production/app at plan time. Never put the value in tfvars. null keeps
# the WAF header-blind (pre-RL-02 behaviour) until the token exists.
variable "edge_proxy_token" {
  type      = string
  default   = null
  sensitive = true
}

variable "dmarc_rua" {
  type = string
}

variable "alert_emails" {
  type = list(string)
}

variable "monthly_budget_usd" {
  type = number
}

variable "enable_air_gapped_backup" {
  description = "P0-3 / BDR-01: copy recovery points into a logically air-gapped vault in the primary Region"
  type        = bool
  default     = false
}

variable "dr_backup_region" {
  description = "Decision D-1: the ONE DR Region (owner decision 2026-12-14: exactly one). Empty until the Region and the data-residency question are approved in writing (infra/docs/DR-REGION-DESIGN.md)."
  type        = string
  default     = ""

  validation {
    condition     = var.dr_backup_region == "" || (can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.dr_backup_region)) && var.dr_backup_region != var.aws_region)
    error_message = "dr_backup_region must be empty or ONE AWS Region code other than aws_region (a DR copy in the primary Region protects nothing)."
  }
}

variable "github_repository" {
  type    = string
  default = "muhamedhalim/Ziyarati-back"
}

variable "enable_log_data_protection" {
  description = "Residency plan T16: CloudWatch Logs data-protection policy on every log group (backstop behind application scrubbing)."
  type        = bool
  default     = true
}

variable "api_container_health_check" {
  description = "T-305 / F-23: ECS container health check on the API task (liveness only). Default false; flip after the plan is reviewed."
  type        = bool
  default     = false
}

variable "enable_predeploy_recovery_point" {
  description = "R3-3 / F-23: let the CI deploy role START (never delete) an AWS Backup recovery point before a migration. Set the PREDEPLOY_* repository variables to use it."
  type        = bool
  default     = false
}

variable "enable_last_good_sha_parameter" {
  description = "R3-3 / F-23: let the CI deploy role write the single last-good-sha SSM parameter (rollback pointer). Set LAST_GOOD_SHA_PARAM to use it."
  type        = bool
  default     = false
}

variable "enable_security_log_alarms" {
  description = "R1-6 / F-04: management-only CloudTrail trail -> CloudWatch Logs -> root/IAM/console alarms in the platform region. Default false; see infra/runbooks/security-log-alarms.md."
  type        = bool
  default     = false
}

variable "legacy_admin_user_name" {
  description = "IAM user whose long-lived key is being retired (ziyarati-terraform). When set, any API call by it raises an alarm. Leave empty until the cutover to the MFA-gated operator role (runbook iam-admin-user-hardening.md)."
  type        = string
  default     = ""
}

variable "protected_bucket_names" {
  description = "Extra S3 bucket names (for example the Terraform state bucket) whose policy, ACL, Block Public Access, lifecycle or replication changes raise the log-bucket-policy-change alarm, in addition to the CloudTrail bucket."
  type        = list(string)
  default     = []
}

variable "enable_malware_scan" {
  description = "R2-5 / F-51: GuardDuty Malware Protection for S3 on the uploads bucket. Default false; see infra/runbooks/malware-scan.md."
  type        = bool
  default     = false
}

variable "enable_field_encryption_key" {
  description = "R2-3 / F-20: create the KMS key that wraps the patient/staff identifier data keys. Default false; see infra/runbooks/field-encryption-rollout.md."
  type        = bool
  default     = false
}

variable "waf_rate_rules_block" {
  description = "With waf_mode = block, also enforce the rate rules. false keeps them COUNT."
  type        = bool
  default     = true
}

variable "external_health_check_regions" {
  description = "Route 53 health-checker locations (>= 3). Empty = AWS default (all ~15, ~1,800 probes/hour). Probes carry no data; they only GET the public /health path."
  type        = list(string)
  default     = []
}

variable "enable_db_access" {
  description = "SSM-only bastion + read-only credential container for human DB browsing (DBeaver). Default false."
  type        = bool
  default     = false
}

variable "db_access_operator_arns" {
  description = "IAM user/role ARNs allowed to read the human read-only DB credential. Required when enable_db_access is true."
  type        = list(string)
  default     = []
}

variable "db_access_operator_user_names" {
  description = "IAM user NAMES in this account allowed to read the human read-only DB credential. Turned into ARNs with var.account_id; combined with db_access_operator_arns."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for n in var.db_access_operator_user_names : can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", n))])
    error_message = "db_access_operator_user_names must be IAM user names, not ARNs."
  }
}

variable "protect_state_bucket" {
  description = "Add this environment's Terraform state bucket (zt-<environment>-tfstate-<account_id>) to protected_bucket_names without committing the account id."
  type        = bool
  default     = false
}

variable "waf_rate_rules_block_only" {
  description = "T-201: staged rate-rule enforcement (names of the rate rules that block; the rest stay COUNT). null = all follow waf_rate_rules_block."
  type        = list(string)
  default     = null
}

variable "dmarc_policy" {
  description = "F-40: DMARC policy (none, quarantine, reject). Stage it after reviewing aggregate reports."
  type        = string
  default     = "none"
}

variable "dmarc_pct" {
  description = "F-40: DMARC pct while ramping a quarantine/reject policy."
  type        = number
  default     = 100
}

variable "enable_queue_emf_alarms" {
  description = "P1-3 / A6"
  type        = bool
  default     = false
}

variable "enable_synthetics_canary" {
  description = "P1-5 / A9"
  type        = bool
  default     = false
}

variable "enable_uploads_backup" {
  description = "P2-4 / BDR-04"
  type        = bool
  default     = false
}

variable "enable_backup_restore_testing" {
  description = "P2-4 / BDR-02"
  type        = bool
  default     = false
}

variable "enable_backup_freshness_alarm" {
  description = "Infra readiness P0-6: alarm when no RDS backup job completed into the primary vault for 26 h. Before the apply that turns it on, `aws cloudwatch list-metrics --namespace AWS/Backup --metric-name NumberOfBackupJobsCompleted` must list ResourceType=RDS + BackupVaultName=zt-production-primary."
  type        = bool
  default     = false
}

variable "enable_detection_services" {
  description = "P2-8 / SEC-05"
  type        = bool
  default     = false
}

variable "enable_cost_allocation_tags" {
  description = "P3-1 / COST-01"
  type        = bool
  default     = false
}

variable "db_runtime_role_enabled" {
  description = "SIA-10: api + worker use the <prefix>/database-url-runtime secret (ziyarati_runtime). Set true only after the runbook's role + secret steps; see infra/runbooks/db-runtime-role.md."
  type        = bool
  default     = false
}

variable "restrict_api_version_purge" {
  description = "SIA-19 / P2-05: only the worker role may delete S3 object versions (infra/docs/STORAGE-PURGE-ROLLOUT.md)"
  type        = bool
  default     = false
}

variable "enable_paging" {
  description = "SIA-03: paging topic + rule for critical-*/sec-* alarms and GuardDuty >= 7"
  type        = bool
  default     = false
}

variable "paging_endpoints" {
  description = "SIA-03: paging subscriptions from TF_VAR_paging_endpoints (personal data, never in tfvars)"
  type = list(object({
    protocol = string
    endpoint = string
  }))
  default   = []
  sensitive = true
}

variable "enable_runtime_monitoring" {
  description = "SIA-18: GuardDuty Runtime Monitoring for ECS Fargate"
  type        = bool
  default     = false
}

variable "waf_extended_rule_groups" {
  description = "SIA-13: SQLi, Linux/POSIX and anonymous-IP managed groups + manual block IP set + webhook monitor rule"
  type        = bool
  default     = false
}

variable "waf_extended_rule_groups_block" {
  description = "SIA-13: true moves the SQLi and Linux/POSIX groups from Count to Block (after 14 days of clean Count logs)"
  type        = bool
  default     = false
}

variable "enable_data_subnet_nacl" {
  description = "SIA-14: custom NACL on the data subnets (PostgreSQL and Valkey only from the app subnets)"
  type        = bool
  default     = false
}

variable "enable_dns_firewall" {
  description = "SIA-14: Route 53 Resolver DNS Firewall with the AWS managed threat domain lists"
  type        = bool
  default     = false
}

variable "dns_firewall_action" {
  description = "SIA-14: ALERT (log only) or BLOCK for the managed threat lists"
  type        = string
  default     = "ALERT"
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

# P1-4 (specs/023): read-only data checks on each monthly restore test. Owner approval before true.
variable "enable_restore_validation" {
  type    = bool
  default = false
}

# P1-3 (specs/023): roll an API deployment back when the 5xx-rate or unhealthy-target alarm fires.
# Rehearse on staging (interaction with wait-ecs-rollout.sh) before true.
variable "enable_ecs_deployment_alarms" {
  type    = bool
  default = false
}

# Alert-noise policy (specs/023 §Alerts): rollback switch. true = every alarm mails on ALARM and OK again.
variable "email_all_alarm_states" {
  type    = bool
  default = false
}
