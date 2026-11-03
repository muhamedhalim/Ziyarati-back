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
  description = "Graviton nano is enough: the host only relays one TCP stream"
  type        = string
  default     = "t4g.nano"
}

variable "root_volume_gb" {
  type    = number
  default = 8
}

variable "tags" {
  type    = map(string)
  default = {}
}
