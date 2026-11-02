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
