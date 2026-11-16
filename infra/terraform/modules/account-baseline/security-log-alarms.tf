# Root-login, IAM-change and console-without-MFA alarms, entirely inside var.region.
#
# WHY NOT EventBridge: IAM, STS and console sign-in are GLOBAL services. Their CloudTrail events reach
# EventBridge only in us-east-1, and this platform deliberately has nothing there (DATA-RESIDENCY.md A.2b).
# A multi-Region trail DOES record them, and CloudTrail's CloudWatch Logs delivery puts every Region's
# events (global ones included) into one log group in the trail's home Region. So:
#
#   second trail (management only, KMS excluded) -> log group (var.region, KMS) -> metric filters -> alarms -> SNS
#
# The first trail is left alone on purpose: pointing IT at CloudWatch Logs would also ingest every S3 data
# event on the patient-document bucket (volume, cost, and object keys landing in a second place).
#
# COVERAGE (what this does and does not claim):
#   covered : root console login and any root API call; IAM user/key/role/policy/trust changes; MFA removal;
#             console login by an IAM user without MFA.
#   delay   : CloudTrail -> CloudWatch Logs is typically ~5 min, then one 5-minute alarm period. Treat as
#             detection within ~10-15 min, not real time.
#   not     : anything while var.enable_security_log_alarms = false; an attacker who can stop this trail AND
#             silence the alarms (the in-region EventBridge rule "audit-trail-tamper" in modules/monitoring and
#             the heartbeat alarm below are the second line).
#   [U]     : that global events really arrive in this log group must be confirmed once with a deliberate
#             test (infra/runbooks/security-log-alarms.md) after the first approved apply.

