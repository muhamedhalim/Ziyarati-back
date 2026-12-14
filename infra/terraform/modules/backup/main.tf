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
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4"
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

# ── P2-4 / BDR-04: patient uploads in AWS Backup ─────────────────────────────
# The uploads bucket was protected only by 30-day versioning inside the same bucket, so deleting the bucket or
# its versions (or a credential that can) lost every patient document. A separate daily plan, no copy rule: the
# copy to the air-gapped vault is for the database; S3 support there is not assumed.
resource "aws_iam_role_policy_attachment" "s3_backup" {
  count = length(var.s3_bucket_arns) > 0 ? 1 : 0

  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/AWSBackupServiceRolePolicyForS3Backup"
}

resource "aws_iam_role_policy_attachment" "s3_restore" {
  count = length(var.s3_bucket_arns) > 0 ? 1 : 0

  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/AWSBackupServiceRolePolicyForS3Restore"
}

resource "aws_backup_plan" "s3" {
  count = length(var.s3_bucket_arns) > 0 ? 1 : 0

  name = "${var.name}-uploads-daily"

  rule {
    rule_name         = "daily-uploads"
    target_vault_name = aws_backup_vault.primary.name
    schedule          = "cron(30 1 * * ? *)"
    start_window      = 60
    completion_window = 480

    lifecycle {
      delete_after = var.retention_days
    }
  }

  tags = local.tags
}

resource "aws_backup_selection" "s3" {
  count = length(var.s3_bucket_arns) > 0 ? 1 : 0

  name         = "${var.name}-uploads"
  plan_id      = aws_backup_plan.s3[0].id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = var.s3_bucket_arns
}

# ── P2-4 / BDR-02: recurring restore test ────────────────────────────────────
# AWS restores the newest RDS recovery point of the primary vault into a throwaway instance on the 1st of each month,
# keeps it for the validation window, then deletes it. It never touches the production instance. This proves the
# recovery points restore; it does NOT time the end-to-end recovery (secret repoint + service roll): that is the
# quarterly drill in runbooks/dr-drill-record.md.
resource "aws_backup_restore_testing_plan" "rds" {
  count = var.enable_restore_testing ? 1 : 0

  name                         = replace("${var.name}_rds_monthly", "-", "_")
  schedule_expression          = var.restore_testing_schedule
  schedule_expression_timezone = "UTC"
  start_window_hours           = 4

  recovery_point_selection {
    algorithm             = "LATEST_WITHIN_WINDOW"
    include_vaults        = [aws_backup_vault.primary.arn]
    recovery_point_types  = ["SNAPSHOT"]
    selection_window_days = 7
  }

  tags = local.tags
}

resource "aws_backup_restore_testing_selection" "rds" {
  count = var.enable_restore_testing ? 1 : 0

  name                      = replace("${var.name}_rds", "-", "_")
  restore_testing_plan_name = aws_backup_restore_testing_plan.rds[0].name
  protected_resource_type   = "RDS"
  iam_role_arn              = aws_iam_role.backup.arn
  protected_resource_arns   = [var.rds_arn]
  validation_window_hours   = 1

  restore_metadata_overrides = {
    dbsubnetgroupname   = var.restore_testing_subnet_group_name
    vpcsecuritygroupids = jsonencode(var.restore_testing_security_group_ids)
  }
}

resource "aws_backup_selection" "rds" {
  count = var.protect_rds ? 1 : 0

  name         = "${var.name}-rds"
  plan_id      = aws_backup_plan.this.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = [var.rds_arn]
}

# P3-3: the selection gained `count`; keep the existing production object instead of destroying and recreating it.
moved {
  from = aws_backup_selection.rds
  to   = aws_backup_selection.rds[0]
}
