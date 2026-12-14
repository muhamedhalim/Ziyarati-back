variable "name" {
  description = "Resource name prefix / cluster name"
  type        = string
}

variable "environment" {
  description = "staging | production (log group path)"
  type        = string
}

variable "region" {
  description = "AWS region"
  type        = string
}

variable "repository_url" {
  description = "ECR repository URL"
  type        = string
}

variable "image_tag" {
  description = "Image tag Terraform registers. CI replaces it on every deploy (DEPLOYMENT.md §2)."
  type        = string
}

# P2-2 / MON-08 DECISION RECORD (2026-11-14): kept "disabled" in production and staging. Container Insights costs about
# USD 18-20/month here (83 custom metrics) and the platform alarms on CPU/memory (AWS/ECS), ALB healthy-host counts, the
# EventBridge task-failure rule and the app heartbeat instead. What it would add is per-task restart counts and
# RunningTaskCount. Revisit when the task count grows or after an incident that needed them; turn on with
# container_insights = "enabled" in the module call (Terraform apply, no data loss).
variable "container_insights" {
  description = "ECS Container Insights: disabled | enabled | enhanced. Costs about $18-20/month at this size (83 custom metrics) and nothing in the platform alarms on it (perf/cost audit P1-1); turn it on temporarily for an investigation."
  type        = string
  default     = "disabled"

  validation {
    condition     = contains(["disabled", "enabled", "enhanced"], var.container_insights)
    error_message = "container_insights must be disabled, enabled or enhanced."
  }
}

variable "cpu_architecture" {
  description = "X86_64 (Phase 1; bcrypt arm64-musl prebuild unverified) or ARM64"
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "cpu_architecture must be X86_64 or ARM64."
  }
}

variable "container_port" {
  description = "API container port"
  type        = number
  default     = 3000
}

variable "app_subnet_ids" {
  description = "Private app subnets"
  type        = list(string)
}

variable "api_security_group_id" {
  description = "API SG"
  type        = string
}

variable "worker_security_group_id" {
  description = "Worker/migrate/ops SG"
  type        = string
}

variable "target_group_arn" {
  description = "ALB target group for the API"
  type        = string
}

variable "alb_request_count_resource_label" {
  description = "RL-03: \"<alb arn suffix>/<target group arn suffix>\" for ALBRequestCountPerTarget scaling; required only when api_requests_per_target_per_min is set"
  type        = string
  default     = null
}

variable "api_requests_per_target_per_min" {
  description = "RL-03: request-count scaling target per API task per minute; null = no request-count policy"
  type        = number
  default     = null
}

variable "api" {
  description = "API sizing and scaling"
  type = object({
    cpu           = number
    memory        = number
    desired_count = number
    min_count     = number
    max_count     = number
    cpu_target    = number
  })
}

# P1-3 (specs/023): CloudWatch alarms that roll a deployment back when they go to ALARM during the
# rollout (second net behind the circuit breaker and ecs-deploy.sh's own rollback). Empty = off.
# ECS ignores an alarm that is already in ALARM when the deployment starts. Try it on staging first:
# the bake time it adds interacts with infra/scripts/wait-ecs-rollout.sh.
variable "deployment_alarm_names" {
  description = "Alarm names per service that roll back a deployment. Empty lists = no alarms block."
  type = object({
    api    = optional(list(string), [])
    worker = optional(list(string), [])
  })
  default = {}
}

variable "worker" {
  description = "Worker sizing and scaling"
  type = object({
    cpu           = number
    memory        = number
    desired_count = number
    min_count     = number
    max_count     = number
    cpu_target    = number
  })
}

variable "common_environment" {
  description = "Non-secret env for every root"
  type        = map(string)
}

variable "api_environment" {
  description = "Non-secret env for the API only"
  type        = map(string)
  default     = {}
}

variable "worker_environment" {
  description = "Non-secret env for the worker only"
  type        = map(string)
  default     = {}
}

variable "database_url_secret_arn" {
  description = "Secret holding DATABASE_URL"
  type        = string
}

variable "runtime_database_url_secret_arn" {
  description = "SIA-10: secret holding the runtime-role DATABASE_URL for the api and worker (no DDL rights). null = the services keep database_url_secret_arn. The migrate task always uses database_url_secret_arn."
  type        = string
  default     = null
}

variable "redis_url_secret_arn" {
  description = "Secret holding REDIS_URL"
  type        = string
}

