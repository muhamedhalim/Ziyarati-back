# Alarm/alerting rules that must not silently disappear.
#   terraform -chdir=infra/terraform/modules/monitoring init -backend=false
#   terraform -chdir=infra/terraform/modules/monitoring test

mock_provider "aws" {
  source = "../../testing/aws"
}

variables {
  name                       = "zt-test"
  environment                = "production"
  region                     = "eu-central-1"
  alert_emails               = ["ops@example.test"]
  kms_key_arn                = "arn:aws:kms:eu-central-1:123456789012:key/11111111-2222-3333-4444-555555555555"
  alb_arn_suffix             = "app/zt-test/abc"
  target_group_arn_suffix    = "targetgroup/zt-test/abc"
  cluster_name               = "zt-test"
  api_service_name           = "zt-test-api"
  worker_service_name        = "zt-test-worker"
  api_min_count              = 2
  api_log_group_name         = "/ziyaratech/test/api"
  worker_log_group_name      = "/ziyaratech/test/worker"
  rds_identifier             = "zt-test-pg"
  rds_max_connections        = 300
  rds_allocated_storage_gb   = 50
  redis_replication_group_id = "zt-test-valkey"
  redis_num_cache_clusters   = 2
  ses_feedback_dlq_name      = "zt-test-ses-feedback-dlq"
  api_domain                 = "api.example.test"
}

run "unknown_send_outcomes_are_alerted" {
  command = plan

  assert {
    condition     = contains(keys(aws_cloudwatch_log_metric_filter.json), "api-send-outcome-unknown") && contains(keys(aws_cloudwatch_log_metric_filter.json), "worker-send-outcome-unknown")
    error_message = "whatsapp.send.uncertain must be counted from both api and worker logs"
  }

  assert {
    condition     = contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-send-outcome-unknown")
    error_message = "A burst of unknown WhatsApp send outcomes must raise an alarm"
  }
}

run "backup_failures_are_alerted" {
  command = plan

  assert {
    condition = alltrue([
      for k in ["backup-job-failed", "backup-copy-failed", "backup-restore-failed"] :
      contains(keys(aws_cloudwatch_event_rule.infra), k)
    ])
    error_message = "A failed backup, copy or restore must raise an alert (P2-01)"
  }

  assert {
    condition     = contains(jsondecode(aws_cloudwatch_event_rule.infra["backup-job-failed"].event_pattern).detail.state, "FAILED") && contains(jsondecode(aws_cloudwatch_event_rule.infra["backup-job-failed"].event_pattern).detail.state, "EXPIRED")
    error_message = "backup-job-failed must match FAILED and EXPIRED states"
  }
}

run "backup_freshness_alarm_is_opt_in" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.backup_freshness) == 0
    error_message = "The freshness alarm must stay off until the metric is verified (it would alarm permanently otherwise)"
  }
}

run "backup_freshness_alarm_covers_26_hours_and_breaches_on_silence" {
  command = plan

  variables {
    enable_backup_freshness_alarm = true
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.backup_freshness[0].evaluation_periods == 26 &&
      aws_cloudwatch_metric_alarm.backup_freshness[0].datapoints_to_alarm == 26 &&
      aws_cloudwatch_metric_alarm.backup_freshness[0].treat_missing_data == "breaching"
    )
    error_message = "Silence (no completed backup for 26 h) must alarm"
  }
}

# Infra readiness P0-6: AWS publishes NumberOfBackupJobsCompleted per ResourceType + BackupVaultName; the alarm
# must watch exactly the series it is given (a series AWS never publishes = missing = permanent ALARM).
run "backup_freshness_alarm_watches_the_published_series" {
  command = plan

  variables {
    enable_backup_freshness_alarm = true
    backup_freshness_dimensions   = { ResourceType = "RDS", BackupVaultName = "zt-test-primary" }
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.backup_freshness[0].dimensions == tomap({ ResourceType = "RDS", BackupVaultName = "zt-test-primary" })
    error_message = "The freshness alarm must carry the RDS / primary-vault dimensions"
  }
}

