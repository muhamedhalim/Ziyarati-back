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
  description = "Backup cron (UTC). 00:30 UTC = 03:30 KSA."
  type        = string
  default     = "cron(30 0 * * ? *)"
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
