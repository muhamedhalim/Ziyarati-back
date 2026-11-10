# P1-04 — destructive-action and tamper alarms (audit plan §16.2).
#
# EventBridge rules on CloudTrail management events ("AWS API Call via CloudTrail"),
# delivered to the existing infra-events SNS topic (KMS-encrypted; its topic policy
# and the data key already allow events.amazonaws.com). Cost is ~0: EventBridge
# rules + SNS only, no CloudTrail -> CloudWatch Logs ingestion.
#
# REGION LIMIT (deliberate, not an oversight): IAM, STS and console-login events
# are GLOBAL and are delivered to EventBridge in us-east-1 only. This module keeps
# every alert resource in the platform region (infra/docs/DATA-RESIDENCY.md A.2b),
# so root-login and IAM-change detection are NOT covered by these rules. They are
# covered, in this region, by modules/account-baseline/security-log-alarms.tf
# (second management-only trail -> CloudWatch Logs -> metric filters). That
# module is opt-in (enable_security_log_alarms); until it is applied, root and
# IAM events are NOT alarmed anywhere.
#
# Expect noise during an approved `terraform apply`: these fire on ANY principal,
# including the apply role. That is intended - a change to these resources should
# always be visible.

locals {
  security_event_rules_all = {
    kms-key-disable-or-delete = {
      description = "CRITICAL: KMS key disabled, deletion scheduled, or alias/policy changed. Data, backups and secrets share one key - see RB-KMS (cancel-key-deletion, enable-key)"
      pattern = {
        source        = ["aws.kms"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["kms.amazonaws.com"]
          eventName   = ["DisableKey", "ScheduleKeyDeletion", "DeleteAlias", "PutKeyPolicy", "DisableKeyRotation", "DeleteImportedKeyMaterial"]
        }
      }
    }
    audit-trail-tamper = {
      description = "CRITICAL: CloudTrail stopped/deleted/reconfigured, or GuardDuty detector deleted or disabled"
      pattern = {
        source        = ["aws.cloudtrail", "aws.guardduty"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventName = [
            "StopLogging", "DeleteTrail", "UpdateTrail", "PutEventSelectors", "PutInsightSelectors",
            "DeleteDetector", "UpdateDetector", "DeleteMembers", "DisassociateFromMasterAccount",
          ]
        }
      }
    }
    backup-destruction = {
      description = "CRITICAL: backup vault, vault lock, vault access policy or recovery point deleted/changed, or a backup plan deleted"
      pattern = {
        source        = ["aws.backup"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["backup.amazonaws.com"]
          eventName = [
            "DeleteBackupVault", "DeleteBackupVaultLockConfiguration", "PutBackupVaultLockConfiguration",
            "DeleteRecoveryPoint", "DeleteBackupPlan", "DeleteBackupSelection", "DeleteBackupVaultAccessPolicy",
            "PutBackupVaultAccessPolicy", "UpdateRecoveryPointLifecycle",
          ]
        }
      }
    }
    rds-destruction = {
      description = "CRITICAL: RDS instance/snapshot/retained-backup deleted, or deletion protection switched off"
      pattern = {
        source        = ["aws.rds"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["rds.amazonaws.com"]
          eventName   = ["DeleteDBInstance", "DeleteDBSnapshot", "DeleteDBInstanceAutomatedBackup", "DeleteDBCluster", "StopDBInstanceAutomatedBackupsReplication"]
        }
      }
    }
    rds-deletion-protection-off = {
      description = "CRITICAL: ModifyDBInstance with DeletionProtection=false, or backup retention set to 0 (PITR history is destroyed)"
      pattern = {
        source        = ["aws.rds"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["rds.amazonaws.com"]
          eventName   = ["ModifyDBInstance"]
          "$or" = [
            { requestParameters = { deletionProtection = [false] } },
            { requestParameters = { backupRetentionPeriod = [0] } },
          ]
        }
      }
    }
    s3-bucket-exposure-or-purge = {
      description = "HIGH: S3 bucket policy/versioning/public-access-block/encryption/lifecycle changed or bucket deleted (documents, trail and state buckets)"
      pattern = {
        source        = ["aws.s3"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["s3.amazonaws.com"]
          eventName = [
            "PutBucketPolicy", "DeleteBucketPolicy", "DeleteBucket", "PutBucketVersioning",
            "PutBucketPublicAccessBlock", "DeleteBucketPublicAccessBlock", "PutBucketAcl",
            "DeleteBucketEncryption", "PutBucketLifecycle", "PutBucketLifecycleConfiguration",
            "PutBucketReplication", "PutBucketOwnershipControls",
            "PutBucketEncryption", "PutObjectLockConfiguration",
          ]
        }
      }
    }
    secret-deletion = {
      description = "HIGH: a Secrets Manager secret was deleted, restored, or its resource policy changed (tasks fail to start if app secrets vanish)"
      pattern = {
        source        = ["aws.secretsmanager"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["secretsmanager.amazonaws.com"]
          eventName   = ["DeleteSecret", "PutResourcePolicy", "DeleteResourcePolicy", "RemoveRegionsFromReplication"]
        }
      }
    }
    security-group-world-open = {
      description = "HIGH: security-group ingress was added (check for 0.0.0.0/0 on a port other than ALB 80/443). Fires on every ingress change, including approved applies"
      pattern = {
        source        = ["aws.ec2"]
        "detail-type" = ["AWS API Call via CloudTrail"]
        detail = {
          eventSource = ["ec2.amazonaws.com"]
          eventName   = ["AuthorizeSecurityGroupIngress", "ModifySecurityGroupRules"]
        }
      }
    }
  }

  # Filtered with a for-expression: a conditional would require both branches to share one object type.
  security_event_rules = { for k, v in local.security_event_rules_all : k => v if var.enable_security_event_rules }
}

resource "aws_cloudwatch_event_rule" "security" {
  for_each      = local.security_event_rules
  name          = "${var.name}-sec-${each.key}"
  description   = each.value.description
  event_pattern = jsonencode(each.value.pattern)
  tags          = local.tags
}

resource "aws_cloudwatch_event_target" "security" {
  for_each = local.security_event_rules
  rule     = aws_cloudwatch_event_rule.security[each.key].name
  arn      = aws_sns_topic.infra_events.arn

  # Readable e-mail subject/body instead of raw JSON: who, what, where, when.
  input_transformer {
    input_paths = {
      who    = "$.detail.userIdentity.arn"
      what   = "$.detail.eventName"
      src    = "$.detail.eventSource"
      ip     = "$.detail.sourceIPAddress"
      region = "$.detail.awsRegion"
      time   = "$.detail.eventTime"
      err    = "$.detail.errorCode"
    }
    input_template = "\"[${var.name}] SECURITY EVENT <what> on <src> by <who> from <ip> in <region> at <time> (errorCode: <err>). Runbook: audit plan section 15 / RB-KMS. If this was not you, treat as a compromise and preserve CloudTrail first.\""
  }

  depends_on = [aws_sns_topic_policy.infra_events]
}