run "rds_latency_and_every_valkey_node_replication_lag_are_alarmed" {
  command = plan

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.simple["warning-rds-read-latency"].extended_statistic == "p90" &&
      aws_cloudwatch_metric_alarm.simple["warning-rds-read-latency"].threshold == 0.02 &&
      aws_cloudwatch_metric_alarm.simple["warning-rds-write-latency"].metric_name == "WriteLatency" &&
      aws_cloudwatch_metric_alarm.simple["warning-rds-write-latency"].evaluation_periods == 5
    )
    error_message = "RDS read/write latency must be alarmed (p90 > 20 ms for 5 min by default)"
  }

  assert {
    condition = alltrue([
      for node in ["zt-test-valkey-001", "zt-test-valkey-002"] :
      contains(keys(aws_cloudwatch_metric_alarm.p1), "warning-redis-replication-lag-${node}")
    ])
    error_message = "Replication lag must be watched on every node: after a failover the original primary is the replica"
  }
}

run "security_event_rules_exist_and_are_regional" {
  command = plan

  assert {
    condition = alltrue([
      for k in ["kms-key-disable-or-delete", "audit-trail-tamper", "backup-destruction", "rds-destruction", "rds-deletion-protection-off"] :
      contains(keys(aws_cloudwatch_event_rule.security), k)
    ])
    error_message = "Destructive-action alarms (P1-04) must exist"
  }

  assert {
    condition = alltrue([
      for k, r in aws_cloudwatch_event_rule.security :
      !strcontains(r.event_pattern, "iam.amazonaws.com") && !strcontains(r.event_pattern, "signin.amazonaws.com")
    ])
    error_message = "Global IAM/sign-in events never reach this Region's EventBridge; those alarms live in account-baseline (security-log-alarms.tf), not here"
  }
}

run "security_event_rules_can_be_switched_off" {
  command = plan

  variables {
    enable_security_event_rules = false
  }

  assert {
    condition     = length(aws_cloudwatch_event_rule.security) == 0
    error_message = "enable_security_event_rules=false must remove the rules"
  }
}

run "operational_alarms_exist_by_default" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.simple) > 0 && length(aws_cloudwatch_metric_alarm.alb_5xx_rate) == 2 && length(aws_cloudwatch_metric_alarm.logs) > 0
    error_message = "Production behaviour: the operational alarm catalogue must exist unless minimal_alarms is set"
  }
}

run "minimal_alarms_removes_the_catalogue_for_on_demand_environments" {
  command = plan

  variables {
    minimal_alarms = true
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.simple) == 0 && length(aws_cloudwatch_metric_alarm.alb_5xx_rate) == 0 && length(aws_cloudwatch_metric_alarm.logs) == 0 && length(aws_cloudwatch_metric_alarm.waf_rate_rule) == 0
    error_message = "minimal_alarms must create no catalogue alarm (billed per month; a stopped stack reads as breaching)"
  }
}

# R0-5: the reconciliation heartbeat needs a window that survives a late run and a freshly created filter.
run "provider_reconcile_alarm_has_a_30_hour_window" {
  command = plan

  variables {
    enable_provider_reconcile_alarm = true
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.provider_reconcile_missing[0].period == 21600 &&
      aws_cloudwatch_metric_alarm.provider_reconcile_missing[0].evaluation_periods == 5 &&
      aws_cloudwatch_metric_alarm.provider_reconcile_missing[0].datapoints_to_alarm == 5 &&
      aws_cloudwatch_metric_alarm.provider_reconcile_missing[0].treat_missing_data == "breaching"
    )
    error_message = "The daily 03:00 UTC run must stay inside a 30 h window (5 x 6 h, all breaching); a 24 h single period flaps and false-alarms on creation"
  }
}

run "provider_reconcile_alarm_is_off_without_live_tap" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.provider_reconcile_missing) == 0
    error_message = "No reconcile alarm unless Tap is the live provider"
  }
}

