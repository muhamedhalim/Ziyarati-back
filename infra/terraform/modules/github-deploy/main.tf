# Keyless CI deploy role (DEPLOYMENT.md §1). Assumable ONLY by GitHub Actions
# jobs of one repository running in one GitHub Environment — a fork, another
# branch's un-environment'd job, or another repo cannot assume it.
# It can ship images and roll ECS; it cannot change infrastructure, and it
# can PassRole only the app roles (never the ops role that reads the RDS
# master secret).

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  tags = merge(var.tags, { Component = "ci" })
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [var.oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:environment:${var.github_environment}"]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name                 = "${var.name}-github-deploy"
  assume_role_policy   = data.aws_iam_policy_document.assume.json
  max_session_duration = 3600
  tags                 = local.tags
}

data "aws_iam_policy_document" "deploy" {
  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"] # account-level call, no resource scoping exists
  }

  statement {
    sid = "EcrPushPull"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:DescribeImageScanFindings",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [var.ecr_repository_arn]
  }

  # With Inspector enhanced scanning on the registry (SIA-12, enable_detection_services), ECR answers
  # DescribeImageScanFindings from Inspector and also checks these two read actions. Without them the
  # image-scan gate fails closed (AccessDenied on inspector2:ListCoverage, deploy of 2026-11-24).
  statement {
    sid       = "InspectorScanFindingsRead"
    actions   = ["inspector2:ListCoverage", "inspector2:ListFindings"]
    resources = ["*"] # these list actions do not support resource-level scoping
  }

  statement {
    sid = "EcsTaskDefinitions"
    actions = [
      "ecs:DescribeTaskDefinition",
      "ecs:RegisterTaskDefinition",
      "ecs:ListTaskDefinitions",
    ]
    resources = ["*"] # these actions do not support resource-level scoping
  }

  # ecs-deploy.sh re-registers each family WITH its tags (`describe-task-definition
  # --include TAGS` → `register-task-definition`). ECS authorises the tags on
  # registration through ecs:TagResource, so without this statement every deploy
  # fails at the first register call. Limited to the three families the script
  # registers, in this account and region, and only as a side effect of
  # RegisterTaskDefinition (it cannot be used to retag existing resources).
  statement {
    sid       = "TagRegisteredTaskDefinitions"
    actions   = ["ecs:TagResource"]
    resources = [for f in ["api", "worker", "migrate"] : "arn:aws:ecs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:task-definition/${var.name}-${f}:*"]
    condition {
      test     = "StringEquals"
      variable = "ecs:CreateAction"
      values   = ["RegisterTaskDefinition"]
    }
  }

  statement {
    sid = "EcsDeployThisCluster"
    actions = [
      "ecs:UpdateService",
      "ecs:DescribeServices",
      "ecs:RunTask",
      "ecs:DescribeTasks",
      "ecs:StopTask",
    ]
    resources = ["*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [var.cluster_arn]
    }
  }

  statement {
    sid       = "PassAppRolesOnly"
    actions   = ["iam:PassRole"]
    resources = var.passable_role_arns
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "ReadMigrateLogs"
    actions   = ["logs:GetLogEvents", "logs:FilterLogEvents"]
    resources = ["${var.migrate_log_group_arn}:*"]
  }

  # P2-08 (opt-in): start an on-demand recovery point before a migration. Deliberately NO delete/restore
  # action: the deploy role can create a point but never remove one, and the vault is the locked primary.
  dynamic "statement" {
    for_each = var.predeploy_backup_vault_arn != "" && var.predeploy_backup_role_arn != "" ? [1] : []
    content {
      sid       = "StartPreDeployRecoveryPoint"
      actions   = ["backup:StartBackupJob"]
      resources = [var.predeploy_backup_vault_arn]
    }
  }
  dynamic "statement" {
    for_each = var.predeploy_backup_vault_arn != "" && var.predeploy_backup_role_arn != "" ? [1] : []
    content {
      sid       = "DescribePreDeployRecoveryPoint"
      actions   = ["backup:DescribeBackupJob"]
      resources = ["*"] # DescribeBackupJob has no resource-level scoping
    }
  }
  dynamic "statement" {
    for_each = var.predeploy_backup_vault_arn != "" && var.predeploy_backup_role_arn != "" ? [1] : []
    content {
      sid       = "PassBackupRoleToBackupOnly"
      actions   = ["iam:PassRole"]
      resources = [var.predeploy_backup_role_arn]
      condition {
        test     = "StringEquals"
        variable = "iam:PassedToService"
        values   = ["backup.amazonaws.com"]
      }
    }
  }

  # P4-04c (opt-in): record the last verified image tag.
  dynamic "statement" {
    for_each = var.last_good_sha_parameter_arn != "" ? [1] : []
    content {
      sid       = "RecordLastGoodTag"
      actions   = ["ssm:PutParameter"]
      resources = [var.last_good_sha_parameter_arn]
    }
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}