locals {
  security_log_group_name = "/aws/cloudtrail/${var.name}-security"

  # CIS-style filters. Each is one metric -> one alarm.
  protected_log_buckets = distinct(concat([aws_s3_bucket.trail.bucket], var.protected_bucket_names))

  legacy_admin_filter = var.legacy_admin_user_name == "" ? {} : {
    legacy-admin-user-activity = {
      description = "CRITICAL: the retired long-lived administrator IAM user (${var.legacy_admin_user_name}) made an API call. After the cutover to the MFA-gated operator role nothing legitimate uses that key: either an old workstation profile or a stolen key."
      pattern     = "{ $.userIdentity.type = \"IAMUser\" && $.userIdentity.userName = \"${var.legacy_admin_user_name}\" }"
      threshold   = 1
    }
  }

  security_log_filters = var.enable_security_log_alarms ? merge({
    root-usage = {
      description = "CRITICAL: the AWS root user signed in or made an API call. Verify it was you; if not, treat as account compromise (audit plan scenario U)."
      pattern     = "{ $.userIdentity.type = \"Root\" && $.userIdentity.invokedBy NOT EXISTS && $.eventType != \"AwsServiceEvent\" }"
      threshold   = 1
    }
    console-login-without-mfa = {
      description = "HIGH: an IAM user signed in to the console without MFA."
      pattern     = "{ $.eventName = \"ConsoleLogin\" && $.additionalEventData.MFAUsed != \"Yes\" && $.userIdentity.type = \"IAMUser\" && $.responseElements.ConsoleLogin = \"Success\" }"
      threshold   = 1
    }
    iam-identity-or-credential-change = {
      description = "HIGH: IAM user/role/access key/login profile/trust policy/MFA device/OIDC provider changed. Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"iam.amazonaws.com\" && ($.eventName = \"CreateUser\" || $.eventName = \"CreateAccessKey\" || $.eventName = \"UpdateAccessKey\" || $.eventName = \"CreateLoginProfile\" || $.eventName = \"UpdateLoginProfile\" || $.eventName = \"CreateRole\" || $.eventName = \"UpdateAssumeRolePolicy\" || $.eventName = \"DeactivateMFADevice\" || $.eventName = \"DeleteVirtualMFADevice\" || $.eventName = \"CreateOpenIDConnectProvider\" || $.eventName = \"UpdateOpenIDConnectProviderThumbprint\") }"
      threshold   = 1
    }
    iam-policy-change = {
      description = "HIGH: an IAM policy was created, versioned, attached, detached or deleted. Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"iam.amazonaws.com\" && ($.eventName = \"DeleteGroupPolicy\" || $.eventName = \"DeleteRolePolicy\" || $.eventName = \"DeleteUserPolicy\" || $.eventName = \"PutGroupPolicy\" || $.eventName = \"PutRolePolicy\" || $.eventName = \"PutUserPolicy\" || $.eventName = \"CreatePolicy\" || $.eventName = \"DeletePolicy\" || $.eventName = \"CreatePolicyVersion\" || $.eventName = \"DeletePolicyVersion\" || $.eventName = \"SetDefaultPolicyVersion\" || $.eventName = \"AttachRolePolicy\" || $.eventName = \"DetachRolePolicy\" || $.eventName = \"AttachUserPolicy\" || $.eventName = \"DetachUserPolicy\" || $.eventName = \"AttachGroupPolicy\" || $.eventName = \"DetachGroupPolicy\") }"
      threshold   = 1
    }
    # ── Stage 6 / IAM hardening (2026-11-16): guardrail and exfiltration changes ───────────────────────────
    # A CloudWatch Logs metric filter pattern is limited to 1024 characters: keep each one short and split
    # rather than grow it (tests/account-baseline.tftest.hcl asserts the limit).
    iam-membership-boundary-or-deletion = {
      description = "CRITICAL: IAM group membership, permissions boundary, user/role/key/login-profile deletion, OIDC provider or account password policy changed. Group membership is how the admin group and the MFA gate are bypassed. Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"iam.amazonaws.com\" && ($.eventName = \"AddUserToGroup\" || $.eventName = \"RemoveUserFromGroup\" || $.eventName = \"CreateGroup\" || $.eventName = \"DeleteGroup\" || $.eventName = \"DeleteUser\" || $.eventName = \"DeleteRole\" || $.eventName = \"DeleteAccessKey\" || $.eventName = \"DeleteLoginProfile\" || $.eventName = \"EnableMFADevice\" || $.eventName = \"PutUserPermissionsBoundary\" || $.eventName = \"PutRolePermissionsBoundary\" || $.eventName = \"DeleteUserPermissionsBoundary\" || $.eventName = \"DeleteRolePermissionsBoundary\" || $.eventName = \"DeleteOpenIDConnectProvider\" || $.eventName = \"AddClientIDToOpenIDConnectProvider\" || $.eventName = \"RemoveClientIDFromOpenIDConnectProvider\" || $.eventName = \"UpdateAccountPasswordPolicy\" || $.eventName = \"DeleteAccountPasswordPolicy\") }"
      threshold   = 1
    }
    admin-role-assumed = {
      description = "HIGH: the MFA-gated operator role was assumed, or the CI apply role was assumed through GitHub OIDC. Every use of administrator power is announced; confirm each one was you or a reviewed apply."
      pattern     = "{ ($.eventName = \"AssumeRole\" && $.requestParameters.roleArn = \"*:role/${var.name}-operator\") || ($.eventName = \"AssumeRoleWithWebIdentity\" && $.requestParameters.roleArn = \"*:role/${var.name}-tf-apply\") }"
      threshold   = 1
    }
    cloudtrail-config-change = {
      description = "CRITICAL: CloudTrail was stopped, deleted, re-pointed or had its event selectors changed. Log-based copy of the in-region EventBridge rule audit-trail-tamper, so one path failing does not blind the other. Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"cloudtrail.amazonaws.com\" && ($.eventName = \"StopLogging\" || $.eventName = \"DeleteTrail\" || $.eventName = \"UpdateTrail\" || $.eventName = \"PutEventSelectors\" || $.eventName = \"PutInsightSelectors\" || $.eventName = \"PutEventConfiguration\") }"
      threshold   = 1
    }
    guardduty-config-change = {
      description = "CRITICAL: GuardDuty detector deleted or changed, members removed, findings archived, or trusted-IP / suppression filters created or changed (the usual ways to silence it). Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"guardduty.amazonaws.com\" && ($.eventName = \"DeleteDetector\" || $.eventName = \"UpdateDetector\" || $.eventName = \"DeleteMembers\" || $.eventName = \"DisassociateFromMasterAccount\" || $.eventName = \"DisassociateFromAdministratorAccount\" || $.eventName = \"DisableOrganizationAdminAccount\" || $.eventName = \"StopMonitoringMembers\" || $.eventName = \"ArchiveFindings\" || $.eventName = \"CreateFilter\" || $.eventName = \"UpdateFilter\" || $.eventName = \"CreateIPSet\" || $.eventName = \"UpdateIPSet\" || $.eventName = \"DeleteIPSet\" || $.eventName = \"CreateThreatIntelSet\" || $.eventName = \"UpdateThreatIntelSet\") }"
      threshold   = 1
    }
    log-bucket-policy-change = {
      description = "CRITICAL: policy, ACL, Block Public Access, ownership, versioning, encryption, lifecycle, object lock or replication of the CloudTrail bucket (or a bucket in protected_bucket_names) changed, or the bucket was deleted. This is how an attacker makes the audit trail deletable or readable. Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"s3.amazonaws.com\" && ($.eventName = \"PutBucketPolicy\" || $.eventName = \"DeleteBucketPolicy\" || $.eventName = \"PutBucketAcl\" || $.eventName = \"PutBucketPublicAccessBlock\" || $.eventName = \"DeletePublicAccessBlock\" || $.eventName = \"PutBucketOwnershipControls\" || $.eventName = \"DeleteBucketOwnershipControls\" || $.eventName = \"PutBucketVersioning\" || $.eventName = \"PutBucketEncryption\" || $.eventName = \"DeleteBucketEncryption\" || $.eventName = \"PutBucketLifecycle\" || $.eventName = \"PutBucketLifecycleConfiguration\" || $.eventName = \"DeleteBucketLifecycle\" || $.eventName = \"PutObjectLockConfiguration\" || $.eventName = \"PutBucketReplication\" || $.eventName = \"DeleteBucketReplication\" || $.eventName = \"DeleteBucket\") && (${join(" || ", [for b in local.protected_log_buckets : "$.requestParameters.bucketName = \"${b}\""])}) }"
      threshold   = 1
    }
    backup-copy-or-share-change = {
      description = "CRITICAL: a backup vault was created, a backup plan created or changed (a plan edit is how a cross-region copy rule is added), a copy job started by a person, or a vault access policy set. Scheduled copies run by AWS Backup itself are excluded. Fires on approved Terraform applies too."
      pattern     = "{ $.eventSource = \"backup.amazonaws.com\" && $.userIdentity.type != \"AWSService\" && ($.eventName = \"StartCopyJob\" || $.eventName = \"CreateBackupVault\" || $.eventName = \"CreateLogicallyAirGappedBackupVault\" || $.eventName = \"CreateBackupPlan\" || $.eventName = \"UpdateBackupPlan\" || $.eventName = \"PutBackupVaultAccessPolicy\" || $.eventName = \"StartRestoreJob\") }"
      threshold   = 1
    }
    snapshot-copy-share-or-export = {
      description = "CRITICAL: an RDS or EBS snapshot was copied, shared with another account, exported, or a cross-region read replica or automated-backup replication was created; or S3 replication was configured. These move patient data out of the approved region and account. Fires on approved Terraform applies too."
      pattern     = "{ ($.eventSource = \"rds.amazonaws.com\" && ($.eventName = \"CopyDBSnapshot\" || $.eventName = \"CopyDBClusterSnapshot\" || $.eventName = \"ModifyDBSnapshotAttribute\" || $.eventName = \"ModifyDBClusterSnapshotAttribute\" || $.eventName = \"StartExportTask\" || $.eventName = \"CreateDBInstanceReadReplica\" || $.eventName = \"StartDBInstanceAutomatedBackupsReplication\")) || ($.eventSource = \"ec2.amazonaws.com\" && ($.eventName = \"CopySnapshot\" || $.eventName = \"ModifySnapshotAttribute\" || $.eventName = \"CopyImage\" || $.eventName = \"ModifyImageAttribute\")) || ($.eventSource = \"s3.amazonaws.com\" && ($.eventName = \"PutBucketReplication\")) }"
      threshold   = 1
    }
    console-login-failures = {
      description = "HIGH: repeated failed AWS console sign-ins (password guessing against an IAM user). Threshold var.console_login_failure_threshold per 5 min."
      pattern     = "{ $.eventName = \"ConsoleLogin\" && $.responseElements.ConsoleLogin = \"Failure\" }"
      threshold   = var.console_login_failure_threshold
    }
    unauthorized-api-calls = {
      description = "MEDIUM: a burst of AccessDenied / UnauthorizedOperation API calls (a stolen credential probing what it may do, or a broken deployment). Threshold var.unauthorized_api_call_threshold per 5 min; tune after the first weeks of data."
      pattern     = "{ $.errorCode = \"*UnauthorizedOperation\" || $.errorCode = \"AccessDenied*\" }"
      threshold   = var.unauthorized_api_call_threshold
    }
  }, local.legacy_admin_filter) : {}
}

