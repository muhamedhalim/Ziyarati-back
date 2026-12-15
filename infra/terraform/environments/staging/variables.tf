variable "account_id" {
  description = "Staging AWS account id (CI: TF_VAR_account_id from a repository variable)"
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account id."
  }
}

variable "environment" {
  type    = string
  default = "staging"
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
  description = "Keys that MUST exist in the zt/staging/app secret JSON (a missing key blocks task start)"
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
    # specs/023 R4 (Multi-AZ rehearsal): apply the conversion now instead of in the maintenance window. Default false.
    apply_immediately = optional(bool, false)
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

# RL-01/RL-02: from TF_VAR_edge_proxy_token (zt/staging/app EDGE_PROXY_TOKEN).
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

variable "dr_backup_region" {
  description = "Decision D-1 — empty until residency sign-off"
  type        = string
  default     = ""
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

variable "external_health_check_regions" {
  description = "Route 53 health-checker locations (>= 3). Empty = AWS default (all ~15, ~1,800 probes/hour). Probes carry no data; they only GET the public /health path."
  type        = list(string)
  default     = []
}

variable "enable_aws_backup_plan" {
  description = "P3-3: AWS Backup plan for the database (off in staging: the instance is stopped most of the time)"
  type        = bool
  default     = true
}

variable "db_runtime_role_enabled" {
  description = "SIA-10: api + worker use the <prefix>/database-url-runtime secret (ziyarati_runtime). Set true only after the runbook's role + secret steps; see infra/runbooks/db-runtime-role.md."
  type        = bool
  default     = false
}

# ── specs/023 staging rehearsals (off by default; see environments/staging/rehearsal-023.tfvars) ──────
variable "create_ecs_deployment_alarms" {
  type    = bool
  default = false
}

variable "enable_ecs_deployment_alarms" {
  type    = bool
  default = false
}

variable "enable_backup_restore_testing" {
  type    = bool
  default = false
}

variable "backup_restore_testing_schedule" {
  type    = string
  default = "cron(0 5 1 * ? *)"
}

variable "enable_restore_validation" {
  type    = bool
  default = false
}

variable "restore_validation_max_data_age_hours" {
  type    = number
  default = 0
}
