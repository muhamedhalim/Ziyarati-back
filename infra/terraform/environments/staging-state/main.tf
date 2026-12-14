# One-off root: the Terraform STATE bucket and its KMS key for the staging stack.
#
# Why not `bootstrap/`: that root assumes one AWS account per environment and creates the account-wide GitHub OIDC
# provider, which already exists in this (shared) account. This root creates only what staging state needs, under
# `zt-staging-*` names, and nothing that production owns. Its own state is LOCAL (a few resources, applied once).
#
#   export TF_VAR_account_id=<shared account id>   # must equal EXPECTED_ACCOUNT in infra/scripts/staging-power.sh; never commit it
#   terraform init && terraform apply -var region=<approved> -var 'approved_regions=["<approved>"]'
#   terraform output   # -> bucket, kms_key_arn: put them in the staging backend.hcl / GitHub variables
terraform {
  required_version = "~> 1.16.4" # P2-3: 1.16.x only, so one newer laptop cannot upgrade the state format
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

# Trusted expected account: the EXPECTED_ACCOUNT pin in infra/scripts/staging-power.sh, the same pin every staging
# power/deploy run checks against STS (asserted by src/config/staging-isolation.spec.ts). Reading it from there keeps
# one source of truth; plan fails if the pin is missing or malformed.
locals {
  expected_account_id = regex("(?m)^EXPECTED_ACCOUNT=\"([0-9]{12})\"", file("${path.module}/../../../scripts/staging-power.sh"))[0]
}

variable "account_id" {
  type = string
  validation {
    # Owner decision 2026-11-10: staging state lives in the account shared with production, and only there.
    # Supplied as TF_VAR_account_id (never committed in tfvars); it must equal the pin, not merely look like an id.
    condition     = var.account_id == local.expected_account_id
    error_message = "account_id must equal EXPECTED_ACCOUNT in infra/scripts/staging-power.sh (the shared staging account)."
  }
}

variable "approved_regions" {
  description = "Regions approved in writing for staging (copy of environments/staging approved_regions)."
  type        = list(string)
}

variable "region" {
  type = string
  validation {
    condition     = contains(var.approved_regions, var.region)
    error_message = "region must be one of approved_regions."
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { Project = "ZiyaraTech", Environment = "staging", ManagedBy = "Terraform", Purpose = "terraform-state" }
  }
}

# Real identity from STS (sts:GetCallerIdentity). allowed_account_ids above already refuses other accounts when the
# provider is configured; the preconditions below repeat that check explicitly so no state resource is planned, created
# or changed unless the credentials belong to the pinned account.
data "aws_caller_identity" "current" {}

resource "aws_kms_key" "state" {
  description             = "zt-staging terraform state"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == local.expected_account_id
      error_message = "The AWS credentials in use (STS) are not for the pinned staging account; refusing to touch staging state."
    }
  }
}

resource "aws_kms_alias" "state" {
  name          = "alias/zt-staging-tfstate"
  target_key_id = aws_kms_key.state.key_id
}

resource "aws_s3_bucket" "state" {
  bucket = "zt-staging-tfstate-${var.account_id}"
  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == local.expected_account_id
      error_message = "The AWS credentials in use (STS) are not for the pinned staging account; refusing to touch staging state."
    }
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.state.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

data "aws_iam_policy_document" "tls_only" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id
  policy = data.aws_iam_policy_document.tls_only.json
}

output "bucket" {
  value = aws_s3_bucket.state.bucket
}

output "kms_key_arn" {
  value = aws_kms_key.state.arn
}
