# Audit boundary: CloudTrail is validated, encrypted with its own single-Region
# key, delivered to a private non-replicable bucket, and reads of the audited
# (patient-document) buckets are recorded.
#   terraform -chdir=infra/terraform/modules/account-baseline init -backend=false
#   terraform -chdir=infra/terraform/modules/account-baseline test

mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  name               = "zt-test"
  region             = "me-central-1"
  alerts_topic_arn   = "arn:aws:sns:me-central-1:123456789012:zt-test-alerts"
  monthly_budget_usd = 100
  budget_emails      = ["ops@example.test"]
  audited_bucket_arns = [
    "arn:aws:s3:::zt-test-uploads-123456789012",
  ]
}

run "trail_is_validated_encrypted_and_private" {
  command = plan

  assert {
    condition = (
      aws_cloudtrail.this.enable_log_file_validation == true &&
      aws_cloudtrail.this.is_multi_region_trail == true &&
      aws_cloudtrail.this.include_global_service_events == true
    )
    error_message = "Trail needs log-file validation, all-region coverage and global service events"
  }

  assert {
    condition     = aws_kms_key.trail.multi_region == false && aws_kms_key.trail.enable_key_rotation == true
    error_message = "The trail key must be a single-Region, rotating key"
  }

  assert {
    condition = (
      aws_s3_bucket_public_access_block.trail.block_public_acls &&
      aws_s3_bucket_public_access_block.trail.block_public_policy &&
      aws_s3_bucket_public_access_block.trail.ignore_public_acls &&
      aws_s3_bucket_public_access_block.trail.restrict_public_buckets
    )
    error_message = "All four Block Public Access settings are required on the trail bucket"
  }

  assert {
    condition = anytrue([
      for s in data.aws_iam_policy_document.trail_bucket.statement :
      s.sid == "DenyReplicationConfiguration" && contains(s.actions, "s3:PutReplicationConfiguration")
    ])
    error_message = "The trail bucket must deny replication"
  }
}

run "reads_of_audited_buckets_are_recorded" {
  command = plan

  assert {
    condition     = length(aws_cloudtrail.this.event_selector) == 1
    error_message = "Data events are expected when audited_bucket_arns is set"
  }
}

run "budget_tracks_gross_usage_and_alerts_early" {
  command = plan

  assert {
    condition     = aws_budgets_budget.monthly.cost_types[0].include_credit == false
    error_message = "The budget must exclude credits, otherwise actual spend is masked until credits run out"
  }

  assert {
    condition = (
      length([for n in aws_budgets_budget.monthly.notification : n if n.notification_type == "ACTUAL"]) == 3 &&
      length([for n in aws_budgets_budget.monthly.notification : n if n.notification_type == "FORECASTED"]) == 1
    )
    error_message = "Expected ACTUAL alerts at 50/80/100% and one FORECASTED alert"
  }

  assert {
    condition     = contains(one(one(aws_ce_anomaly_subscription.services.threshold_expression).dimension).values, "5")
    error_message = "Anomaly threshold should default to $5 (daily spend is ~$14)"
  }
}

# Root-login / IAM-change alarms must stay in the platform Region (no us-east-1 resources) and cost nothing
# until opted in.
run "security_log_alarms_are_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_cloudtrail.security) == 0 && length(aws_cloudwatch_log_group.security) == 0 && length(aws_cloudwatch_metric_alarm.security) == 0
    error_message = "enable_security_log_alarms defaults to false: no second trail, log group or alarms"
  }
}

run "security_log_alarms_cover_root_and_iam_in_region" {
  command = plan

  variables {
    enable_security_log_alarms = true
  }

  assert {
    condition = (
      aws_cloudtrail.security[0].is_multi_region_trail == true &&
      aws_cloudtrail.security[0].include_global_service_events == true &&
      aws_cloudtrail.security[0].enable_log_file_validation == true
    )
    error_message = "The security trail must be multi-Region with global events (that is how IAM/root events reach the home-Region log group)"
  }

  assert {
    condition     = length(aws_cloudtrail.security[0].event_selector) == 0 && length(aws_cloudtrail.security[0].advanced_event_selector) == 1
    error_message = "The security trail must carry management events only (advanced selector), never S3 data events"
  }

  assert {
    condition     = aws_cloudwatch_log_group.security[0].retention_in_days == 90 && startswith(aws_cloudwatch_log_group.security[0].name, "/aws/cloudtrail/zt-test")
    error_message = "The security log group must have bounded retention (90 d default) and live under the trail log-group prefix"
  }

  assert {
    condition = (
      contains(keys(aws_cloudwatch_metric_alarm.security), "root-usage") &&
      contains(keys(aws_cloudwatch_metric_alarm.security), "iam-policy-change") &&
      contains(keys(aws_cloudwatch_metric_alarm.security), "iam-identity-or-credential-change") &&
      contains(keys(aws_cloudwatch_metric_alarm.security), "console-login-without-mfa")
    )
    error_message = "Root usage, IAM policy/identity changes and MFA-less console login must each have an alarm"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.security_heartbeat[0].treat_missing_data == "breaching"
    error_message = "A stalled log feed must alarm, otherwise a silent trail looks like a quiet account"
  }
}

