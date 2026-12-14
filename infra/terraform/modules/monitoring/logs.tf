# ── Structured-log metrics, alarms and saved queries (LOGGING.md) ────────────
#
# The application writes one JSON object per line (schema: LOGGING.md §2), so
# every filter below is a JSON pattern on a stable `event` name — not a text
# fragment that breaks when a message is reworded. Metric dimensions are only
# ever closed sets (provider); never a request, user, tenant or job id.
#
# Ship with the image that writes JSON logs: an older image's text lines match
# none of these patterns (the "silent service" alarms would then fire).

locals {
  logs_ns = "ZiyaraTech/${var.environment}"

  json_log_metrics = merge(
    {
      "api-http-requests" = {
        group   = var.api_log_group_name, metric = "HttpRequests"
        pattern = "{ $.event = \"http.request.completed\" }"
      }
      "api-http-5xx" = {
        group   = var.api_log_group_name, metric = "Http5xx"
        pattern = "{ ($.event = \"http.request.completed\") && ($.status >= 500) }"
      }
      "api-failed-logins" = {
        group   = var.api_log_group_name, metric = "FailedLogins"
        pattern = "{ $.event = \"auth.login.failed\" }"
      }
      "api-refresh-reuse" = {
        group   = var.api_log_group_name, metric = "AuthRefreshReuse"
        pattern = "{ $.event = \"auth.refresh.reuse_detected\" }"
      }
      # R1-6: MFA events the application already logs (mfa.service.ts) but nothing counted.
      "api-mfa-failed" = {
        group   = var.api_log_group_name, metric = "MfaFailures"
        pattern = "{ $.event = \"auth.mfa.failed\" }"
      }
      "api-mfa-removed" = {
        group   = var.api_log_group_name, metric = "MfaRemoved"
        pattern = "{ $.event = \"auth.mfa.removed\" }"
      }
      "api-mfa-recovery-code-used" = {
        group   = var.api_log_group_name, metric = "MfaRecoveryCodeUsed"
        pattern = "{ $.event = \"auth.mfa.recovery_code_used\" }"
      }
      # GAP-12: SchemaGuardRegistry logs this ERROR when a DB-enforced integrity rule
      # (double-booking exclusion, payment idempotency, ...) is absent or has the wrong
      # definition. Readiness still answers 200 unless SCHEMA_GUARD_FAIL_READINESS=true,
      # so without this metric nobody would ever hear about it.
      "api-integrity-guard-missing" = {
        group   = var.api_log_group_name, metric = "IntegrityGuardMissing"
        pattern = "{ $.message = \"INTEGRITY GUARD*\" }"
      }
      "worker-integrity-guard-missing" = {
        group   = var.worker_log_group_name, metric = "IntegrityGuardMissing"
        pattern = "{ $.message = \"INTEGRITY GUARD*\" }"
      }
      # GAP-15: the worker can run far more jobs than it has DB connections (worker-pool-budget.ts logs the
      # ratio at start-up). DbPoolMetricsService warns when callers keep waiting for a connection for three
      # consecutive samples, and node-postgres rejects a wait longer than DB_POOL_CONNECTION_TIMEOUT with
      # "timeout exceeded when trying to connect". pg_stat_activity cannot see either, so count the log lines.
      "api-db-pool-saturated" = {
        group   = var.api_log_group_name, metric = "DbPoolSaturated"
        pattern = "{ $.message = \"DB pool saturated*\" }"
      }
      "worker-db-pool-saturated" = {
        group   = var.worker_log_group_name, metric = "DbPoolSaturated"
        pattern = "{ $.message = \"DB pool saturated*\" }"
      }
      "api-db-connection-timeout" = {
        group   = var.api_log_group_name, metric = "DbConnectionTimeouts"
        pattern = "{ ($.message = \"*timeout exceeded when trying to connect*\") || ($.error.message = \"*timeout exceeded when trying to connect*\") }"
      }
      "worker-db-connection-timeout" = {
        group   = var.worker_log_group_name, metric = "DbConnectionTimeouts"
        pattern = "{ ($.message = \"*timeout exceeded when trying to connect*\") || ($.error.message = \"*timeout exceeded when trying to connect*\") }"
      }
      # GAP-08: the anonymous marketplace chat spends one platform-wide daily budget
      # (ai-ws-rate-limit.service.ts). Both events fire once per day each.
      "api-ai-guest-budget-warning" = {
        group   = var.api_log_group_name, metric = "AiGuestBudgetWarning"
        pattern = "{ $.event = \"ai.guest_budget.warning\" }"
      }
      "api-ai-guest-budget-exhausted" = {
        group   = var.api_log_group_name, metric = "AiGuestBudgetExhausted"
        pattern = "{ $.event = \"ai.guest_budget.exhausted\" }"
      }
      # Server-side booking failures only; a 409 slot conflict is normal traffic.
      "api-booking-failures" = {
        group   = var.api_log_group_name, metric = "BookingServerFailures"
        pattern = "{ ($.event = \"appointment.booking.failed\") && ($.status >= 500) }"
      }
      "worker-job-retries" = {
        group   = var.worker_log_group_name, metric = "JobRetries"
        pattern = "{ $.event = \"job.processing.retry_scheduled\" }"
      }
      # Spec 022 (T015): patient phone OTP over SMS (patient-otp.service.ts, sms.service.ts). Closed
      # event names, no dimensions: the lines carry no phone, code or client address.
      "api-otp-sent" = {
        group   = var.api_log_group_name, metric = "OtpSent"
        pattern = "{ $.event = \"patient.otp.sent\" }"
      }
      "api-otp-send-failed" = {
        group   = var.api_log_group_name, metric = "OtpSendFailed"
        pattern = "{ $.event = \"patient.otp.send_failed\" }"
      }
      "api-otp-verify-failed" = {
        group   = var.api_log_group_name, metric = "OtpVerifyFailed"
        pattern = "{ $.event = \"patient.otp.verify_failed\" }"
      }
      "api-otp-locked" = {
        group   = var.api_log_group_name, metric = "OtpLocked"
        pattern = "{ $.event = \"patient.otp.locked\" }"
      }
      "api-otp-rate-limited" = {
        group   = var.api_log_group_name, metric = "OtpRateLimited"
        pattern = "{ $.event = \"patient.otp.rate_limited\" }"
      }
      "api-otp-global-budget-warning" = {
        group   = var.api_log_group_name, metric = "OtpGlobalBudgetWarning"
        pattern = "{ $.event = \"patient.otp.global_budget_warning\" }"
      }
    },
    merge([for role, group in { api = var.api_log_group_name, worker = var.worker_log_group_name } : {
      "${role}-fatal" = {
        group   = group, metric = "FatalEvents"
        pattern = "{ $.level = \"fatal\" }"
      }
      "${role}-heartbeat" = {
        group   = group, metric = "Heartbeats-${role}"
        pattern = "{ $.event = \"app.heartbeat\" }"
      }
      # [IDM] A WhatsApp send whose delivery outcome is unknown (never auto-resent).
      "${role}-send-outcome-unknown" = {
        group   = group, metric = "SendOutcomeUnknown"
        pattern = "{ $.event = \"whatsapp.send.uncertain\" }"
      }
      "${role}-payment-failures" = {
        group   = group, metric = "PaymentFailures"
        pattern = "{ ($.event = \"payment.processing.failed\") || ($.event = \"payment.webhook.failed\") || (($.event = \"payment.state.changed\") && ($.state = \"failed\")) }"
      }
    }]...),
  )
}

