variable "name" {
  description = "Resource name prefix, e.g. zt-production"
  type        = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_id" {
  description = "Private app subnet for the bastion (no public IP is ever assigned)"
  type        = string
}

variable "rds_security_group_id" {
  description = "RDS security group; receives exactly one extra ingress rule, from the bastion group"
  type        = string
}

variable "kms_key_arn" {
  description = "Env CMK; encrypts the read-only credential secret"
  type        = string
}

variable "secret_prefix" {
  description = "Secrets Manager prefix, e.g. zt/production"
  type        = string
}

variable "recovery_window_in_days" {
  type    = number
  default = 30
}

variable "instance_type" {
  # t4g.nano (512 MB) relays the tunnel fine, but the SIA-23 patch run (AWS-RunPatchBaseline -> dnf) was OOM-killed
  # on it on 2026-11-24 and left the host impaired. micro (1 GB) patches cleanly; the host is stopped between uses,
  # so the larger size costs nothing extra while idle.
  description = "Graviton micro: relays one TCP stream and has enough memory for dnf patching"
  type        = string
  default     = "t4g.micro"
}

variable "root_volume_gb" {
  type    = number
  default = 8
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "operator_principal_arns" {
  description = "IAM principals (users, or roles by role ARN) allowed to read or write the read-only credential secret. Everyone else, including account administrators, is denied by the secret's resource policy."
  type        = list(string)

  validation {
    condition     = length(var.operator_principal_arns) > 0 && alltrue([for a in var.operator_principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:(user|role)/", a))])
    error_message = "Name at least one IAM user or role ARN."
  }
}

variable "enable_patching" {
  description = "SIA-23: SSM Patch Manager association (AWS-RunPatchBaseline Install, daily and on next start)"
  type        = bool
  default     = true
}
