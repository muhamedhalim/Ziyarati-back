variable "name" {
  description = "Resource name prefix"
  type        = string
}

variable "region" {
  description = "AWS region (for the CloudWatch Logs service principal)"
  type        = string
}

variable "deletion_window_in_days" {
  description = "KMS key deletion waiting period (30 in production: a scheduled deletion is the last chance to stop crypto-shredding every backup)"
  type        = number
  default     = 30
}

variable "tags" {
  description = "Extra tags"
  type        = map(string)
  default     = {}
}

variable "enable_field_encryption_key" {
  description = "F-20: create the dedicated KMS key that wraps the application's patient-identifier data keys. Default false; see infra/runbooks/field-encryption-rollout.md."
  type        = bool
  default     = false
}