resource "aws_cloudwatch_log_metric_filter" "json" {
  for_each       = local.json_log_metrics
  name           = "${var.name}-log-${each.key}"
  log_group_name = each.value.group
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.value.metric
    namespace     = local.logs_ns
    value         = "1"
    default_value = "0"
  }
}

# Provider failures (5xx / 429 / timeout / network — 4xx are the caller's
# business and logged at debug). Dimensioned by the closed `provider` set, so
# no default value is allowed (CloudWatch rule for dimensioned filters).
resource "aws_cloudwatch_log_metric_filter" "provider_failures" {
  for_each       = { api = var.api_log_group_name, worker = var.worker_log_group_name }
  name           = "${var.name}-log-${each.key}-provider-failures"
  log_group_name = each.value
  pattern        = "{ ($.event = \"provider.request.failed\") && ($.level = \"warn\") }"
  metric_transformation {
    name       = "ProviderFailures"
    namespace  = local.logs_ns
    value      = "1"
    dimensions = { Provider = "$.provider" }
  }
}

locals {
  log_alarms = merge(
    {
      "critical-fatal-process-error" = {
        metric = "FatalEvents", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "L-01: a process logged a fatal error (uncaught exception / unhandled rejection) and restarted. Query 'errors-last-hour', then the request_id / job_id on the fatal line."
      }
      "warning-failed-login-burst" = {
        metric = "FailedLogins", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = var.failed_login_burst_threshold, period = 300, evals = 1, missing = "notBreaching"
        desc   = "L-03: >= ${var.failed_login_burst_threshold} failed logins in 5 min across all sources (credential stuffing or a broken client). Query 'failed-logins-by-ip'."
      }
      "warning-refresh-token-reuse" = {
        metric = "AuthRefreshReuse", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "L-04: a rotated refresh token was replayed (possible token theft); the family was revoked. Check the user_id / client_ip on the auth.refresh.reuse_detected line."
      }
      "warning-mfa-failure-burst" = {
        metric = "MfaFailures", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = var.mfa_failure_burst_threshold, period = 300, evals = 1, missing = "notBreaching"
        desc   = "R1-6: >= ${var.mfa_failure_burst_threshold} failed MFA codes in 5 min across all users (a password was guessed and the second factor is being brute-forced, or a client is broken). Query auth.mfa.failed by user_id / client_ip."
      }
      "critical-integrity-guard-missing" = {
        metric = "IntegrityGuardMissing", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "GAP-12: a required database integrity guard (INTEGRITY GUARD NOT INSTALLED / BLOCKED in the api or worker log) is missing or altered, so PostgreSQL is no longer enforcing a rule such as no double-booking or payment idempotency. Read the log line for the guard name; docs: tests/load/reports/P0.3_REPAIR_RUNBOOK.md. Logged at task start, so this fires on every deploy or restart until fixed."
      }
      "warning-db-pool-saturated" = {
        metric = "DbPoolSaturated", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 900, evals = 1, missing = "notBreaching"
        desc   = "GAP-15: callers have been waiting for a database connection across several consecutive samples in the api or the worker (one warning per 5 minutes while it lasts). Find which task from the log stream, then the queue or route that is busy ('failed-jobs', 'route-latency'). The worker's start-up line app.startup.completed carries worker_pool_oversubscription_ratio. Runbook: infra/runbooks/capacity-proof.md."
      }
      "warning-db-connection-timeouts" = {
        metric = "DbConnectionTimeouts", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 5, period = 300, evals = 1, missing = "notBreaching"
        desc   = "GAP-15: >= 5 requests or jobs gave up waiting for a database connection in 5 min ('timeout exceeded when trying to connect'). Jobs retry and add load, so a burst can feed itself. Check queue age and the worker's pool ratio; consider lowering WORKER_CONCURRENCY."
      }
      "warning-ai-guest-budget-80" = {
        metric = "AiGuestBudgetWarning", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "GAP-08: anonymous marketplace chat has used 80% of its platform-wide daily AI budget (AI_GUEST_DAILY_TURN_BUDGET). Look at the guest-source tier for a flood from a few addresses; raise the budget or block the sources before it runs out."
      }
      "critical-ai-guest-budget-exhausted" = {
        metric = "AiGuestBudgetExhausted", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "GAP-08: the platform-wide daily AI budget for anonymous visitors is exhausted. Marketplace chat booking is refusing EVERY visitor until 00:00 UTC. Check for abuse, then raise AI_GUEST_DAILY_TURN_BUDGET if the traffic is real."
      }
      "warning-mfa-factor-removed" = {
        metric = "MfaRemoved", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "R1-6: a user's MFA factor was removed. Expected after a support-assisted reset; otherwise treat as account takeover and check who did it (auth.mfa.removed)."
      }
      "warning-mfa-recovery-code-used" = {
        metric = "MfaRecoveryCodeUsed", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "R1-6: an MFA recovery code was used to sign in. Legitimate when a device is lost; confirm with the user (auth.mfa.recovery_code_used)."
      }
      "warning-booking-server-failures" = {
        metric = "BookingServerFailures", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 3, period = 900, evals = 1, missing = "notBreaching"
        desc   = "L-05: >= 3 bookings failed with a 5xx in 15 min. Query 'errors-last-hour' filtered on event appointment.booking.failed."
      }
      "warning-payment-failures" = {
        metric = "PaymentFailures", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 5, period = 900, evals = 1, missing = "notBreaching"
        desc   = "L-06: >= 5 payment request/webhook failures or failed payments in 15 min. Query 'integration-failures'."
      }
      "warning-send-outcome-unknown" = {
        metric = "SendOutcomeUnknown", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 3, period = 900, evals = 1, missing = "notBreaching"
        desc   = "IDM: >= 3 WhatsApp sends in 15 min have an unknown outcome (timeout/5xx after Meta may have accepted). They are NOT resent; check Meta status, then the SEND_UNCERTAIN rows / outcome_uncertain campaign recipients."
      }
      # Spec 022 (T015). Count thresholds per window (the alarm catalogue has no metric math, so the
      # send-failure share is expressed as an absolute burst; size it from the OtpSent baseline).
      "warning-otp-send-failures" = {
        metric = "OtpSendFailed", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = var.otp_send_failure_threshold, period = 300, evals = 1, missing = "notBreaching"
        desc   = "Spec 022: >= ${var.otp_send_failure_threshold} patient verification codes could not be sent in 5 min (SMS provider rejecting or down, or the code store unavailable). Patients cannot sign in or confirm marketplace bookings. Check ProviderFailures{Provider=unifonic}, the Unifonic status page and balance, then the status field on patient.otp.send_failed (STORE_UNAVAILABLE = Valkey). Runbook: infra/runbooks/sms-provider-switch.md."
      }
      "warning-otp-send-spike" = {
        metric = "OtpSent", dims = {}, stat = "Sum"
        op     = "GreaterThanThreshold", threshold = var.otp_send_spike_threshold, period = 300, evals = 1, missing = "notBreaching"
        desc   = "Spec 022: > ${var.otp_send_spike_threshold} verification SMS sent in 5 min — possible SMS pumping (toll fraud). Check patient.otp.rate_limited by scope and the Unifonic spend; lower PATIENT_OTP_GLOBAL_HOURLY_MAX if the traffic is not real."
      }
      "warning-otp-verify-failure-burst" = {
        metric = "OtpVerifyFailed", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = var.otp_verify_failure_threshold, period = 300, evals = 1, missing = "notBreaching"
        desc   = "Spec 022: >= ${var.otp_verify_failure_threshold} wrong or expired verification codes in 5 min — codes are being guessed, or SMS is arriving late. Compare with OtpLocked and OtpSent."
      }
      "warning-otp-global-budget-80" = {
        metric = "OtpGlobalBudgetWarning", dims = {}, stat = "Sum"
        op     = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc   = "Spec 022: 80% of the platform-wide hourly OTP budget (PATIENT_OTP_GLOBAL_HOURLY_MAX) is used. At 100% every new sign-in code is refused until the hour ends. Check for a flood first, then raise the budget if the traffic is real."
      }
      "warning-job-retry-storm" = {
        metric = "JobRetries", dims = {}, stat = "Sum"
        op     = "GreaterThanThreshold", threshold = 100, period = 300, evals = 2, missing = "notBreaching"
        desc   = "L-07: > 100 job retries per 5 min for 10 min — a dependency is failing and jobs are backing off. Query 'failed-jobs'."
      }
    },
    { for p in var.alarm_providers : "warning-provider-failures-${p}" => {
      metric = "ProviderFailures", dims = { Provider = p }, stat = "Sum"
      op     = "GreaterThanThreshold", threshold = var.provider_failure_threshold, period = 300, evals = 2, missing = "notBreaching"
      desc   = "L-08: > ${var.provider_failure_threshold} ${p} 5xx/429/timeout/network failures per 5 min for 10 min. Query 'provider-failures'; check the provider status page and NAT egress."
    } },
    # A process that stops writing logs (hung, crash-looping before logging, or
    # a broken log pipeline) is detected by the 60 s heartbeat going missing.
    # Disable alarm ACTIONS during planned maintenance / scale-to-zero:
    #   aws cloudwatch disable-alarm-actions --alarm-names <name>
    !var.enable_log_silence_alarms ? {} : { for role in ["api", "worker"] : "critical-${role}-logs-silent" => {
      metric = "Heartbeats-${role}", dims = {}, stat = "Sum"
      op     = "LessThanThreshold", threshold = 1, period = 300, evals = 2, missing = "breaching"
      desc   = "L-09: no app.heartbeat from the ${role} for 10 min — the service is down, hung, or its logs are not reaching CloudWatch. Check ECS task state, then the log group."
    } },
  )
}

