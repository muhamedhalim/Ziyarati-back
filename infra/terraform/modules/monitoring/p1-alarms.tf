# ── P1 alarms (infra audit 2026-11-13) ───────────────────────────────────────
# Findings closed here: MON-01 (5xx blind at low traffic), MON-02 (queue visibility),
# MON-03 (renewal signals), MON-05 (Redis), SNS-01 (a delivery-failure path that does not use
# the alerts topic) and A10 (the database from the application side). The external canary
# (MON-04 / HLT-01) is in p1-canary.tf.

locals {
  p1_namespace = "ZiyaraTech/${var.environment}"

  p1_filters = merge(
    {
      "worker-dlq-depth-high" = {
        group   = var.worker_log_group_name, metric = "DlqDepthHigh"
        pattern = "{ $.event = \"queue.dlq.depth_high\" }"
      }
      "worker-job-stalled" = {
        group   = var.worker_log_group_name, metric = "JobsStalled"
        pattern = "{ $.event = \"job.stalled\" }"
      }
      # P2-1 / MON-07: events the application declared but never emitted until 2026-11-14.
      "api-email-send-failed" = {
        group   = var.api_log_group_name, metric = "EmailSendFailed"
        pattern = "{ $.event = \"email.send.failed\" }"
      }
      "worker-email-send-failed" = {
        group   = var.worker_log_group_name, metric = "EmailSendFailed"
        pattern = "{ $.event = \"email.send.failed\" }"
      }
      "api-webhook-processing-failed" = {
        group   = var.api_log_group_name, metric = "WebhookProcessingFailed"
        pattern = "{ $.event = \"webhook.processing.failed\" }"
      }
      # P2-1 / MON-06: replaces the campaigns guard's use of the payments "ALERT:" text.
      "api-campaign-sending-suspended" = {
        group   = var.api_log_group_name, metric = "CampaignSendingSuspended"
        pattern = "{ $.event = \"campaign.sending.suspended\" }"
      }
      "worker-campaign-sending-suspended" = {
        group   = var.worker_log_group_name, metric = "CampaignSendingSuspended"
        pattern = "{ $.event = \"campaign.sending.suspended\" }"
      }
      "api-db-query-failed" = {
        group   = var.api_log_group_name, metric = "DbQueryFailed"
        pattern = "{ $.event = \"database.query.failed\" }"
      }
    },
    !var.enable_renewal_alarms ? {} : {
      "worker-renewal-completed" = {
        group   = var.worker_log_group_name, metric = "RenewalRunsCompleted"
        pattern = "{ $.event = \"subscription.renewal.completed\" }"
      }
      "worker-renewal-declined" = {
        group   = var.worker_log_group_name, metric = "RenewalDeclines"
        pattern = "{ ($.event = \"subscription.renewal.declined\") || ($.event = \"subscription.renewal.failed\") }"
      }
    },
  )

  p1_alarms = merge(
    {
      # A1: count-based, so a total outage at low traffic still alarms (the ratio alarms need >= 50 requests).
      "warning-app-5xx-count" = {
        ns   = local.p1_namespace, metric = "Http5xx", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 5, period = 300, evals = 1, missing = "notBreaching"
        desc = "A1 / MON-01: >= 5 application 5xx responses in 5 min, whatever the traffic. Query 'errors-last-hour' and 'route-latency'."
      }
      "critical-app-5xx-count" = {
        ns   = local.p1_namespace, metric = "Http5xx", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 20, period = 300, evals = 1, missing = "notBreaching"
        desc = "A1 / MON-01: >= 20 application 5xx responses in 5 min. Check the latest deploy first (rollback runbook), then database and Redis health."
      }
      # A2 / A3: the load balancer's own view.
      "critical-alb-target-5xx-count" = {
        ns   = "AWS/ApplicationELB", metric = "HTTPCode_Target_5XX_Count", stat = "Sum", dims = local.alb_dims
        op   = "GreaterThanOrEqualToThreshold", threshold = 10, period = 300, evals = 1, missing = "notBreaching"
        desc = "A2 / MON-01: >= 10 target 5xx responses counted by the ALB in 5 min (count-based; works at low traffic)."
      }
      "warning-alb-elb-5xx-count" = {
        ns   = "AWS/ApplicationELB", metric = "HTTPCode_ELB_5XX_Count", stat = "Sum", dims = local.alb_dims
        op   = "GreaterThanOrEqualToThreshold", threshold = 5, period = 300, evals = 2, missing = "notBreaching"
        desc = "A3 / MON-01: the ALB itself returned >= 5 5xx (502/503/504: no healthy target or a timeout) in each of 2 periods."
      }
      # A4 / A5: queue health from log events that already exist.
      "critical-dlq-depth-high" = {
        ns   = local.p1_namespace, metric = "DlqDepthHigh", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 1, period = 300, evals = 1, missing = "notBreaching"
        desc = "A4 / MON-02: a dead-letter queue reached its depth threshold. Inspect the parked jobs (admin DLQ endpoints) before replaying."
      }
      "warning-job-stalled" = {
        ns   = local.p1_namespace, metric = "JobsStalled", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 3, period = 300, evals = 1, missing = "notBreaching"
        desc = "A5 / MON-02: >= 3 BullMQ jobs stalled in 5 min: a worker is dying mid-job or blocked. Query 'failed-jobs'."
      }
      # A14: delivery and webhook failures.
      "warning-email-send-failures" = {
        ns   = local.p1_namespace, metric = "EmailSendFailed", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 5, period = 900, evals = 1, missing = "notBreaching"
        desc = "A14 / MON-07: >= 5 email deliveries or dispatches failed in 15 min. Query 'integration-failures'; check SES status, the suppression list and the email queue."
      }
      "warning-webhook-processing-failures" = {
        ns   = local.p1_namespace, metric = "WebhookProcessingFailed", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 5, period = 900, evals = 1, missing = "notBreaching"
        desc = "A14 / MON-07: >= 5 inbound webhooks (Tap, Meta, SES) failed processing in 15 min. Query 'integration-failures'."
      }
      "warning-campaign-sending-suspended" = {
        ns   = local.p1_namespace, metric = "CampaignSendingSuspended", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 1, period = 3600, evals = 1, missing = "notBreaching"
        desc = "MON-06: a clinic's marketing email sending was suspended by the reputation guard (high bounce/complaint rate). Not a payments problem; check the clinic's list quality."
      }
      # A10: the app cannot talk to the database.
      "warning-db-query-failed" = {
        ns   = local.p1_namespace, metric = "DbQueryFailed", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 10, period = 300, evals = 1, missing = "notBreaching"
        desc = "A10: >= 10 failed database queries in 5 min from the API. Check RDS events, connections and CPU credits."
      }
      "critical-rds-no-connections" = {
        ns   = "AWS/RDS", metric = "DatabaseConnections", stat = "Maximum", dims = local.rds_dims
        op   = "LessThanThreshold", threshold = 1, period = 60, evals = 3, missing = "breaching"
        desc = "A10: no client has been connected to the database for 3 minutes: the API and worker cannot reach it, or the instance is down."
      }
    },
    # A6: emitted by the worker (EMF); enable once the image is live.
    !var.enable_queue_emf_alarms ? {} : {
      "warning-queue-backlog" = {
        ns   = local.p1_namespace, metric = "QueueWaitingMax", stat = "Maximum", dims = {}
        op   = "GreaterThanThreshold", threshold = var.queue_backlog_warning, period = 300, evals = 3, missing = "notBreaching"
        desc = "A6 / MON-02: the busiest queue has had > ${var.queue_backlog_warning} waiting jobs for 15 min. Check worker count, CPU and the failing job types."
      }
      "critical-queue-oldest-job-age" = {
        ns   = local.p1_namespace, metric = "QueueOldestWaitingAgeSeconds", stat = "Maximum", dims = {}
        op   = "GreaterThanThreshold", threshold = var.queue_oldest_age_seconds, period = 300, evals = 2, missing = "notBreaching"
        desc = "A6 / MON-02: a job has waited > ${var.queue_oldest_age_seconds}s without being picked up: the worker is stuck or down. Check the worker task and its logs."
      }
    },
    # A8: subscription renewals (only with recurring billing on).
    !var.enable_renewal_alarms ? {} : {
      "warning-renewal-declines" = {
        ns   = local.p1_namespace, metric = "RenewalDeclines", stat = "Sum", dims = {}
        op   = "GreaterThanOrEqualToThreshold", threshold = 1, period = 3600, evals = 1, missing = "notBreaching"
        desc = "A8 / MON-03: a subscription renewal charge was declined or errored. Check the subscription in Platform billing."
      }
    },
    # A11: Valkey replicas lagging. Every node, not only the replicas at creation (infra readiness P0-6): after a
    # failover the original primary IS the replica, and an alarm on the old replica alone would watch the new
    # primary, which publishes no ReplicationLag (missing = notBreaching, so a primary simply stays OK).
    merge([for node in local.redis_nodes : {
      "warning-redis-replication-lag-${node}" = {
        ns   = "AWS/ElastiCache", metric = "ReplicationLag", stat = "Maximum", dims = { CacheClusterId = node }
        op   = "GreaterThanThreshold", threshold = 30, period = 60, evals = 3, missing = "notBreaching"
        desc = "A11 / MON-05: Valkey replica ${node} is > 30 s behind the primary: a failover now could lose queued work."
      }
    }]...),
  )
}

