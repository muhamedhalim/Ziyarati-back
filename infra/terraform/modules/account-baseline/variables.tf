variable "name" {
  description = "Resource name prefix"
  type        = string
}

variable "region" {
  description = "Home region (trail ARN)"
  type        = string
}

variable "alerts_topic_arn" {
  description = "Env alert topic (receives GuardDuty high findings; this module owns its policy)"
  type        = string
}

variable "cloudtrail_retention_days" {
  description = "CloudTrail log retention in S3"
  type        = number
  default     = 365
}

variable "monthly_budget_usd" {
  description = "Monthly cost budget (COST-MODEL.md)"
  type        = number
}

variable "anomaly_threshold_usd" {
  description = "Minimum absolute anomaly impact (USD) to email about. Daily spend is ~$14, so 20 could only catch a >2x day."
  type        = number
  default     = 5
}

variable "budget_emails" {
  description = "Budget / anomaly recipients"
  type        = list(string)
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "audited_bucket_arns" {
  description = "S3 buckets whose OBJECT-level reads/writes are recorded as CloudTrail data events (the patient-document bucket). Empty = none."
  type        = list(string)
  default     = []
}

variable "enable_security_log_alarms" {
  description = <<-EOT
    Root-login / IAM-change / console-without-MFA alarms WITHOUT any resource outside the platform region.
    IAM, STS and console sign-in events are global: EventBridge only sees them in the AWS global-events region, which this
    platform does not use (DATA-RESIDENCY.md A.2b). A multi-Region CloudTrail trail does record them and can
    stream them to a CloudWatch Logs group in the trail's HOME Region, so this creates a second,
    management-events-only trail (KMS data events excluded) -> log group -> metric filters -> alarms, all in var.region.
    Cost: second copy of management events (~$2 / 100k events) + log ingestion/storage; low-tens of cents to a few
    dollars a month at current volume. Default false: nothing is created until you opt in.
  EOT
  type        = bool
  default     = false
}

variable "security_log_retention_days" {
  description = "Retention of the CloudTrail -> CloudWatch Logs group used by the security alarms (S3 keeps the 365-day record)."
  type        = number
  default     = 90
}

variable "legacy_admin_user_name" {
  description = "IAM user whose long-lived key is being retired (ziyarati-terraform). When set, ANY API call by that user raises the legacy-admin-user-activity alarm, so a key still in use, or stolen, is seen after the cutover to the MFA-gated operator role. Leave empty until the cutover: while the workstation still uses the key the alarm would fire constantly."
  type        = string
  default     = ""

  validation {
    condition     = var.legacy_admin_user_name == "" || can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", var.legacy_admin_user_name))
    error_message = "legacy_admin_user_name must be empty or a valid IAM user name (it is placed inside a CloudWatch Logs filter pattern)."
  }
}

variable "protected_bucket_names" {
  description = "Extra S3 bucket NAMES whose policy / ACL / Block-Public-Access / lifecycle / replication changes raise the log-bucket-policy-change alarm, in addition to the CloudTrail bucket of this module (for example the Terraform state bucket and the WAF/log archive buckets)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for b in var.protected_bucket_names : can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", b))])
    error_message = "protected_bucket_names must be valid S3 bucket names (they are placed inside a CloudWatch Logs filter pattern)."
  }
}

variable "console_login_failure_threshold" {
  description = "Failed AWS console sign-ins in 5 minutes that raise the console-login-failures alarm (R1-6). Only relevant while enable_security_log_alarms = true."
  type        = number
  default     = 3
}

variable "unauthorized_api_call_threshold" {
  description = "AccessDenied / UnauthorizedOperation calls in 5 minutes that raise the unauthorized-api-calls alarm (R1-6). Starting value; tune after observing normal noise (health checks, Terraform plans)."
  type        = number
  default     = 25
}

variable "enable_detection_services" {
  description = "P2-8 / SEC-05: scoped AWS Config recorder, Security Hub (AWS Foundational standard) and Inspector ECR scanning. Adds a recurring cost (estimate USD 10-25/month). Import an existing Config recorder first."
  type        = bool
  default     = false
}

variable "enable_cost_allocation_tags" {
  description = "P3-1 / COST-01: activate the cost-allocation tags so Cost Explorer can group by them. Free. Enable from ONE root per account."
  type        = bool
  default     = false
}

variable "cost_allocation_tag_keys" {
  description = "Tag keys to activate (they must already be applied to resources, which default_tags does)."
  type        = list(string)
  default     = ["Project", "Environment", "Component"]
}

variable "enable_paging" {
  description = "SIA-03: also send GuardDuty findings >= 7 to paging_topic_arn (a plan-time flag: the ARN may not be known yet)"
  type        = bool
  default     = false
}

variable "paging_topic_arn" {
  description = "SIA-03: SNS topic that pages on-call; GuardDuty findings >= 7 are also sent there. null = email only."
  type        = string
  default     = null
}

variable "enable_runtime_monitoring" {
  description = "SIA-18: GuardDuty Runtime Monitoring with managed agents for ECS Fargate."
  type        = bool
  default     = false
}