resource "aws_cloudwatch_metric_alarm" "logs" {
  for_each = var.minimal_alarms ? {} : local.log_alarms

  alarm_name          = "${var.name}-${each.key}"
  alarm_description   = "${local.alarm_description_prefix[each.key]}${each.value.desc}"
  namespace           = local.logs_ns
  metric_name         = each.value.metric
  statistic           = each.value.stat
  dimensions          = each.value.dims
  comparison_operator = each.value.op
  threshold           = each.value.threshold
  period              = each.value.period
  evaluation_periods  = each.value.evals
  treat_missing_data  = each.value.missing
  alarm_actions       = local.alarm_actions[each.key]
  ok_actions          = local.ok_actions[each.key]
  tags                = local.alarm_severity_tags[each.key]
}

# Application-level 5xx ratio from the access log. Complements the ALB alarm
# (main.tf, alb_5xx_rate): this one also sees requests the ALB counts as 2xx
# but the app marked failed, and is computed from the same lines operators
# search. Quiet periods (< min requests) evaluate to 0, so 1 error at 3 am
# does not page anyone.
resource "aws_cloudwatch_metric_alarm" "app_5xx_ratio" {
  alarm_name          = "${var.name}-warning-app-5xx-ratio"
  alarm_description   = "${local.alarm_description_prefix["warning-app-5xx-ratio"]}L-02: application 5xx > ${var.http_5xx_ratio_percent}% of requests (min ${var.http_5xx_min_requests} requests per ${var.http_5xx_period_seconds}s). Query 'errors-last-hour' and 'route-latency'."
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.http_5xx_ratio_percent
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions["warning-app-5xx-ratio"]
  ok_actions          = local.ok_actions["warning-app-5xx-ratio"]

  metric_query {
    id          = "ratio"
    expression  = "IF(req >= ${var.http_5xx_min_requests}, 100 * FILL(err, 0) / req, 0)"
    label       = "app 5xx %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = local.logs_ns
      metric_name = "HttpRequests"
      period      = var.http_5xx_period_seconds
      stat        = "Sum"
    }
  }
  metric_query {
    id = "err"
    metric {
      namespace   = local.logs_ns
      metric_name = "Http5xx"
      period      = var.http_5xx_period_seconds
      stat        = "Sum"
    }
  }

  tags = local.tags
}