# R1-6: MFA events the application logs are counted and alarmed exactly once each.
run "mfa_security_events_are_counted_and_alarmed" {
  command = plan

  assert {
    condition = (
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-mfa-failed") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-mfa-removed") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-mfa-recovery-code-used") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-mfa-failure-burst") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-mfa-factor-removed") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-mfa-recovery-code-used")
    )
    error_message = "auth.mfa.failed, auth.mfa.removed and auth.mfa.recovery_code_used need a metric filter and an alarm"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.logs["warning-mfa-failure-burst"].threshold == 10
    error_message = "MFA brute-force alarm defaults to 10 failures per 5 minutes"
  }
}

# GAP-12: readiness stays 200 when a DB integrity guard is missing, so the log line must raise an alarm.
run "missing_integrity_guard_is_alarmed" {
  command = plan

  assert {
    condition = (
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-integrity-guard-missing") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "worker-integrity-guard-missing") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "critical-integrity-guard-missing")
    )
    error_message = "INTEGRITY GUARD log lines from the api and the worker need a metric filter and an alarm"
  }
}

# GAP-15: pg_stat_activity cannot see callers waiting for a pool connection, so the log lines are counted.
run "db_pool_saturation_and_connection_timeouts_are_counted_and_alarmed" {
  command = plan

  assert {
    condition = (
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-db-pool-saturated") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "worker-db-pool-saturated") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-db-connection-timeout") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "worker-db-connection-timeout") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-db-pool-saturated") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-db-connection-timeouts")
    )
    error_message = "DB pool saturation and connection-wait timeouts from the api and the worker need metric filters and alarms"
  }
}

# GAP-08: exhausting the platform-wide anonymous AI budget switches marketplace chat off for every clinic.
run "ai_guest_budget_levels_are_counted_and_alarmed" {
  command = plan

  assert {
    condition = (
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-ai-guest-budget-warning") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-ai-guest-budget-exhausted") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-ai-guest-budget-80") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "critical-ai-guest-budget-exhausted")
    )
    error_message = "ai.guest_budget.warning and ai.guest_budget.exhausted need a metric filter and an alarm"
  }
}

# Spec 022 (T015): patient OTP over SMS is counted and alarmed; Unifonic failures have a provider alarm.
run "patient_otp_events_are_counted_and_alarmed" {
  command = plan

  assert {
    condition = (
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-otp-sent") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-otp-send-failed") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-otp-verify-failed") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-otp-locked") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-otp-rate-limited") &&
      contains(keys(aws_cloudwatch_log_metric_filter.json), "api-otp-global-budget-warning") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-otp-send-failures") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-otp-send-spike") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-otp-verify-failure-burst") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-otp-global-budget-80") &&
      contains(keys(aws_cloudwatch_metric_alarm.logs), "warning-provider-failures-unifonic")
    )
    error_message = "patient.otp.* events need metric filters and alarms, and unifonic needs a provider-failure alarm"
  }

  assert {
    condition     = aws_cloudwatch_log_metric_filter.json["api-otp-sent"].pattern == "{ $.event = \"patient.otp.sent\" }"
    error_message = "OtpSent must count patient.otp.sent exactly"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.logs["warning-otp-send-failures"].dimensions) == 0
    error_message = "OTP alarms use closed, dimensionless metrics (no phone or client in any dimension)"
  }
}

# No two metric filters may feed the same metric from the same log group (double counting).
run "no_duplicate_json_filters_per_group_and_metric" {
  command = plan

  assert {
    condition     = length(distinct([for k, f in aws_cloudwatch_log_metric_filter.json : "${f.log_group_name}|${f.metric_transformation[0].name}"])) == length(aws_cloudwatch_log_metric_filter.json)
    error_message = "Two filters on one log group must not write the same metric name"
  }
}

