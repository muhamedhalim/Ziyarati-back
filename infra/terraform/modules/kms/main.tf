# One customer-managed "data" key per environment. It encrypts RDS (+ PI,
# snapshots, the RDS-managed master secret), S3 uploads, ElastiCache,
# Secrets Manager, CloudWatch Logs, SNS and SQS. One key keeps Phase 1 simple;
# splitting keys per data class is a Phase 3 separation-of-duties step.
#
# Account-principal access is delegated to IAM (standard root statement);
# service principals that act on their own behalf (Logs, SNS publishing from
# SES, CloudWatch alarms publishing to SNS) are granted explicitly and scoped
# to this account.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  tags       = merge(var.tags, { Component = "kms" })
}

data "aws_iam_policy_document" "key" {
  statement {
    sid       = "AccountRootDelegatesToIAM"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid = "CloudWatchLogs"
    actions = [
      "kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*",
      "kms:GenerateDataKey*", "kms:Describe*",
    ]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["logs.${var.region}.amazonaws.com"]
    }
    condition {
      test     = "ArnLike"
      variable = "kms:EncryptionContext:aws:logs:arn"
      values   = ["arn:${local.partition}:logs:${var.region}:${local.account_id}:log-group:*"]
    }
  }

  # SES → SNS (encrypted topic), CloudWatch alarms → SNS, SNS → SQS.
  statement {
    sid       = "ServicePublishersToEncryptedTopicsAndQueues"
    actions   = ["kms:GenerateDataKey*", "kms:Decrypt"]
    resources = ["*"]
    principals {
      type = "Service"
      identifiers = [
        "ses.amazonaws.com",
        "sns.amazonaws.com",
        "cloudwatch.amazonaws.com",
        "events.amazonaws.com", # GuardDuty findings → alert topic
      ]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_kms_key" "data" {
  description             = "${var.name} data key (RDS, S3, ElastiCache, Secrets, Logs, SNS/SQS)"
  enable_key_rotation     = true
  rotation_period_in_days = 365
  # Single-Region by design: a multi-Region key is a replicated copy of the key
  # material in another Region, which would defeat the data boundary.
  multi_region            = false
  deletion_window_in_days = var.deletion_window_in_days
  policy                  = data.aws_iam_policy_document.key.json
  tags                    = local.tags
}

resource "aws_kms_alias" "data" {
  name          = "alias/${var.name}-data"
  target_key_id = aws_kms_key.data.key_id
}

# ── Patient-identifier key (audit F-20) ──────────────────────────────────────
# A SEPARATE key from the data key above: it wraps the application's data-encryption keys for
# patient identifiers (national id / iqama / passport). Separate so its policy and CloudTrail
# trail can be reviewed on their own, and so it can be disabled without touching RDS or S3.
# Created only when enable_field_encryption_key = true. Access is by IAM (the account-root
# statement delegates); the task roles are granted GenerateDataKey/Decrypt in modules/ecs, bound to
# the encryption context purpose=patient-identifiers.
data "aws_iam_policy_document" "field_key" {
  count = var.enable_field_encryption_key ? 1 : 0
  statement {
    sid       = "AccountRootDelegatesToIAM"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }
}

resource "aws_kms_key" "field" {
  count                   = var.enable_field_encryption_key ? 1 : 0
  description             = "${var.name} patient-identifier key (wraps application data keys)"
  enable_key_rotation     = true
  rotation_period_in_days = 365
  multi_region            = false # data-residency boundary, same rule as the data key
  deletion_window_in_days = var.deletion_window_in_days
  policy                  = data.aws_iam_policy_document.field_key[0].json
  tags                    = merge(local.tags, { Purpose = "patient-identifiers" })
}

resource "aws_kms_alias" "field" {
  count         = var.enable_field_encryption_key ? 1 : 0
  name          = "alias/${var.name}-patient-identifiers"
  target_key_id = aws_kms_key.field[0].key_id
}