# Repeated failed logins from ONE source address. Contributor Insights ranks
# `client_ip` (the trusted-proxy-resolved address the API logs on security
# events) without turning it into a metric dimension. Cost: one rule
# (~USD 0.50/month) + matched events; switch off with enable_failed_login_ip_rule.
resource "aws_cloudwatch_contributor_insight_rule" "failed_logins_by_ip" {
  count      = var.enable_failed_login_ip_rule ? 1 : 0
  rule_name  = "${var.name}-failed-logins-by-ip"
  rule_state = "ENABLED"
  rule_definition = jsonencode({
    Schema        = { Name = "CloudWatchLogRule", Version = 1 }
    LogGroupNames = [var.api_log_group_name]
    LogFormat     = "JSON"
    Contribution = {
      Keys    = ["$.client_ip"]
      Filters = [{ Match = "$.event", In = ["auth.login.failed"] }]
    }
    AggregateOn = "Count"
  })
}

resource "aws_cloudwatch_metric_alarm" "failed_logins_single_ip" {
  count               = var.enable_failed_login_ip_rule ? 1 : 0
  alarm_name          = "${var.name}-warning-failed-logins-single-ip"
  alarm_description   = "${local.alarm_description_prefix["warning-failed-logins-single-ip"]}L-03b: one source address made >= ${var.failed_login_ip_threshold} failed logins in 5 min. Query 'failed-logins-by-ip'; client_ip is a /24 or /48 network, and for browser traffic the Vercel egress network: confirm the source before any WAF block."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = var.failed_login_ip_threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions["warning-failed-logins-single-ip"]
  ok_actions          = local.ok_actions["warning-failed-logins-single-ip"]

  metric_query {
    id          = "top"
    expression  = "INSIGHT_RULE_METRIC('${aws_cloudwatch_contributor_insight_rule.failed_logins_by_ip[0].rule_name}', 'MaxContributorValue')"
    period      = 300
    label       = "failed logins from the top source"
    return_data = true
  }

  tags = local.tags
}

