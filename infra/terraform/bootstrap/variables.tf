variable "environment" {
  description = "staging | production (one account per environment)"
  type        = string
}

variable "account_id" {
  description = "Target account; the provider refuses any other"
  type        = string
}

variable "approved_regions" {
  description = "Regions the state bucket and its key may live in. Empty until the hosting location is approved in writing."
  type        = list(string)
}

variable "aws_region" {
  description = "Region of the state bucket, CMK and OIDC roles' resources. No default: it must be chosen from approved_regions."
  type        = string

  validation {
    condition     = contains(var.approved_regions, var.aws_region)
    error_message = "aws_region is not in approved_regions. Do not add a region without the written hosting-location decision."
  }
}

variable "github_repository" {
  type    = string
  default = "muhamedhalim/Ziyarati-back"
}

variable "operator_principal_arns" {
  description = "P0-1 / SEC-01: IAM users allowed to assume the MFA-required operator role. Empty = the role is not created."
  type        = list(string)
  default     = []
}

variable "operator_principal_user_names" {
  description = "IAM user NAMES in this account allowed to assume the MFA operator role. Turned into ARNs with var.account_id, so committed tfvars carry no account id. Combined with operator_principal_arns."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for n in var.operator_principal_user_names : can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", n))])
    error_message = "operator_principal_user_names must be IAM user names, not ARNs."
  }
}

variable "mfa_enforced_group_names" {
  description = "P0-1: IAM groups that get the deny-without-MFA policy attached. Leave empty until the operator has an MFA device AND has proven the operator role works, otherwise the long-lived key is locked out."
  type        = list(string)
  default     = []
}

variable "deployer_group_name" {
  description = "Stage 6: existing IAM group (created by hand, 'terraform-deployers') whose managed-policy attachments Terraform now owns exclusively. Empty = the group is not managed and nothing about it changes."
  type        = string
  default     = ""
}

variable "deployer_group_keeps_admin" {
  description = "Stage 6 phase switch. true (default) = the group keeps AdministratorAccess. false = AdministratorAccess is detached; refused unless operator_role_proven is true."
  type        = bool
  default     = true
}

variable "operator_role_proven" {
  description = "Owner attestation, set to true ONLY after the MFA operator role was assumed with an MFA code and a real command succeeded through it (runbooks/iam-admin-user-hardening.md step 3). Gates removing AdministratorAccess and enforcing MFA on the deployer group."
  type        = bool
  default     = false
}

variable "operator_source_ips" {
  description = "Optional CIDR list (for example [\"203.0.113.7/32\"]) the operator role may be assumed from. Empty = MFA is the only condition. Use only with a stable egress address."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.operator_source_ips : can(cidrhost(c, 0))])
    error_message = "operator_source_ips must be valid CIDR blocks."
  }
}

variable "operator_guardrails" {
  description = "SIA-12: explicit Deny on the operator role for audit/detection disable actions and for Regions outside approved_regions + global_services_region"
  type        = bool
  default     = true
}

variable "operator_extra_regions" {
  description = "SIA-12: Regions the operator role may use besides approved_regions and global_services_region"
  type        = list(string)
  default     = []
}

variable "global_services_region" {
  description = "SIA-12: the Region where AWS global services (IAM, Budgets, Cost Explorer, Route 53 health-check metrics) answer; the operator guardrail allows it. Set in tfvars (the region gate keeps region literals out of *.tf)."
  type        = string
}
