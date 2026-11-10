variable "name" {
  description = "Resource name prefix (also the configuration set name)"
  type        = string
}

variable "region" {
  description = "AWS region (for the MAIL FROM MX record value)"
  type        = string
}

variable "domain" {
  description = "Sending domain, e.g. ziyaratech.com"
  type        = string
}

variable "mail_from_subdomain" {
  description = "Custom MAIL FROM subdomain (SPF alignment)"
  type        = string
  default     = "mail"
}

variable "dmarc_rua" {
  description = "DMARC aggregate report mailbox"
  type        = string
}

variable "tls_policy" {
  description = "REQUIRE (no plaintext delivery) or OPTIONAL"
  type        = string
  default     = "REQUIRE"

  validation {
    condition     = contains(["REQUIRE", "OPTIONAL"], var.tls_policy)
    error_message = "tls_policy must be REQUIRE or OPTIONAL."
  }
}

variable "kms_key_arn" {
  description = "KMS key for SNS/SQS encryption"
  type        = string
}

variable "tags" {
  description = "Extra tags"
  type        = map(string)
  default     = {}
}

variable "dmarc_policy" {
  description = "F-40: DMARC policy. Stage it: none (collect reports at dmarc_rua for 2-4 weeks) -> quarantine (pct 25, 50, 100) -> reject. Moving past none needs the aggregate reports reviewed first; the live record had NO rua, so none exists yet."
  type        = string
  default     = "none"

  validation {
    condition     = contains(["none", "quarantine", "reject"], var.dmarc_policy)
    error_message = "dmarc_policy must be none, quarantine or reject."
  }
}

variable "dmarc_pct" {
  description = "Percentage of mail the policy applies to while ramping (ignored for policy none)."
  type        = number
  default     = 100

  validation {
    condition     = var.dmarc_pct >= 1 && var.dmarc_pct <= 100
    error_message = "dmarc_pct must be between 1 and 100."
  }
}