# ── Saved CloudWatch Logs Insights queries (LOGGING.md §Searching) ───────────
# Pick the time range in the console; replace REPLACE_ME where present.
locals {
  app_log_groups = [var.api_log_group_name, var.worker_log_group_name]

  saved_queries = {
    "request-id"           = <<-EOT
      fields @timestamp, service, level, event, message, route, status, duration_ms, user_id, tenant_id, job_id, error.type, error.message
      | filter request_id = "REPLACE_ME"
      | sort @timestamp asc
      | limit 500
    EOT
    "errors-last-hour"     = <<-EOT
      fields @timestamp, service, event, message, request_id, route, status, error.type, error.message
      | filter level in ["error", "fatal"]
      | sort @timestamp desc
      | limit 200
    EOT
    "top-error-types"      = <<-EOT
      filter level in ["error", "fatal"]
      | stats count(*) as errors by service, event, error.type
      | sort errors desc
      | limit 50
    EOT
    "failed-logins-by-ip"  = <<-EOT
      filter event = "auth.login.failed"
      | stats count(*) as failures by client_ip, reason, bin(5m) as window
      | sort failures desc
      | limit 50
    EOT
    "failed-jobs"          = <<-EOT
      filter event in ["job.processing.failed", "job.processing.retry_scheduled", "job.stalled"]
      | stats count(*) as attempts, max(attempt) as max_attempt by queue, job_name, event
      | sort attempts desc
    EOT
    "provider-failures"    = <<-EOT
      filter event = "provider.request.failed"
      | stats count(*) as failures, avg(duration_ms) as avg_ms, max(duration_ms) as max_ms by provider, outcome, status
      | sort failures desc
    EOT
    "integration-failures" = <<-EOT
      fields @timestamp, service, event, provider, outcome, status, message, request_id, tenant_id
      | filter event in ["whatsapp.message.failed", "ai.request.failed", "email.send.failed", "payment.processing.failed", "payment.webhook.failed", "webhook.processing.failed", "provider.request.failed"] or (event = "payment.state.changed" and state = "failed")
      | sort @timestamp desc
      | limit 200
    EOT
    "route-latency"        = <<-EOT
      filter event = "http.request.completed"
      | stats count(*) as requests, pct(duration_ms, 50) as p50_ms, pct(duration_ms, 95) as p95_ms, pct(duration_ms, 99) as p99_ms by route, method
      | sort p95_ms desc
      | limit 50
    EOT
    "tenant-activity"      = <<-EOT
      fields @timestamp, service, level, event, message, route, status, request_id, user_id
      | filter tenant_id = "REPLACE_ME"
      | sort @timestamp desc
      | limit 200
    EOT
  }
}

resource "aws_cloudwatch_query_definition" "saved" {
  for_each        = local.saved_queries
  name            = "ZiyaraTech/${var.environment}/${each.key}"
  log_group_names = local.app_log_groups
  # A Windows checkout gives these heredocs CRLF line endings, a CI checkout LF. Normalise so every apply stores
  # the same text and the nightly drift plan stays clean (2026-11-24: CI saw 9 "changed" queries after a Windows apply).
  query_string = replace(each.value, "\r", "")
}
