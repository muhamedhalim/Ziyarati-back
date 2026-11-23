# Account-level controls. One instance per AWS ACCOUNT (not per environment):
# with the recommended one-env-per-account layout every env root enables it;
# if staging and production ever share an account, enable it in one root only
# (several of these resources are account singletons).

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  tags       = merge(var.tags, { Component = "account-baseline" })
  account_id = data.aws_caller_identity.current.account_id
  trail_name = "${var.name}-trail"

  # Second, management-only trail used purely to feed CloudWatch Logs (security-log-alarms.tf).
  # Both trails may write to / encrypt with the resources below; the second is listed only when enabled,
  # so the policies are byte-identical to before while enable_security_log_alarms = false.
  security_trail_name = "${var.name}-security-trail"
  trail_arns = concat(
    ["arn:${data.aws_partition.current.partition}:cloudtrail:${var.region}:${local.account_id}:trail/${local.trail_name}"],
    var.enable_security_log_alarms ? ["arn:${data.aws_partition.current.partition}:cloudtrail:${var.region}:${local.account_id}:trail/${local.security_trail_name}"] : [],
  )
}

# ── CloudTrail (multi-region, management events, tamper-evident) ────────────
resource "aws_s3_bucket" "trail" {
  bucket        = "${var.name}-cloudtrail-${local.account_id}"
  force_destroy = false
  tags          = local.tags
}