resource "aws_cloudwatch_log_metric_filter" "p1" {
  for_each       = var.minimal_alarms ? {} : local.p1_filters
  name           = "${var.name}-log-${each.key}"
  log_group_name = each.value.group
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.value.metric
    namespace     = local.p1_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "p1" {
  for_each = var.minimal_alarms ? {} : local.p1_alarms

  alarm_name          = "${var.name}-${each.key}"
  alarm_description   = "${local.alarm_description_prefix[each.key]}${each.value.desc}"
  namespace           = each.value.ns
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

  depends_on = [aws_cloudwatch_log_metric_filter.p1]
}

# A7: the daily renewal run did not log its completion for 30 h (same 5 x 6 h shape as the reconcile alarm).
resource "aws_cloudwatch_metric_alarm" "renewal_run_missing" {
  count = var.enable_renewal_alarms && !var.minimal_alarms ? 1 : 0

  alarm_name          = "${var.name}-critical-renewal-run-missing"
  alarm_description   = "${local.alarm_description_prefix["critical-renewal-run-missing"]}A7 / MON-03: the daily subscription renewal run (02:15 UTC) did not complete in the last 30 h: PAST_DUE subscriptions are not being billed. Check the worker, the subscriptions queue and Redis."
  namespace           = local.p1_namespace
  metric_name         = "RenewalRunsCompleted"
  statistic           = "Sum"
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  period              = 21600
  evaluation_periods  = 5
  datapoints_to_alarm = 5
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions["critical-renewal-run-missing"]
  ok_actions          = local.ok_actions["critical-renewal-run-missing"]
  tags                = local.tags

  depends_on = [aws_cloudwatch_log_metric_filter.p1]
}

# A12: alert delivery itself failing. Deliberately routed to the OTHER topic, so one broken path does not hide the other.
resource "aws_cloudwatch_metric_alarm" "sns_delivery_failed" {
  count = var.minimal_alarms ? 0 : 1

  alarm_name          = "${var.name}-critical-sns-delivery-failed"
  alarm_description   = "CRITICAL | ${var.environment} | A12 / SNS-01: SNS failed to deliver a notification from the alerts topic. Alerts may not be reaching anyone; check the subscriptions (pending or bouncing mailbox)."
  namespace           = "AWS/SNS"
  metric_name         = "NumberOfNotificationsFailed"
  statistic           = "Sum"
  dimensions          = { TopicName = aws_sns_topic.alerts.name }
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  period              = 300
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.infra_events.arn]
  ok_actions          = [aws_sns_topic.infra_events.arn]
  tags                = local.tags
}