resource "aws_cloudwatch_log_group" "security" {
  count             = var.enable_security_log_alarms ? 1 : 0
  name              = local.security_log_group_name
  retention_in_days = var.security_log_retention_days
  kms_key_id        = aws_kms_key.trail.arn
  tags              = local.tags
}

data "aws_iam_policy_document" "cloudtrail_logs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

data "aws_iam_policy_document" "cloudtrail_logs_write" {
  count = var.enable_security_log_alarms ? 1 : 0
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.security[0].arn}:*"]
  }
}

resource "aws_iam_role" "cloudtrail_logs" {
  count              = var.enable_security_log_alarms ? 1 : 0
  name               = "${var.name}-cloudtrail-to-logs"
  assume_role_policy = data.aws_iam_policy_document.cloudtrail_logs_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy" "cloudtrail_logs" {
  count  = var.enable_security_log_alarms ? 1 : 0
  name   = "write-security-log-group"
  role   = aws_iam_role.cloudtrail_logs[0].id
  policy = data.aws_iam_policy_document.cloudtrail_logs_write[0].json
}

resource "aws_cloudtrail" "security" {
  count                         = var.enable_security_log_alarms ? 1 : 0
  name                          = local.security_trail_name
  s3_bucket_name                = aws_s3_bucket.trail.id
  s3_key_prefix                 = "security"
  kms_key_id                    = aws_kms_key.trail.arn
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  cloud_watch_logs_group_arn    = "${aws_cloudwatch_log_group.security[0].arn}:*"
  cloud_watch_logs_role_arn     = aws_iam_role.cloudtrail_logs[0].arn
  tags                          = local.tags

  # Management events only (no S3 data events -> no object keys in this log group), and KMS excluded:
  # every secret/S3/RDS-backup read is a kms:Decrypt call and would dominate ingestion. KMS tampering
  # (DisableKey, ScheduleKeyDeletion, ...) is alarmed by the in-region EventBridge rule in modules/monitoring.
  advanced_event_selector {
    name = "management-events-without-kms"
    field_selector {
      field  = "eventCategory"
      equals = ["Management"]
    }
    field_selector {
      field      = "eventSource"
      not_equals = ["kms.amazonaws.com"]
    }
  }

  depends_on = [aws_s3_bucket_policy.trail, aws_iam_role_policy.cloudtrail_logs]
}

