# P2-8 / SEC-05 (infra audit 2026-11-13): findings, not just logs. Off by default because it adds a recurring
# bill (estimate USD 10-25/month: Config items + Security Hub checks + Inspector ECR scans; confirm in the pricing
# calculator) and Security Hub is noisy until its findings are triaged once.
#   - AWS Config: a SCOPED recorder (identity, storage, database, network edge, keys), not "all resources".
#   - Security Hub: the AWS Foundational Security Best Practices standard only.
#   - Inspector: ECR image scanning (continuous, replaces the basic push scan's blind spot for new CVEs).
# If an AWS Config recorder already exists in this account, import it first (aws configservice
# describe-configuration-recorders): an account can hold only one per Region.

resource "aws_s3_bucket" "config" {
  count = var.enable_detection_services ? 1 : 0

  bucket        = "${var.name}-config-${local.account_id}"
  force_destroy = false
  tags          = local.tags
}

resource "aws_s3_bucket_public_access_block" "config" {
  count = var.enable_detection_services ? 1 : 0

  bucket                  = aws_s3_bucket.config[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

data "aws_iam_policy_document" "config_bucket" {
  count = var.enable_detection_services ? 1 : 0

  statement {
    sid       = "AWSConfigBucketPermissionsCheck"
    actions   = ["s3:GetBucketAcl", "s3:ListBucket"]
    resources = [aws_s3_bucket.config[0].arn]
    principals {
      type        = "Service"
      identifiers = ["config.amazonaws.com"]
    }
  }
  statement {
    sid       = "AWSConfigBucketDelivery"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.config[0].arn}/AWSLogs/${local.account_id}/Config/*"]
    principals {
      type        = "Service"
      identifiers = ["config.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }
  }
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.config[0].arn, "${aws_s3_bucket.config[0].arn}/*"]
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

resource "aws_s3_bucket_policy" "config" {
  count = var.enable_detection_services ? 1 : 0

  bucket = aws_s3_bucket.config[0].id
  policy = data.aws_iam_policy_document.config_bucket[0].json
}

data "aws_iam_policy_document" "config_assume" {
  count = var.enable_detection_services ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["config.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "config" {
  count = var.enable_detection_services ? 1 : 0

  name               = "${var.name}-config"
  assume_role_policy = data.aws_iam_policy_document.config_assume[0].json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "config" {
  count = var.enable_detection_services ? 1 : 0

  role       = aws_iam_role.config[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWS_ConfigRole"
}

resource "aws_config_configuration_recorder" "this" {
  count = var.enable_detection_services ? 1 : 0

  name     = "${var.name}-recorder"
  role_arn = aws_iam_role.config[0].arn

  recording_group {
    all_supported                 = false
    include_global_resource_types = false
    resource_types = [
      "AWS::IAM::Role",
      "AWS::IAM::Policy",
      "AWS::IAM::User",
      "AWS::S3::Bucket",
      "AWS::RDS::DBInstance",
      "AWS::KMS::Key",
      "AWS::EC2::SecurityGroup",
      "AWS::EC2::VPC",
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
      "AWS::ECS::Cluster",
      "AWS::ECS::Service",
    ]
  }
}

resource "aws_config_delivery_channel" "this" {
  count = var.enable_detection_services ? 1 : 0

  name           = "${var.name}-delivery"
  s3_bucket_name = aws_s3_bucket.config[0].bucket

  depends_on = [aws_config_configuration_recorder.this, aws_s3_bucket_policy.config]
}

resource "aws_config_configuration_recorder_status" "this" {
  count = var.enable_detection_services ? 1 : 0

  name       = aws_config_configuration_recorder.this[0].name
  is_enabled = true

  depends_on = [aws_config_delivery_channel.this]
}

resource "aws_securityhub_account" "this" {
  count = var.enable_detection_services ? 1 : 0

  enable_default_standards = false
  auto_enable_controls     = true

  depends_on = [aws_config_configuration_recorder_status.this]
}

resource "aws_securityhub_standards_subscription" "foundational" {
  count = var.enable_detection_services ? 1 : 0

  standards_arn = "arn:${data.aws_partition.current.partition}:securityhub:${var.region}::standards/aws-foundational-security-best-practices/v/1.0.0"

  depends_on = [aws_securityhub_account.this]
}

resource "aws_inspector2_enabler" "ecr" {
  count = var.enable_detection_services ? 1 : 0

  account_ids    = [local.account_id]
  resource_types = ["ECR"]
}

# ── P3-1 / COST-01: cost-allocation tags ─────────────────────────────────────
# Without these, Cost Explorer cannot split spend by environment or component. Free to activate; takes effect for
# NEW usage (tags are not back-filled) and appears in Cost Explorer within about a day. The keys already exist
# in the account as Inactive (aws ce list-cost-allocation-tags), which is what lets this resource activate them.
# Enable from ONE root per account (staging shares the production account).
resource "aws_ce_cost_allocation_tag" "this" {
  for_each = var.enable_cost_allocation_tags ? toset(var.cost_allocation_tag_keys) : toset([])

  tag_key = each.value
  status  = "Active"
}
