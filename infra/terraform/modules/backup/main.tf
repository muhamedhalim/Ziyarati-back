# AWS Backup for the RDS instance (DISASTER-RECOVERY.md §2).
#
# Always on: an in-region vault (customer-managed key, governance-mode lock), a daily
# plan and the service role. These keep recovery points in the same Region as the
# database, so nothing here moves patient data anywhere.
#
# Only when decision D-1 chose a DR region (enable_dr_copy): a second KMS key + vault
# in the aliased `aws.dr` provider's Region and a copy rule into it. That copy moves
# (encrypted) patient data out of the primary Region.

terraform {
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = ">= 6.0"
      configuration_aliases = [aws.dr]
    }
  }
}

data "aws_caller_identity" "current" {}

locals {
  tags = merge(var.tags, { Component = "backup" })
}

# Primary-region vault (AWS Backup needs a source vault even for RDS).
resource "aws_backup_vault" "primary" {
  name        = "${var.name}-primary"
  kms_key_arn = var.kms_key_arn
  tags        = local.tags
}

# Governance mode (no changeable_for_days): recovery points cannot be deleted inside
# the minimum retention except by a principal that holds the explicit vault-lock
# permissions, and the lock itself can still be removed. Compliance mode is
# irreversible and is deliberately not used until the backup-vs-erasure question is
# answered by counsel.
resource "aws_backup_vault_lock_configuration" "primary" {
  count = var.vault_lock_enabled ? 1 : 0

  backup_vault_name  = aws_backup_vault.primary.name
  min_retention_days = var.vault_lock_min_retention_days
}

# DR-region key + vault. A separate key in the DR region: KMS keys are
# regional, and snapshot copies must be re-encrypted there.
data "aws_iam_policy_document" "dr_key" {
  statement {
    sid       = "AccountRootDelegatesToIAM"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }
}

resource "aws_kms_key" "dr" {
  count = var.enable_dr_copy ? 1 : 0

  provider                = aws.dr
  description             = "${var.name} DR backup copies"
  enable_key_rotation     = true
  multi_region            = false
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.dr_key.json
  tags                    = local.tags
}

resource "aws_backup_vault" "dr" {
  count = var.enable_dr_copy ? 1 : 0

  provider    = aws.dr
  name        = "${var.name}-dr"
  kms_key_arn = aws_kms_key.dr[0].arn
  tags        = local.tags
}

# P0-3 / BDR-01: logically air-gapped vault IN THE PRIMARY REGION. Recovery points copied
# here are encrypted with an AWS-owned key and sit behind a compliance-style lock owned by
# AWS Backup, so a stolen or misused admin credential cannot delete or re-key them. No data
# leaves the Region or the account (cross-account sharing is a separate, later decision).
resource "aws_backup_logically_air_gapped_vault" "isolated" {
  count = var.enable_air_gapped_copy ? 1 : 0

  name               = "${var.name}-isolated"
  min_retention_days = var.air_gapped_min_retention_days
  max_retention_days = var.air_gapped_max_retention_days
  tags               = local.tags
}

data "aws_iam_policy_document" "backup_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "backup" {
  name               = "${var.name}-backup"
  assume_role_policy = data.aws_iam_policy_document.backup_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "backup" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}

resource "aws_iam_role_policy_attachment" "restore" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores"
}

# The RDS instance, its snapshots and the vault are all encrypted with the env
# key, which the account root delegates to IAM. The AWS-managed policies above do
# not name a customer-managed key, so grant exactly this one key to the role.
data "aws_iam_policy_document" "backup_kms" {
  statement {
    sid = "UseEnvKeyForRecoveryPoints"
    actions = [
      "kms:Decrypt",
      "kms:DescribeKey",
      "kms:Encrypt",
      "kms:GenerateDataKey*",
      "kms:ReEncrypt*",
    ]
    resources = [var.kms_key_arn]
  }

  statement {
    sid       = "GrantsForAwsResourcesOnly"
    actions   = ["kms:CreateGrant"]
    resources = [var.kms_key_arn]
    condition {
      test     = "Bool"
      variable = "kms:GrantIsForAWSResource"
      values   = ["true"]
    }
  }
}

resource "aws_iam_role_policy" "backup_kms" {
  name   = "env-key-for-recovery-points"
  role   = aws_iam_role.backup.id
  policy = data.aws_iam_policy_document.backup_kms.json
}

resource "aws_backup_plan" "this" {
  name = "${var.name}-daily-dr"

  rule {
    rule_name         = var.enable_dr_copy ? "daily-with-dr-copy" : (var.enable_air_gapped_copy ? "daily-with-isolated-copy" : "daily-in-region")
    target_vault_name = aws_backup_vault.primary.name
    schedule          = var.schedule
    start_window      = 60
    completion_window = 360

    lifecycle {
      delete_after = var.retention_days
    }

    dynamic "copy_action" {
      for_each = var.enable_air_gapped_copy ? [1] : []
      content {
        destination_vault_arn = aws_backup_logically_air_gapped_vault.isolated[0].arn
        lifecycle {
          delete_after = var.retention_days
        }
      }
    }

    dynamic "copy_action" {
      for_each = var.enable_dr_copy ? [1] : []
      content {
        destination_vault_arn = aws_backup_vault.dr[0].arn
        lifecycle {
          delete_after = var.retention_days
        }
      }
    }
  }

  tags = local.tags
}

resource "aws_backup_selection" "rds" {
  name         = "${var.name}-rds"
  plan_id      = aws_backup_plan.this.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = [var.rds_arn]
}