# P1 (infra audit 2026-11-13): count-based 5xx alarms must exist at ANY traffic level (MON-01).
run "p1_count_based_5xx_and_queue_alarms_exist" {
  command = plan

  assert {
    condition     = alltrue([for k in ["warning-app-5xx-count", "critical-app-5xx-count", "critical-alb-target-5xx-count", "warning-alb-elb-5xx-count", "critical-dlq-depth-high", "warning-job-stalled", "critical-rds-no-connections"] : contains(keys(aws_cloudwatch_metric_alarm.p1), k)])
    error_message = "The P1 count-based 5xx, queue and database alarms must exist"
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.p1["warning-app-5xx-count"].threshold == 5 && aws_cloudwatch_metric_alarm.p1["critical-app-5xx-count"].threshold == 20
    error_message = "A1 thresholds must stay 5 (warning) and 20 (critical)"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.sns_delivery_failed) == 1 && aws_cloudwatch_metric_alarm.sns_delivery_failed[0].metric_name == "NumberOfNotificationsFailed"
    error_message = "An SNS delivery-failure alarm must exist (it pages through the infra-events topic)"
  }

  assert {
    condition     = length(aws_synthetics_canary.api) == 0 && length(aws_cloudwatch_metric_alarm.renewal_run_missing) == 0
    error_message = "Canary and renewal alarms are opt-in"
  }
}

run "p1_renewal_queue_and_canary_alarms_when_enabled" {
  command = plan

  variables {
    enable_renewal_alarms    = true
    enable_queue_emf_alarms  = true
    enable_synthetics_canary = true
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.renewal_run_missing) == 1 && aws_cloudwatch_metric_alarm.renewal_run_missing[0].treat_missing_data == "breaching"
    error_message = "A missed renewal run must breach"
  }

  assert {
    condition     = contains(keys(aws_cloudwatch_metric_alarm.p1), "critical-queue-oldest-job-age") && contains(keys(aws_cloudwatch_metric_alarm.p1), "warning-renewal-declines")
    error_message = "Queue age and renewal decline alarms must exist when enabled"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.canary_failing) == 1
    error_message = "The canary needs its alarm"
  }
}

run "p1_minimal_alarms_creates_none" {
  command = plan

  variables {
    minimal_alarms = true
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.p1) == 0 && length(aws_cloudwatch_metric_alarm.sns_delivery_failed) == 0
    error_message = "minimal_alarms (staging) must create no P1 alarms"
  }
}

run "p2_failure_event_alarms_exist_and_payments_alert_is_not_shared" {
  command = plan

  assert {
    condition     = alltrue([for k in ["warning-email-send-failures", "warning-webhook-processing-failures", "warning-campaign-sending-suspended"] : contains(keys(aws_cloudwatch_metric_alarm.p1), k)])
    error_message = "A14 and the campaign-suspended alarm must exist"
  }
}

# SIA-03: paging is a separate topic fed by an EventBridge rule on critical-*/sec-* alarm names.
run "sia03_paging_pages_on_critical_and_security_alarms" {
  command = plan

  variables {
    enable_paging = true
    paging_endpoints = [
      { protocol = "sms", endpoint = "+15555550100" },
      { protocol = "https", endpoint = "https://pager.example.test/hook" },
    ]
  }

  assert {
    condition     = length(aws_sns_topic.paging) == 1 && length(aws_sns_topic_subscription.paging) == 2
    error_message = "SIA-03: one paging topic with one subscription per endpoint"
  }

  assert {
    condition = (
      strcontains(aws_cloudwatch_event_rule.paging_alarms[0].event_pattern, "zt-test-critical-") &&
      strcontains(aws_cloudwatch_event_rule.paging_alarms[0].event_pattern, "zt-test-sec-") &&
      strcontains(aws_cloudwatch_event_rule.paging_alarms[0].event_pattern, "ALARM")
    )
    error_message = "SIA-03: the rule must match critical-* and sec-* alarms entering ALARM"
  }

  assert {
    condition     = aws_sns_topic.paging[0].kms_master_key_id == var.kms_key_arn
    error_message = "the paging topic is encrypted with the environment key"
  }
}

run "sia03_paging_endpoint_protocols_are_validated" {
  command = plan

  variables {
    enable_paging    = true
    paging_endpoints = [{ protocol = "lambda", endpoint = "arn:aws:lambda:me-central-1:123456789012:function:x" }]
  }

  expect_failures = [var.paging_endpoints]
}

