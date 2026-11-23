# SIA-03 — a paging channel separate from the email alert topic.
#
# The alert topic (main.tf) mails every alarm. Paging must reach a phone for the few alarms that
# mean "act now": every `<name>-critical-*` alarm, every `<name>-sec-*` CloudTrail guardrail alarm
# (account-baseline) and GuardDuty findings of severity >= 7 (account-baseline adds that target).
#
# No alarm definition changes: an EventBridge rule watches alarm STATE CHANGES by name prefix, so a
# new critical-* alarm pages automatically. Endpoints come from var.paging_endpoints (phone numbers
# are personal data: pass them with TF_VAR_paging_endpoints, never in a committed tfvars file).
# With no endpoint the topic and rule still exist, so the wiring can be tested before a number is set.

resource "aws_sns_topic" "paging" {
  count = var.enable_paging ? 1 : 0

  name              = "${var.name}-paging"
  kms_master_key_id = var.kms_key_arn
  tags              = local.tags
}

resource "aws_sns_topic_subscription" "paging" {
  # Only the NUMBER of endpoints is revealed to the plan; the endpoints themselves stay sensitive.
  count = var.enable_paging ? nonsensitive(length(var.paging_endpoints)) : 0

  topic_arn = aws_sns_topic.paging[0].arn
  protocol  = var.paging_endpoints[count.index].protocol
  endpoint  = var.paging_endpoints[count.index].endpoint
}

resource "aws_cloudwatch_event_rule" "paging_alarms" {
  count = var.enable_paging ? 1 : 0

  name        = "${var.name}-page-on-critical-alarm"
  description = "SIA-03: page when a critical-* or sec-* alarm enters ALARM"
  event_pattern = jsonencode({
    source        = ["aws.cloudwatch"]
    "detail-type" = ["CloudWatch Alarm State Change"]
    detail = {
      alarmName = [
        { prefix = "${var.name}-critical-" },
        { prefix = "${var.name}-sec-" },
      ]
      state = { value = ["ALARM"] }
    }
  })
  tags = local.tags
}

resource "aws_cloudwatch_event_target" "paging_alarms" {
  count = var.enable_paging ? 1 : 0

  rule = aws_cloudwatch_event_rule.paging_alarms[0].name
  arn  = aws_sns_topic.paging[0].arn

  # A short, phone-sized message instead of the raw event JSON.
  input_transformer {
    input_paths = {
      alarm  = "$.detail.alarmName"
      reason = "$.detail.state.reason"
      time   = "$.time"
    }
    input_template = "\"PAGE ${var.name}: <alarm> is ALARM at <time>. <reason>\""
  }
}

data "aws_iam_policy_document" "paging" {
  count = var.enable_paging ? 1 : 0

  statement {
    sid       = "AllowEventBridgePaging"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.paging[0].arn]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.paging.account_id]
    }
  }
}

data "aws_caller_identity" "paging" {}

resource "aws_sns_topic_policy" "paging" {
  count = var.enable_paging ? 1 : 0

  arn    = aws_sns_topic.paging[0].arn
  policy = data.aws_iam_policy_document.paging[0].json
}