run "security_log_alarms_cover_console_failures_and_unauthorized_calls" {
  command = plan

  variables {
    enable_security_log_alarms = true
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.security["console-login-failures"].threshold == 3 &&
      aws_cloudwatch_metric_alarm.security["unauthorized-api-calls"].threshold == 25 &&
      aws_cloudwatch_metric_alarm.security["root-usage"].threshold == 1
    )
    error_message = "Burst alarms use their own thresholds; root/IAM alarms stay at a single event"
  }
}

# Stage 6 IAM hardening (2026-11-16): guardrail, logging, GuardDuty, log-bucket and cross-region copy alarms.
run "stage6_guardrail_alarms_exist_and_fit_the_filter_limit" {
  command = plan

  variables {
    enable_security_log_alarms = true
    protected_bucket_names     = ["zt-test-tfstate-123456789012"]
  }

  assert {
    condition = alltrue([
      for k in [
        "iam-membership-boundary-or-deletion", "admin-role-assumed", "cloudtrail-config-change",
        "guardduty-config-change", "log-bucket-policy-change", "backup-copy-or-share-change",
        "snapshot-copy-share-or-export",
      ] : contains(keys(aws_cloudwatch_metric_alarm.security), k)
    ])
    error_message = "Every Stage 6 guardrail alarm must exist (IAM membership/boundary, operator role use, CloudTrail, GuardDuty, log bucket, backup copy, snapshot copy)"
  }

  # CloudWatch Logs rejects a metric filter pattern longer than 1024 characters, and the failure only shows at apply time.
  assert {
    condition     = alltrue([for k, f in aws_cloudwatch_log_metric_filter.security : length(f.pattern) <= 1024])
    error_message = "A metric filter pattern exceeds 1024 characters: split the filter"
  }

  assert {
    condition = (
      length(regexall("zt-test-tfstate-123456789012", aws_cloudwatch_log_metric_filter.security["log-bucket-policy-change"].pattern)) == 1 &&
      length(regexall("DeleteBucketPolicy", aws_cloudwatch_log_metric_filter.security["log-bucket-policy-change"].pattern)) == 1
    )
    error_message = "The log-bucket alarm must name the extra protected bucket and watch DeleteBucketPolicy"
  }

  assert {
    condition = (
      length(regexall("StopLogging", aws_cloudwatch_log_metric_filter.security["cloudtrail-config-change"].pattern)) == 1 &&
      length(regexall("DeleteDetector", aws_cloudwatch_log_metric_filter.security["guardduty-config-change"].pattern)) == 1 &&
      length(regexall("StartCopyJob", aws_cloudwatch_log_metric_filter.security["backup-copy-or-share-change"].pattern)) == 1 &&
      length(regexall("CopyDBSnapshot", aws_cloudwatch_log_metric_filter.security["snapshot-copy-share-or-export"].pattern)) == 1 &&
      length(regexall("AddUserToGroup", aws_cloudwatch_log_metric_filter.security["iam-membership-boundary-or-deletion"].pattern)) == 1
    )
    error_message = "Each Stage 6 filter must match its own critical API names"
  }

  assert {
    condition = (
      length(regexall("zt-test-operator", aws_cloudwatch_log_metric_filter.security["admin-role-assumed"].pattern)) == 1 &&
      length(regexall("zt-test-tf-apply", aws_cloudwatch_log_metric_filter.security["admin-role-assumed"].pattern)) == 1
    )
    error_message = "The admin-role alarm must watch the operator role and the CI apply role of this environment"
  }

  assert {
    condition     = alltrue([for k, a in aws_cloudwatch_metric_alarm.security : contains(a.alarm_actions, "arn:aws:sns:me-central-1:123456789012:zt-test-alerts")])
    error_message = "Every security alarm must notify the alerts topic"
  }
}