# 2026-11-24: staged WAF enforcement. Rules that block alarm on BlockedRequests; rules left in COUNT keep
# alarming on CountedRequests (otherwise their alarm would watch a metric that can never move).
run "waf_alarms_follow_the_staged_block_list" {
  command = plan

  variables {
    waf_mode                  = "block"
    waf_rate_rules_block_only = ["rate-auth", "rate-public", "rate-socketio", "rate-global-forwarded"]
  }

  assert {
    condition = alltrue([
      aws_cloudwatch_metric_alarm.waf_rate_rule["rate-auth"].metric_name == "BlockedRequests",
      aws_cloudwatch_metric_alarm.waf_rate_rule["rate-global-forwarded"].metric_name == "BlockedRequests",
      aws_cloudwatch_metric_alarm.waf_rate_rule["rate-auth-source-ip"].metric_name == "CountedRequests",
      aws_cloudwatch_metric_alarm.waf_rate_rule["rate-public-source-ip"].metric_name == "CountedRequests",
      aws_cloudwatch_metric_alarm.waf_rate_rule["rate-source-ip-flood"].metric_name == "CountedRequests",
    ])
    error_message = "each rate-rule alarm must watch the metric its rule actually emits"
  }
}

# ── Alert notification policy (specs/023 §Alerts) ────────────────────────────────────────────────────
run "alert_policy_critical_mails_alarm_and_recovery" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.simple["critical-rds-free-storage"].alarm_actions) == 1 && length(aws_cloudwatch_metric_alarm.simple["critical-rds-free-storage"].ok_actions) == 1
    error_message = "A critical alarm must mail on ALARM and on OK"
  }
  assert {
    condition     = startswith(aws_cloudwatch_metric_alarm.simple["critical-rds-free-storage"].alarm_description, "CRITICAL | production | ")
    error_message = "Every mail must start with severity and environment"
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.simple["critical-rds-free-storage"].tags["Severity"] == "critical"
    error_message = "Alarms carry a Severity tag"
  }
}

run "alert_policy_high_mails_without_recovery_noise" {
  command = plan

  assert {
    condition = alltrue([for k in ["warning-rds-free-storage", "warning-rds-connections", "warning-rds-cpu-credits", "warning-redis-memory-zt-test-valkey-001"] :
    length(aws_cloudwatch_metric_alarm.simple[k].alarm_actions) == 1 && length(aws_cloudwatch_metric_alarm.simple[k].ok_actions) == 0])
    error_message = "HIGH alarms (lead time before exhaustion) mail on ALARM only"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.p1["warning-redis-replication-lag-zt-test-valkey-002"].alarm_actions) == 1
    error_message = "Valkey replication lag is HIGH (a failover now could lose queued work)"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.logs["warning-refresh-token-reuse"].alarm_actions) == 1
    error_message = "Security events needing a human decision still mail"
  }
}

run "alert_policy_warnings_are_dashboard_only" {
  command = plan

  assert {
    condition = alltrue([for k in ["warning-api-p95-latency", "warning-api-memory", "warning-rds-cpu", "warning-failed-jobs", "warning-api-error-lines", "warning-redis-cpu-zt-test-valkey-001", "warning-alb-unhealthy-targets"] :
    length(aws_cloudwatch_metric_alarm.simple[k].alarm_actions) == 0 && length(aws_cloudwatch_metric_alarm.simple[k].ok_actions) == 0])
    error_message = "Plain warnings must not mail (dashboard only)"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.alb_5xx_rate["warning"].alarm_actions) == 0 && length(aws_cloudwatch_metric_alarm.app_5xx_ratio.alarm_actions) == 0 && length(aws_cloudwatch_metric_alarm.api_429_burst.alarm_actions) == 0
    error_message = "Warning-level 5xx/429 alarms are dashboard only (critical ones cover the outage)"
  }
}