resource "aws_s3_bucket_public_access_block" "trail" {
  bucket                  = aws_s3_bucket.trail.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "trail" {
  bucket = aws_s3_bucket.trail.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "trail" {
  bucket = aws_s3_bucket.trail.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "trail" {
  bucket = aws_s3_bucket.trail.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.trail.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "trail" {
  bucket = aws_s3_bucket.trail.id
  rule {
    id     = "retention"
    status = "Enabled"
    filter {}
    expiration {
      days = var.cloudtrail_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }
  depends_on = [aws_s3_bucket_versioning.trail]
}

data "aws_iam_policy_document" "trail_bucket" {
  statement {
    sid       = "CloudTrailAclCheck"
    actions   = ["s3:GetBucketAcl"]
    resources = [aws_s3_bucket.trail.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = local.trail_arns
    }
  }
  statement {
    sid     = "CloudTrailWrite"
    actions = ["s3:PutObject"]
    resources = concat(
      ["${aws_s3_bucket.trail.arn}/AWSLogs/${local.account_id}/*"],
      var.enable_security_log_alarms ? ["${aws_s3_bucket.trail.arn}/security/AWSLogs/${local.account_id}/*"] : [],
    )
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = local.trail_arns
    }
  }
  # Data boundary: nobody (console, CLI or a stolen role) may turn on replication
  # and copy this bucket's objects to another bucket or region.
  statement {
    sid       = "DenyReplicationConfiguration"
    effect    = "Deny"
    actions   = ["s3:PutReplicationConfiguration"]
    resources = [aws_s3_bucket.trail.arn]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.trail.arn, "${aws_s3_bucket.trail.arn}/*"]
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

resource "aws_s3_bucket_policy" "trail" {
  bucket = aws_s3_bucket.trail.id
  policy = data.aws_iam_policy_document.trail_bucket.json
}

data "aws_iam_policy_document" "trail_key" {
  statement {
    sid       = "AccountRootDelegatesToIAM"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${local.account_id}:root"]
    }
  }
  statement {
    sid       = "CloudTrailEncrypt"
    actions   = ["kms:GenerateDataKey*", "kms:DescribeKey"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = local.trail_arns
    }
  }

  # CloudWatch Logs encrypts the security log group with this key (security-log-alarms.tf).
  dynamic "statement" {
    for_each = var.enable_security_log_alarms ? [1] : []
    content {
      sid       = "CloudWatchLogsEncryptSecurityLogGroup"
      actions   = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"]
      resources = ["*"]
      principals {
        type        = "Service"
        identifiers = ["logs.${var.region}.amazonaws.com"]
      }
      condition {
        test     = "ArnEquals"
        variable = "kms:EncryptionContext:aws:logs:arn"
        values   = ["arn:${data.aws_partition.current.partition}:logs:${var.region}:${local.account_id}:log-group:${local.security_log_group_name}"]
      }
    }
  }
}

# Separate key from the data key: a compromise of app roles (which may use the
# data key) must not let anyone decrypt or tamper with the audit trail.
resource "aws_kms_key" "trail" {
  multi_region            = false
  description             = "${var.name} CloudTrail"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.trail_key.json
  tags                    = local.tags
}

resource "aws_kms_alias" "trail" {
  name          = "alias/${var.name}-cloudtrail"
  target_key_id = aws_kms_key.trail.key_id
}

resource "aws_cloudtrail" "this" {
  name                          = local.trail_name
  s3_bucket_name                = aws_s3_bucket.trail.id
  kms_key_id                    = aws_kms_key.trail.arn
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  tags                          = local.tags

  # Management events say who changed the platform; data events say who READ a
  # patient document. Scoped to the audited buckets only — account-wide S3 data
  # events would bill every ALB/Terraform/CloudTrail write as well.
  dynamic "event_selector" {
    for_each = length(var.audited_bucket_arns) > 0 ? [1] : []
    content {
      read_write_type           = "All"
      include_management_events = true
      data_resource {
        type   = "AWS::S3::Object"
        values = [for arn in var.audited_bucket_arns : "${arn}/"]
      }
    }
  }

  depends_on = [aws_s3_bucket_policy.trail]
}

# ── GuardDuty ────────────────────────────────────────────────────────────────
resource "aws_guardduty_detector" "this" {
  enable                       = true
  finding_publishing_frequency = "FIFTEEN_MINUTES"
  tags                         = local.tags
}

# High/critical findings → the env alert topic.
resource "aws_cloudwatch_event_rule" "guardduty" {
  name        = "${var.name}-guardduty-high"
  description = "GuardDuty findings with severity >= 7"
  event_pattern = jsonencode({
    source        = ["aws.guardduty"]
    "detail-type" = ["GuardDuty Finding"]
    detail        = { severity = [{ numeric = [">=", 7] }] }
  })
  tags = local.tags
}

resource "aws_cloudwatch_event_target" "guardduty" {
  rule = aws_cloudwatch_event_rule.guardduty.name
  arn  = var.alerts_topic_arn
}

# SIA-03: the same high-severity findings also page (monitoring module paging topic; its own
# topic policy admits EventBridge from this account).
resource "aws_cloudwatch_event_target" "guardduty_paging" {
  count = var.enable_paging ? 1 : 0

  rule = aws_cloudwatch_event_rule.guardduty.name
  arn  = var.paging_topic_arn

  input_transformer {
    input_paths = {
      type     = "$.detail.type"
      severity = "$.detail.severity"
      region   = "$.region"
    }
    input_template = "\"PAGE ${var.name}: GuardDuty finding <type> severity <severity> in <region>\""
  }
}

# SIA-18: GuardDuty Runtime Monitoring for ECS Fargate. AWS injects its agent as a NON-essential
# sidecar into new Fargate tasks (pulled with the execution role's AmazonECSTaskExecutionRolePolicy
# ECR rights) and creates the GuardDuty VPC endpoint itself. A task whose agent fails still runs.
# EC2 and EKS agent management stay off (the only EC2 host is the stopped-by-default bastion).
resource "aws_guardduty_detector_feature" "runtime_monitoring" {
  count = var.enable_runtime_monitoring ? 1 : 0

  detector_id = aws_guardduty_detector.this.id
  name        = "RUNTIME_MONITORING"
  status      = "ENABLED"

  additional_configuration {
    name   = "ECS_FARGATE_AGENT_MANAGEMENT"
    status = "ENABLED"
  }
  additional_configuration {
    name   = "EC2_AGENT_MANAGEMENT"
    status = "DISABLED"
  }
  additional_configuration {
    name   = "EKS_ADDON_MANAGEMENT"
    status = "DISABLED"
  }
}

data "aws_iam_policy_document" "alerts_from_events" {
  statement {
    sid       = "AllowEventBridgeGuardDuty"
    actions   = ["sns:Publish"]
    resources = [var.alerts_topic_arn]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_cloudwatch_event_rule.guardduty.arn]
    }
  }
  statement {
    sid       = "AllowCloudWatchAlarms"
    actions   = ["sns:Publish"]
    resources = [var.alerts_topic_arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = var.alerts_topic_arn
  policy = data.aws_iam_policy_document.alerts_from_events.json
}

# ── IAM Access Analyzer (external access, free) ──────────────────────────────
resource "aws_accessanalyzer_analyzer" "this" {
  analyzer_name = "${var.name}-external-access"
  type          = "ACCOUNT"
  tags          = local.tags
}

# ── Cost guardrails ──────────────────────────────────────────────────────────
resource "aws_budgets_budget" "monthly" {
  name         = "${var.name}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Track GROSS usage. With credits included, "actual" stays at $0 until the credits are gone, so the
  # 80% alert could not fire early enough to matter (AWS-COST-FORENSICS.md §7).
  cost_types {
    include_credit = false
    include_refund = false
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 50
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.budget_emails
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.budget_emails
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = var.budget_emails
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = var.budget_emails
  }

  tags = local.tags
}

resource "aws_ce_anomaly_monitor" "services" {
  name              = "${var.name}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
  tags              = local.tags
}

resource "aws_ce_anomaly_subscription" "services" {
  name             = "${var.name}-anomalies"
  frequency        = "DAILY"
  monitor_arn_list = [aws_ce_anomaly_monitor.services.arn]

  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      values        = [tostring(var.anomaly_threshold_usd)]
      match_options = ["GREATER_THAN_OR_EQUAL"]
    }
  }

  dynamic "subscriber" {
    for_each = var.budget_emails
    content {
      type    = "EMAIL"
      address = subscriber.value
    }
  }

  tags = local.tags
}
