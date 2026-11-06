variable "name" {
  type = string
}

variable "oidc_provider_arn" {
  description = "token.actions.githubusercontent.com provider (created by bootstrap/)"
  type        = string
}

variable "github_repository" {
  description = "owner/repo"
  type        = string
}

variable "github_environment" {
  description = "GitHub Environment whose jobs may assume the role"
  type        = string
}

variable "ecr_repository_arn" {
  type = string
}

variable "cluster_arn" {
  type = string
}

variable "passable_role_arns" {
  description = "Execution + task roles of the app task definitions"
  type        = list(string)
}

variable "migrate_log_group_arn" {
  type = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "predeploy_backup_vault_arn" {
  description = "P2-08. AWS Backup vault the deploy role may start an on-demand recovery point in. Empty (default) = the deploy role gets NO backup permission."
  type        = string
  default     = ""
}

variable "predeploy_backup_role_arn" {
  description = "P2-08. The AWS Backup service role the deploy may pass to start-backup-job. Required together with predeploy_backup_vault_arn."
  type        = string
  default     = ""
}

variable "last_good_sha_parameter_arn" {
  description = "P4-04c. SSM parameter ARN the deploy may overwrite with the last verified image tag. Empty (default) = no ssm:PutParameter."
  type        = string
  default     = ""
}
