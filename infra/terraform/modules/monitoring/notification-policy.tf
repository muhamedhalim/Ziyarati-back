# ── Alert notification policy (specs/023 §Alerts, 2026-12-14) ─────────────────────────────────────────
# Email only for conditions a person must act on. Severity comes from the alarm NAME (unchanged names, so
# dashboards, runbooks, the paging rule and ECS deployment alarms keep working):
#
#   CRITICAL  "critical-*"                       email on ALARM and on OK (the recovery mail ends the incident)
#   HIGH      "warning-*" on local.high_prefixes  email on ALARM only: lead time before exhaustion or a clear
#                                                security/compliance action
#   WARNING   every other "warning-*"            NO email: console/dashboard only (the alarm and its history stay)
#
# Overlapping API-outage alarms are grouped: their members stop emailing one by one and the composite
# "critical-api-availability" sends ONE alarm mail and ONE recovery mail per incident.
#
# Rollback (old behaviour, every alarm mails on ALARM and OK): email_all_alarm_states = true.

locals {
  alerts_topic = [aws_sns_topic.alerts.arn]

  # HIGH: still emails. Each entry gives lead time before a critical failure, or needs a human decision.
  high_prefixes = [
    "warning-rds-free-storage",       # storage exhaustion approaching
    "warning-rds-connections",        # connection ceiling approaching
    "warning-rds-cpu-credits",        # burstable throttle cliff approaching
    "warning-rds-read-latency",       # sustained storage slowness
    "warning-rds-write-latency",      #   (also a Multi-AZ standby still loading)
    "warning-redis-memory-",          # noeviction: 100 % = enqueue failures
    "warning-redis-replication-lag-", # a failover now could lose queued work
    "warning-outbox-paused-redis-memory",
    "warning-queue-backlog", # scheduled work (reminders) piling up
    "warning-worker-memory", # OOM kill of the only worker
    "warning-db-connection-timeouts",
    "warning-ses-bounce-rate", # SES account review risk: stop campaigns
    "warning-ses-complaint-rate",
    "warning-ses-feedback-dlq", # suppressions not recorded (compliance)
    "warning-ses-feedback-queue-age",
    "warning-tap-webhooks-rejected", # secret mismatch after rotation, or probing
    "warning-tap-webhook-refetch-failed",
    "warning-otp-send-failures", # patients cannot sign in
    "warning-otp-send-spike",    # SMS pumping = direct cost
    "warning-otp-global-budget-80",
    "warning-ai-guest-budget-80",
    "warning-refresh-token-reuse", # possible token theft
    "warning-mfa-factor-removed",  # possible account takeover
    "warning-mfa-recovery-code-used",
    "warning-mfa-failure-burst",
    "warning-failed-login-burst",
  ]

  # One incident, one mail: these members are evaluated by the composite below instead of mailing alone.
  api_availability_members = toset([
    "critical-alb-no-healthy-targets",
    "critical-api-tasks-below-min",
    "critical-api-5xx-rate",
    "critical-app-5xx-count",
    "critical-alb-target-5xx-count",
    "critical-external-availability",
  ])

  # Every catalogue key routed by this policy (plan-time keys only).
  notification_keys = distinct(concat(
    keys(local.simple_alarms),
    keys(local.log_alarms),
    keys(local.p1_alarms),
    [for k in keys(local.waf_rate_rule_metrics) : "warning-waf-${k}"],
    [
      "warning-api-5xx-rate", "critical-api-5xx-rate", "critical-provider-reconcile-missing",
      "warning-app-5xx-ratio", "warning-failed-logins-single-ip", "critical-renewal-run-missing",
      "warning-api-429-burst", "warning-rate-limit-degraded", "warning-outbox-paused-redis-memory",
      "critical-external-availability",
    ],
  ))

  # The composite exists only with the full catalogue; without it the members mail on their own.
  group_api_availability = !var.minimal_alarms && !var.email_all_alarm_states

  notify = {
    for k in local.notification_keys : k => {
      severity = startswith(k, "critical-") ? "critical" : (anytrue([for p in local.high_prefixes : startswith(k, p)]) ? "high" : "warning")
      grouped  = local.group_api_availability && contains(local.api_availability_members, k)
    }
  }

  alarm_actions = {
    for k, n in local.notify : k => (
      var.email_all_alarm_states ? local.alerts_topic :
      n.grouped || n.severity == "warning" ? [] : local.alerts_topic
    )
  }
  ok_actions = {
    for k, n in local.notify : k => (
      var.email_all_alarm_states ? local.alerts_topic :
      !n.grouped && n.severity == "critical" ? local.alerts_topic : []
    )
  }

  # Every mail says severity and environment first (production vs staging is also in the alarm name).
  alarm_description_prefix = { for k, n in local.notify : k => "${upper(n.severity)} | ${var.environment} | " }
  alarm_severity_tags      = { for k, n in local.notify : k => merge(local.tags, { Severity = n.severity }) }

  # P1-3 (specs/023): the two alarms an API deployment rolls back on. Names are strings so the ECS service
  # can take them without a module cycle; terraform_data.deployment_alarms_exist (below) fails the PLAN when
  # either alarm would not be created, so protection can never point at a missing alarm.
  deployment_alarm_keys  = ["critical-api-5xx-rate", "warning-alb-unhealthy-targets"]
  deployment_alarm_names = var.deployment_alarms ? [for k in local.deployment_alarm_keys : "${var.name}-${k}"] : []
}