run "stage6_legacy_admin_alarm_is_opt_in_and_names_the_user" {
  command = plan

  variables {
    enable_security_log_alarms = true
  }

  assert {
    condition     = !contains(keys(aws_cloudwatch_metric_alarm.security), "legacy-admin-user-activity")
    error_message = "The legacy-key alarm must not exist until legacy_admin_user_name is set (it would fire on every workstation call)"
  }
}

run "stage6_legacy_admin_alarm_matches_only_that_iam_user" {
  command = plan

  variables {
    enable_security_log_alarms = true
    legacy_admin_user_name     = "ziyarati-terraform"
  }

  assert {
    condition = (
      contains(keys(aws_cloudwatch_metric_alarm.security), "legacy-admin-user-activity") &&
      length(regexall("ziyarati-terraform", aws_cloudwatch_log_metric_filter.security["legacy-admin-user-activity"].pattern)) == 1 &&
      length(regexall("IAMUser", aws_cloudwatch_log_metric_filter.security["legacy-admin-user-activity"].pattern)) == 1
    )
    error_message = "The legacy-key alarm must match API calls of that IAM user only"
  }
}

run "stage6_pattern_injection_in_names_is_rejected" {
  command = plan

  variables {
    enable_security_log_alarms = true
    legacy_admin_user_name     = "x\" || $.eventName = \"*"
  }

  expect_failures = [var.legacy_admin_user_name]
}

run "p2_detection_services_are_opt_in" {
  command = plan

  assert {
    condition     = length(aws_config_configuration_recorder.this) == 0 && length(aws_securityhub_account.this) == 0 && length(aws_inspector2_enabler.ecr) == 0
    error_message = "Config, Security Hub and Inspector must stay off unless enable_detection_services is set"
  }
}

run "p2_detection_services_when_enabled_record_a_scoped_set_only" {
  command = plan

  variables {
    enable_detection_services = true
  }

  assert {
    condition     = length(aws_config_configuration_recorder.this) == 1 && one(aws_config_configuration_recorder.this[0].recording_group).all_supported == false
    error_message = "The Config recorder must be scoped, not 'all resources'"
  }

  assert {
    condition     = one(aws_securityhub_account.this).enable_default_standards == false
    error_message = "Only the explicitly subscribed standard may be enabled"
  }
}

run "p3_cost_allocation_tags_are_opt_in_and_cover_the_three_keys" {
  command = plan

  assert {
    condition     = length(aws_ce_cost_allocation_tag.this) == 0
    error_message = "Cost-allocation tags are opt-in"
  }
}

run "p3_cost_allocation_tags_when_enabled" {
  command = plan

  variables {
    enable_cost_allocation_tags = true
  }

  assert {
    condition     = toset(keys(aws_ce_cost_allocation_tag.this)) == toset(["Project", "Environment", "Component"])
    error_message = "Project, Environment and Component must be activated"
  }
}

# SIA-18 / SIA-03: runtime monitoring for Fargate only, and GuardDuty >= 7 also pages.
run "sia18_runtime_monitoring_fargate_agent_only" {
  command = plan

  variables {
    enable_runtime_monitoring = true
    enable_paging             = true
    paging_topic_arn          = "arn:aws:sns:me-central-1:123456789012:zt-test-paging"
  }

  assert {
    condition = (
      aws_guardduty_detector_feature.runtime_monitoring[0].name == "RUNTIME_MONITORING" &&
      aws_guardduty_detector_feature.runtime_monitoring[0].status == "ENABLED" &&
      anytrue([for c in aws_guardduty_detector_feature.runtime_monitoring[0].additional_configuration : c.name == "ECS_FARGATE_AGENT_MANAGEMENT" && c.status == "ENABLED"]) &&
      anytrue([for c in aws_guardduty_detector_feature.runtime_monitoring[0].additional_configuration : c.name == "EC2_AGENT_MANAGEMENT" && c.status == "DISABLED"])
    )
    error_message = "SIA-18: runtime monitoring with the managed Fargate agent, no EC2 agent"
  }

  assert {
    condition     = aws_cloudwatch_event_target.guardduty_paging[0].arn == "arn:aws:sns:me-central-1:123456789012:zt-test-paging"
    error_message = "SIA-03: GuardDuty high findings must also reach the paging topic"
  }
}

run "sia18_off_by_default" {
  command = plan

  assert {
    condition     = length(aws_guardduty_detector_feature.runtime_monitoring) == 0 && length(aws_cloudwatch_event_target.guardduty_paging) == 0
    error_message = "runtime monitoring and paging are opt-in"
  }
}