resource "aws_cloudwatch_log_metric_filter" "security" {
  for_each       = local.security_log_filters
  name           = "${var.name}-sec-${each.key}"
  log_group_name = aws_cloudwatch_log_group.security[0].name
  pattern        = each.value.pattern

  metric_transformation {
    name          = "${var.name}-sec-${each.key}"
    namespace     = "${var.name}/Security"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "security" {
  for_each            = local.security_log_filters
  alarm_name          = "${var.name}-sec-${each.key}"
  alarm_description   = each.value.description
  namespace           = "${var.name}/Security"
  metric_name         = aws_cloudwatch_log_metric_filter.security[each.key].metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alerts_topic_arn]
  tags                = local.tags
}

# Silence is the failure mode of a log-based alarm: if the trail stops delivering, nothing fires. This alarm
# turns "no CloudTrail events reached the log group for 2 hours" into a notification. A live AWS account
# produces management events constantly; zero for two hours means the delivery is broken.
resource "aws_cloudwatch_log_metric_filter" "security_heartbeat" {
  count          = var.enable_security_log_alarms ? 1 : 0
  name           = "${var.name}-sec-heartbeat"
  log_group_name = aws_cloudwatch_log_group.security[0].name
  pattern        = "{ $.eventVersion = * }"

  metric_transformation {
    name          = "${var.name}-sec-heartbeat"
    namespace     = "${var.name}/Security"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "security_heartbeat" {
  count               = var.enable_security_log_alarms ? 1 : 0
  alarm_name          = "${var.name}-sec-log-delivery-stalled"
  alarm_description   = "HIGH: no CloudTrail events reached the security log group for 2 hours. Root/IAM alarms are BLIND while this is firing - check the ${local.security_trail_name} trail (GetTrailStatus) and the cloudtrail-to-logs role."
  namespace           = "${var.name}/Security"
  metric_name         = aws_cloudwatch_log_metric_filter.security_heartbeat[0].metric_transformation[0].name
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [var.alerts_topic_arn]
  tags                = local.tags
}