variable "app_secret_arn" {
  description = "JSON app secret"
  type        = string
}

variable "api_app_secret_keys" {
  description = "Keys of the JSON app secret injected into the API (a missing key fails the task start — intentional)"
  type        = list(string)
}

variable "worker_app_secret_keys" {
  description = "Keys injected into the worker"
  type        = list(string)
}

variable "migrate_app_secret_keys" {
  description = "Keys injected into the migrate task (env validation runs there too)"
  type        = list(string)
}

variable "kms_key_arn" {
  description = "Env KMS key"
  type        = string
}

variable "worker_health_requires_200" {
  description = "P3-02. true = the worker container health check needs a real HTTP 200 from /healthz (not just any response). Default false because an image without the /healthz route answers 404 and would be replaced in a loop: deploy the image that contains the route first, then set this."
  type        = bool
  default     = false
}

variable "api_container_health_check" {
  description = "T-305 / F-23: attach an ECS container health check (liveness, GET /api/v1/health) to the API task. Default false so the first apply changes nothing; set true once the plan is reviewed."
  type        = bool
  default     = false
}

variable "restrict_api_version_purge" {
  description = <<-EOT
    P2-05. true = the API task role loses s3:DeleteObjectVersion and s3:ListBucketVersions (only the worker
    keeps them), so a compromised API task cannot destroy the version history of patient documents.
    Default false because turning it on BEFORE every purge path runs through the worker queue makes the
    old synchronous purges fail. Flip after the rollout checklist in infra/docs/STORAGE-PURGE-ROLLOUT.md.
  EOT
  type        = bool
  default     = false
}

variable "uploads_bucket_arn" {
  description = "Uploads bucket"
  type        = string
}

variable "ses_identity_arn" {
  description = "SES domain identity ARN"
  type        = string
}

variable "ses_configuration_set_arn" {
  description = "SES configuration set ARN"
  type        = string
}

variable "ses_feedback_queue_arn" {
  description = "SQS queue with SES bounce/complaint events"
  type        = string
}

variable "rds_endpoint" {
  description = "RDS hostname (psql ops task)"
  type        = string
}

variable "rds_database_name" {
  description = "Database name (psql ops task)"
  type        = string
}

variable "rds_master_username" {
  description = "Master username (psql ops task)"
  type        = string
}

variable "rds_master_secret_arn" {
  description = "RDS-managed master secret (psql ops task only)"
  type        = string
}

variable "psql_image" {
  description = "Image for the break-glass psql task"
  type        = string
  default     = "public.ecr.aws/docker/library/postgres:17-alpine"
}

variable "enable_execute_command" {
  description = "ECS Exec (audited). Forces a writable root filesystem."
  type        = bool
  default     = false
}

variable "readonly_root_filesystem" {
  description = "Read-only root FS with a writable /tmp (ignored when ECS Exec is on)"
  type        = bool
  default     = true
}

variable "log_retention_days" {
  description = "App log retention (data minimisation: 30 prod / 14 staging)"
  type        = number
  default     = 30
}

variable "tags" {
  description = "Extra tags"
  type        = map(string)
  default     = {}
}

variable "field_encryption_enabled" {
  description = "F-20: create the field-encryption grants. A plain bool because the key ARN is unknown until the key is created, and count cannot depend on an unknown value."
  type        = bool
  default     = false
}

variable "field_encryption_key_arn" {
  description = "F-20: ARN of the patient-identifier KMS key. When set, the API and worker task roles may GenerateDataKey/Decrypt with it (encryption context purpose=patient-identifiers only)."
  type        = string
  default     = null
}

# P1-4 (specs/023): task definition the backup module's restore-validation Lambda runs against the
# instance AWS Backup restore testing creates. Off by default.
variable "enable_restore_validator" {
  description = "Register the restore-validator task definition (read-only data checks on a restored RDS instance)."
  type        = bool
  default     = false
}

variable "restore_validator_max_data_age_hours" {
  description = "Fail validation when the newest appointment/user row in the restored copy is older than this. 0 = check off (before launch there may be no recent rows)."
  type        = number
  default     = 0

  validation {
    condition     = var.restore_validator_max_data_age_hours >= 0 && floor(var.restore_validator_max_data_age_hours) == var.restore_validator_max_data_age_hours
    error_message = "restore_validator_max_data_age_hours must be a whole number >= 0."
  }
}