# Composite: one ALARM mail and one OK mail per API outage, however many members fire.
resource "aws_cloudwatch_composite_alarm" "api_availability" {
  count = local.group_api_availability ? 1 : 0

  alarm_name        = "${var.name}-critical-api-availability"
  alarm_description = "CRITICAL | ${var.environment} | Users cannot use the API: at least one of no healthy target, healthy targets below minimum, 5xx rate > 5 %, >= 20 app 5xx or >= 10 ALB target 5xx in 5 min, or the external canary failing. Impact: clinics and patients get errors. Action: check the latest deploy first (roll back the app, never the database), then ALB targets, RDS and Valkey. The member alarms (same prefix) show which signal fired."
  alarm_rule = join(" OR ", concat(
    [
      "ALARM(\"${aws_cloudwatch_metric_alarm.simple["critical-alb-no-healthy-targets"].alarm_name}\")",
      "ALARM(\"${aws_cloudwatch_metric_alarm.simple["critical-api-tasks-below-min"].alarm_name}\")",
      "ALARM(\"${aws_cloudwatch_metric_alarm.alb_5xx_rate["critical"].alarm_name}\")",
      "ALARM(\"${aws_cloudwatch_metric_alarm.p1["critical-app-5xx-count"].alarm_name}\")",
      "ALARM(\"${aws_cloudwatch_metric_alarm.p1["critical-alb-target-5xx-count"].alarm_name}\")",
    ],
    [for a in aws_cloudwatch_metric_alarm.canary_failing : "ALARM(\"${a.alarm_name}\")"],
  ))
  alarm_actions = local.alerts_topic
  ok_actions    = local.alerts_topic
  tags          = merge(local.tags, { Severity = "critical" })
}

# Fail closed at PLAN time: an ECS deployment must never reference an alarm this module does not create.
resource "terraform_data" "deployment_alarms_exist" {
  count = var.deployment_alarms ? 1 : 0

  input = local.deployment_alarm_names

  lifecycle {
    precondition {
      condition = (
        contains(keys(aws_cloudwatch_metric_alarm.alb_5xx_rate), "critical") &&
        contains(keys(aws_cloudwatch_metric_alarm.simple), "warning-alb-unhealthy-targets")
      )
      error_message = "deployment_alarms: critical-api-5xx-rate or warning-alb-unhealthy-targets would not be created, so ECS deployment protection would reference a missing alarm."
    }
  }
}
