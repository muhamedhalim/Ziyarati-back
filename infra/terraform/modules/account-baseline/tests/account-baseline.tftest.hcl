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