run "alert_policy_api_outage_mails_once" {
  command = plan

  variables {
    enable_synthetics_canary = true
  }

  assert {
    condition = alltrue([
      length(aws_cloudwatch_metric_alarm.simple["critical-alb-no-healthy-targets"].alarm_actions) == 0,
      length(aws_cloudwatch_metric_alarm.simple["critical-api-tasks-below-min"].alarm_actions) == 0,
      length(aws_cloudwatch_metric_alarm.alb_5xx_rate["critical"].alarm_actions) == 0,
      length(aws_cloudwatch_metric_alarm.p1["critical-app-5xx-count"].alarm_actions) == 0,
      length(aws_cloudwatch_metric_alarm.p1["critical-alb-target-5xx-count"].alarm_actions) == 0,
      length(aws_cloudwatch_metric_alarm.canary_failing[0].alarm_actions) == 0,
    ])
    error_message = "API-outage members must not mail one by one"
  }
  assert {
    condition     = length(aws_cloudwatch_composite_alarm.api_availability) == 1 && length(aws_cloudwatch_composite_alarm.api_availability[0].alarm_actions) == 1 && length(aws_cloudwatch_composite_alarm.api_availability[0].ok_actions) == 1
    error_message = "The composite mails once on ALARM and once on recovery"
  }
  assert {
    condition     = length(regexall("ALARM\\(", aws_cloudwatch_composite_alarm.api_availability[0].alarm_rule)) == 6
    error_message = "The composite must watch all six API-outage members"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.simple["critical-worker-not-running"].alarm_actions) == 1
    error_message = "Criticals outside the API group still mail on their own"
  }
}

run "alert_policy_rollback_switch_restores_old_behaviour" {
  command = plan

  variables {
    email_all_alarm_states = true
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.simple["warning-api-memory"].alarm_actions) == 1 && length(aws_cloudwatch_metric_alarm.simple["warning-api-memory"].ok_actions) == 1 && length(aws_cloudwatch_composite_alarm.api_availability) == 0
    error_message = "email_all_alarm_states = true must restore mail on every state and drop the composite"
  }
}

run "alert_policy_noisy_events_do_not_mail" {
  command = plan

  assert {
    condition     = !contains(keys(aws_cloudwatch_event_rule.infra), "ecs-task-failed") && contains(keys(aws_cloudwatch_event_rule.infra), "ecs-deployment-failed")
    error_message = "Single task stops no longer mail; failed deployments still do"
  }
  assert {
    condition = (
      !contains(jsondecode(aws_cloudwatch_event_rule.infra["rds-instance"].event_pattern).detail.EventCategories, "availability") &&
      contains(jsondecode(aws_cloudwatch_event_rule.infra["rds-instance"].event_pattern).detail.EventCategories, "failover") &&
      contains(jsondecode(aws_cloudwatch_event_rule.infra["rds-instance"].event_pattern).detail.EventCategories, "failure")
    )
    error_message = "RDS failover/failure still mail; routine availability events do not"
  }
}

run "alert_policy_task_failure_mail_is_opt_in" {
  command = plan

  variables {
    email_ecs_task_failure_events = true
  }

  assert {
    condition     = contains(keys(aws_cloudwatch_event_rule.infra), "ecs-task-failed")
    error_message = "email_ecs_task_failure_events = true brings the per-task mail back"
  }
}

run "deployment_alarms_exist_in_minimal_mode" {
  command = plan

  variables {
    minimal_alarms    = true
    deployment_alarms = true
  }

  assert {
    condition     = toset(keys(aws_cloudwatch_metric_alarm.simple)) == toset(["warning-alb-unhealthy-targets"]) && toset(keys(aws_cloudwatch_metric_alarm.alb_5xx_rate)) == toset(["critical"])
    error_message = "With minimal_alarms, deployment_alarms creates exactly the two protection alarms"
  }
  assert {
    condition     = join(",", output.deployment_alarm_names) == "zt-test-critical-api-5xx-rate,zt-test-warning-alb-unhealthy-targets"
    error_message = "The output names must match the created alarms"
  }
  assert {
    condition     = length(aws_cloudwatch_composite_alarm.api_availability) == 0
    error_message = "No composite without the full catalogue"
  }
}

run "deployment_alarm_names_empty_when_off" {
  command = plan

  assert {
    condition     = length(output.deployment_alarm_names) == 0 && length(terraform_data.deployment_alarms_exist) == 0
    error_message = "No deployment alarm names unless deployment_alarms"
  }
}
