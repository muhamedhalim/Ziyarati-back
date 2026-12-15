# ── P1-4 (specs/023): data checks on the monthly restore test ─────────────────────────────────────
# Restore testing alone only proves an instance came up. With this on, a "Restore Job State Change"
# (COMPLETED) from OUR restore testing plan starts a Lambda that runs the restore-validator ECS task
# (modules/ecs: read-only queries against the RESTORED instance) and reports the result to AWS Backup
# (PutRestoreValidationResult, visible as ValidationStatus in list-restore-jobs). A failed check or a
# validator error pages through the Lambda Errors alarm. Never touches the production instance.
# Off by default. Needs enable_restore_testing and the ECS task (ecs.enable_restore_validator).

locals {
  restore_validation = var.enable_restore_testing && var.enable_restore_validation
}

data "archive_file" "restore_validator" {
  count       = local.restore_validation ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/restore-validator/index.mjs"
  output_path = "${path.module}/.restore-validator.zip"
}

data "aws_iam_policy_document" "restore_validator_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "restore_validator" {
  count              = local.restore_validation ? 1 : 0
  name               = "${var.name}-restore-validator"
  assume_role_policy = data.aws_iam_policy_document.restore_validator_assume.json
  tags               = local.tags
}

data "aws_iam_policy_document" "restore_validator" {
  count = local.restore_validation ? 1 : 0

  statement {
    sid = "RestoreJobs"
    # Restore jobs have no resource-level permissions for these two actions.
    actions   = ["backup:DescribeRestoreJob", "backup:PutRestoreValidationResult"]
    resources = ["*"]
  }
  statement {
    sid       = "FindRestoredInstance"
    actions   = ["rds:DescribeDBInstances"]
    resources = ["arn:aws:rds:*:${data.aws_caller_identity.current.account_id}:db:*"]
  }
  statement {
    sid       = "RunValidatorTask"
    actions   = ["ecs:RunTask"]
    resources = [replace(var.restore_validator_task_definition_arn, "/:\\d+$/", ":*")]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [var.restore_validator_cluster_arn]
    }
  }
  statement {
    sid       = "WatchValidatorTask"
    actions   = ["ecs:DescribeTasks"]
    resources = ["*"]
    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [var.restore_validator_cluster_arn]
    }
  }
  statement {
    sid       = "PassOpsExecutionRole"
    actions   = ["iam:PassRole"]
    resources = [var.restore_validator_execution_role_arn]
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
  statement {
    sid       = "OwnLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.restore_validator[0].arn}:*"]
  }
}

resource "aws_iam_role_policy" "restore_validator" {
  count  = local.restore_validation ? 1 : 0
  name   = "restore-validation"
  role   = aws_iam_role.restore_validator[0].id
  policy = data.aws_iam_policy_document.restore_validator[0].json
}

resource "aws_cloudwatch_log_group" "restore_validator" {
  count             = local.restore_validation ? 1 : 0
  name              = "/aws/lambda/${var.name}-restore-validator"
  retention_in_days = 365
  kms_key_id        = var.kms_key_arn
  tags              = local.tags
}

resource "aws_lambda_function" "restore_validator" {
  count            = local.restore_validation ? 1 : 0
  function_name    = "${var.name}-restore-validator"
  role             = aws_iam_role.restore_validator[0].arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.restore_validator[0].output_path
  source_code_hash = data.archive_file.restore_validator[0].output_base64sha256
  timeout          = 900
  memory_size      = 256

  environment {
    variables = {
      RESTORE_TESTING_PLAN_ARN = aws_backup_restore_testing_plan.rds[0].arn
      PRODUCTION_DB_IDENTIFIER = element(split(":", var.rds_arn), 6)
      CLUSTER_ARN              = var.restore_validator_cluster_arn
      TASK_DEFINITION_ARN      = var.restore_validator_task_definition_arn
      SUBNET_IDS               = jsonencode(var.restore_validator_subnet_ids)
      SECURITY_GROUP_IDS       = jsonencode(var.restore_validator_security_group_ids)
      LOG_GROUP                = var.restore_validator_log_group_name
      # The restored copy must be under the same customer-managed key as production (RDS and the vault use it).
      EXPECTED_KMS_KEY_ARN = var.kms_key_arn
    }
  }

  depends_on = [aws_cloudwatch_log_group.restore_validator, aws_iam_role_policy.restore_validator]
  tags       = local.tags
}

# A failed validation throws on purpose (to page); a retry would only run the same checks again.
resource "aws_lambda_function_event_invoke_config" "restore_validator" {
  count                  = local.restore_validation ? 1 : 0
  function_name          = aws_lambda_function.restore_validator[0].function_name
  maximum_retry_attempts = 0
}

resource "aws_cloudwatch_event_rule" "restore_completed" {
  count       = local.restore_validation ? 1 : 0
  name        = "${var.name}-restore-job-completed"
  description = "P1-4: validate the data of each completed restore test"
  event_pattern = jsonencode({
    source        = ["aws.backup"]
    "detail-type" = ["Restore Job State Change"]
    detail        = { status = ["COMPLETED"] }
  })
  tags = local.tags
}

resource "aws_cloudwatch_event_target" "restore_completed" {
  count = local.restore_validation ? 1 : 0
  rule  = aws_cloudwatch_event_rule.restore_completed[0].name
  arn   = aws_lambda_function.restore_validator[0].arn
}

resource "aws_lambda_permission" "restore_completed" {
  count         = local.restore_validation ? 1 : 0
  statement_id  = "AllowRestoreCompletedRule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.restore_validator[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.restore_completed[0].arn
}

resource "aws_cloudwatch_metric_alarm" "restore_validation_failed" {
  count               = local.restore_validation ? 1 : 0
  alarm_name          = "${var.name}-critical-restore-validation-failed"
  alarm_description   = "CRITICAL | ${var.name} | P1-4: the monthly restore test's data checks failed or the validator errored. Impact: the backups may not be usable for recovery. Action: aws backup list-restore-jobs --by-created-after <date> shows ValidationStatusMessage; task logs in ${var.restore_validator_log_group_name}"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.restore_validator[0].function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = compact([var.restore_validation_alarm_topic_arn])
  ok_actions          = compact([var.restore_validation_alarm_topic_arn])
  tags                = local.tags
}
