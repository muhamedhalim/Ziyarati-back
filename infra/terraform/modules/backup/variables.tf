variable "name" {
  description = "Resource name prefix"
  type        = string
}

variable "kms_key_arn" {
  description = "Primary-region env key"
  type        = string
}

variable "rds_arn" {
  description = "RDS instance to protect"
  type        = string
}

variable "schedule" {
  # Infra readiness P0-6 (2026-12-14): was cron(30 0 ...), inside the RDS maintenance window (Fri 00:00-01:00 UTC).
  # AWS Backup RDS jobs that start within ~1 h of the maintenance or automated-backup window (22:00-23:00 UTC)
  # are skipped or delayed. 03:30 UTC is 2.5 h clear of both (start_window 60 min, so it ends by 04:30).
  description = "Backup cron (UTC). 03:30 UTC = 06:30 KSA; keep >= 1 h clear of the RDS backup and maintenance windows."
  type        = string
  default     = "cron(30 3 * * ? *)"
}

variable "retention_days" {
  description = "Retention in both vaults"
  type        = number
  default     = 14
}

variable "enable_dr_copy" {
  description = "Create the DR key + vault and the cross-Region copy rule (decision D-1). False keeps every recovery point in the primary Region."
  type        = bool
  default     = false
}

variable "enable_air_gapped_copy" {
  description = "P0-3: create a logically air-gapped vault in the PRIMARY Region and copy every recovery point into it. Moves no data out of the Region or account."
  type        = bool
  default     = false
}

variable "air_gapped_min_retention_days" {
  description = "Minimum retention the air-gapped vault accepts (AWS minimum is 7). Must not exceed retention_days."
  type        = number
  default     = 7

  validation {
    condition     = var.air_gapped_min_retention_days >= 7
    error_message = "A logically air-gapped vault needs min_retention_days >= 7."
  }
}

variable "air_gapped_max_retention_days" {
  description = "Maximum retention the air-gapped vault accepts. Must be >= retention_days or the copy job is rejected."
  type        = number
  default     = 35
}

variable "protect_rds" {
  description = "P3-3: select the RDS instance in the daily plan. False leaves the plan and vault in place with nothing selected (an on-demand environment whose database is stopped)."
  type        = bool
  default     = true
}

variable "s3_bucket_arns" {
  description = "P2-4 / BDR-04: buckets (patient uploads) to back up with AWS Backup into the primary vault. Empty = none. Versioning must be enabled on each."
  type        = list(string)
  default     = []
}

variable "enable_restore_testing" {
  description = "P2-4 / BDR-02: monthly AWS Backup restore test of the latest RDS recovery point into a throwaway instance (needs restore_testing_subnet_group_name and restore_testing_security_group_ids)."
  type        = bool
  default     = false
}

variable "restore_testing_subnet_group_name" {
  description = "DB subnet group the throwaway restore lands in (the private data subnets)."
  type        = string
  default     = ""
}

variable "restore_testing_security_group_ids" {
  description = "Security groups for the throwaway restore (the RDS security group: no inbound from the internet)."
  type        = list(string)
  default     = []
}

variable "vault_lock_enabled" {
  description = "Apply a governance-mode vault lock to the primary vault (reversible; no changeable_for_days)."
  type        = bool
  default     = true
}

variable "vault_lock_min_retention_days" {
  description = "Minimum retention the lock enforces. Backups with a shorter lifecycle are rejected. Must not exceed retention_days."
  type        = number
  default     = 7

  validation {
    condition     = var.vault_lock_min_retention_days >= 1
    error_message = "vault_lock_min_retention_days must be at least 1"
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}

# ── P1-4 (specs/023): restore-test data checks (restore-validation.tf) ──
variable "enable_restore_validation" {
  description = "Validate each restore test's data with the restore-validator ECS task. Needs enable_restore_testing and the restore_validator_* inputs."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_restore_validation || (var.restore_validator_task_definition_arn != "" && var.restore_validator_cluster_arn != "" && var.restore_validator_execution_role_arn != "" && length(var.restore_validator_subnet_ids) > 0 && length(var.restore_validator_security_group_ids) > 0)
    error_message = "enable_restore_validation needs the restore-validator task definition, cluster, execution role, subnets and security groups."
  }
}

variable "restore_validator_task_definition_arn" {
  type    = string
  default = ""
}

variable "restore_validator_cluster_arn" {
  type    = string
  default = ""
}

variable "restore_validator_execution_role_arn" {
  description = "The ops execution role the validator task uses (the Lambda may pass only this role, only to ECS)."
  type        = string
  default     = ""
}

variable "restore_validator_subnet_ids" {
  description = "App subnets: the restored instance sits in the data subnets behind the RDS security group."
  type        = list(string)
  default     = []
}

variable "restore_validator_security_group_ids" {
  description = "A security group the RDS security group admits (the worker's)."
  type        = list(string)
  default     = []
}

variable "restore_validator_log_group_name" {
  description = "Where the validator task logs (shown in the validation message)."
  type        = string
  default     = ""
}

variable "restore_validation_alarm_topic_arn" {
  description = "SNS topic the restore-validation-failed alarm notifies (the alarm exists whenever validation is on)."
  type        = string
  default     = ""
}

variable "restore_testing_schedule" {
  description = "When the restore test runs (AWS Backup schedule expression, UTC). Default: the 1st of each month 05:00."
  type        = string
  default     = "cron(0 5 1 * ? *)"

  validation {
    condition     = can(regex("^(cron|rate)\\(.+\\)$", var.restore_testing_schedule))
    error_message = "restore_testing_schedule must be cron(...) or rate(...)."
  }
}
