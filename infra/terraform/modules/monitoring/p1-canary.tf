# ── A9: external availability canary (P1-5 / MON-04 / HLT-01) ───────────────
# Calls the PUBLIC health and readiness URLs every 5 minutes, so it exercises DNS, TLS, the WAF, the ALB
# and the database/Redis readiness check the way a user would. Readiness is the check the ALB deliberately
# does not use (a Redis blip must not take tasks out of service), so nothing else probes it after a deploy.
# Off by default; about USD 10/month at a 5-minute schedule. Needs: aws synthetics describe-runtime-versions
# to confirm var.canary_runtime_version is still offered.

data "archive_file" "canary" {
  count       = var.enable_synthetics_canary ? 1 : 0
  type        = "zip"
  output_path = "${path.module}/.canary.zip"
  source {
    filename = "nodejs/node_modules/canary.js"
    content  = <<-JS
      const https = require('https');
      const log = require('SyntheticsLogger');

      const host = process.env.CANARY_HOST;
      const paths = (process.env.CANARY_PATHS || '').split(',').filter(Boolean);

      function get(path) {
        return new Promise((resolve, reject) => {
          const req = https.get({ host, path, timeout: 10000, headers: { 'user-agent': 'zt-synthetics' } }, (res) => {
            res.resume();
            res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(path + ' returned ' + res.statusCode))));
          });
          req.on('timeout', () => req.destroy(new Error(path + ' timed out')));
          req.on('error', reject);
        });
      }

      exports.handler = async () => {
        for (const p of paths) {
          log.info('GET ' + p);
          await get(p);
        }
      };
    JS
  }
}

data "aws_iam_policy_document" "canary_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_s3_bucket" "canary" {
  count         = var.enable_synthetics_canary ? 1 : 0
  bucket        = "${var.name}-canary-${data.aws_caller_identity.current.account_id}"
  force_destroy = true
  tags          = local.tags
}

resource "aws_s3_bucket_public_access_block" "canary" {
  count                   = var.enable_synthetics_canary ? 1 : 0
  bucket                  = aws_s3_bucket.canary[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "canary" {
  count  = var.enable_synthetics_canary ? 1 : 0
  bucket = aws_s3_bucket.canary[0].id
  rule {
    id     = "expire-run-artifacts"
    status = "Enabled"
    filter {}
    expiration {
      days = 14
    }
  }
}

resource "aws_iam_role" "canary" {
  count              = var.enable_synthetics_canary ? 1 : 0
  name               = "${var.name}-canary"
  assume_role_policy = data.aws_iam_policy_document.canary_assume.json
  tags               = local.tags
}

data "aws_iam_policy_document" "canary" {
  count = var.enable_synthetics_canary ? 1 : 0
  statement {
    actions   = ["s3:PutObject", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.canary[0].arn, "${aws_s3_bucket.canary[0].arn}/*"]
  }
  statement {
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/cwsyn-*"]
  }
  statement {
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["CloudWatchSynthetics"]
    }
  }
}

resource "aws_iam_role_policy" "canary" {
  count  = var.enable_synthetics_canary ? 1 : 0
  name   = "canary"
  role   = aws_iam_role.canary[0].id
  policy = data.aws_iam_policy_document.canary[0].json
}

resource "aws_synthetics_canary" "api" {
  count                = var.enable_synthetics_canary ? 1 : 0
  name                 = substr("${var.name}-api", 0, 21) # Synthetics names are limited to 21 characters
  artifact_s3_location = "s3://${aws_s3_bucket.canary[0].bucket}/"
  execution_role_arn   = aws_iam_role.canary[0].arn
  handler              = "canary.handler"
  zip_file             = data.archive_file.canary[0].output_path
  runtime_version      = var.canary_runtime_version
  start_canary         = true

  schedule {
    expression = "rate(5 minutes)"
  }

  run_config {
    timeout_in_seconds = 60
    environment_variables = {
      CANARY_HOST  = var.api_domain
      CANARY_PATHS = "${var.canary_health_path},${var.canary_readiness_path}"
    }
  }

  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "canary_failing" {
  count = var.enable_synthetics_canary && !var.minimal_alarms ? 1 : 0

  alarm_name          = "${var.name}-critical-external-availability"
  alarm_description   = "${local.alarm_description_prefix["critical-external-availability"]}A9 / MON-04: the external canary failed on 2 of the last 3 runs (health or readiness endpoint). From outside, users cannot use the API. Check the ALB, WAF, readiness (database/Redis) and the latest deploy."
  namespace           = "CloudWatchSynthetics"
  metric_name         = "SuccessPercent"
  statistic           = "Average"
  dimensions          = { CanaryName = aws_synthetics_canary.api[0].name }
  comparison_operator = "LessThanThreshold"
  threshold           = 100
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions["critical-external-availability"]
  ok_actions          = local.ok_actions["critical-external-availability"]
  tags                = local.tags
}
