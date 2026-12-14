variable "name" {
  description = "Resource name prefix"
  type        = string
}

variable "environment" {
  description = "staging | production"
  type        = string
}

variable "region" {
  description = "AWS region (dashboard widgets)"
  type        = string
}

variable "alert_emails" {
  description = "Alarm recipients (confirm the SNS subscription email once)"
  type        = list(string)
}

variable "kms_key_arn" {
  description = "KMS key for the alert topic"
  type        = string
}

variable "alb_arn_suffix" {
  type = string
}

variable "target_group_arn_suffix" {
  type = string
}

variable "cluster_name" {
  type = string
}

variable "api_service_name" {
  type = string
}

variable "worker_service_name" {
  type = string
}

variable "api_min_count" {
  type = number
}

variable "api_log_group_name" {
  type = string
}

variable "worker_log_group_name" {
  type = string
}

variable "rds_identifier" {
  type = string
}

variable "rds_max_connections" {
  type = number
}

variable "rds_allocated_storage_gb" {
  type = number
}

variable "redis_replication_group_id" {
  type = string
}

variable "redis_num_cache_clusters" {
  type = number
}

variable "ses_feedback_dlq_name" {
  type = string
}

variable "api_domain" {
  description = "Public API hostname for the external health check"
  type        = string
}

variable "enable_external_health_check" {
  description = "Route 53 health check on the API. Nothing alarms on it: its metric exists only in another region and the project keeps no alert resources outside the platform region (infra/docs/DATA-RESIDENCY.md A.2b)"
  type        = bool
  default     = true
}

variable "external_health_check_regions" {
  description = "Route 53 checker locations for the external health check (AWS requires at least 3). Empty = AWS default, ALL ~15 locations, i.e. ~1,800 requests/hour at /api/v1/health, which drowns the ALB request metrics in probe traffic. Region codes live in tfvars, never in module code (region-gate)."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.external_health_check_regions) == 0 || length(var.external_health_check_regions) >= 3
    error_message = "Route 53 needs at least 3 health-checker regions, or an empty list for the AWS default."
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "nat_gateway_count" {
  description = "Number of NAT gateways (plan-time known: keys the per-NAT alarms)"
  type        = number
  default     = 0
}

variable "nat_gateway_ids" {
  description = "NAT gateway ids, same order/length as nat_gateway_count"
  type        = list(string)
  default     = []
}

variable "certificate_arn" {
  description = "ACM certificate of the API listener; \"\" disables the expiry alarm"
  type        = string
  default     = ""
}

variable "ses_feedback_queue_name" {
  description = "SES bounce/complaint queue (age alarm); \"\" disables it"
  type        = string
  default     = ""
}

# for_each keys must be known at plan time, and the ARN / queue name are not
# (they are apply-time attributes) — so the alarms are switched by plain flags.
variable "enable_acm_alarm" {
  description = "Create the certificate-expiry alarm (needs certificate_arn)"
  type        = bool
  default     = false
}

variable "enable_ses_queue_alarm" {
  description = "Create the SES feedback queue age alarm (needs ses_feedback_queue_name)"
  type        = bool
  default     = false
}

# ── Structured-log alarms (logs.tf, LOGGING.md §Alerts) ─────────────────────
variable "http_5xx_ratio_percent" {
  description = "Application 5xx ratio (percent of access-log requests) that raises L-02."
  type        = number
  default     = 2
}

variable "http_5xx_min_requests" {
  description = "Minimum requests per evaluation period before the 5xx ratio is evaluated (quiet periods never alarm)."
  type        = number
  default     = 50
}

variable "http_5xx_period_seconds" {
  description = "Evaluation period for the application 5xx ratio."
  type        = number
  default     = 300
}

variable "failed_login_burst_threshold" {
  description = "Failed logins in 5 minutes, across all sources, that raise L-03."
  type        = number
  default     = 20
}

variable "mfa_failure_burst_threshold" {
  description = "Failed MFA codes in 5 minutes, across all users, that raise the MFA brute-force alarm (R1-6). One mistyped code is normal."
  type        = number
  default     = 10
}

variable "failed_login_ip_threshold" {
  description = "Failed logins in 5 minutes from ONE source address that raise L-03b."
  type        = number
  default     = 10
}

variable "enable_failed_login_ip_rule" {
  description = "Create the Contributor Insights rule (+ alarm) ranking failed logins by client_ip (~USD 0.50/month plus matched events). OFF by default (LSA-08): browser logins reach the API through the Vercel rewrite, so client_ip is Vercel's shared egress network for every user; the rule would rank unrelated users together and a WAF block on that address would block everyone. Enable only once the edge-token path supplies the real client address."
  type        = bool
  default     = false
}

variable "alarm_providers" {
  description = "Provider labels (provider-instrumentation.ts) that get a failure alarm."
  type        = list(string)
  default     = ["meta_graph", "openai", "tap", "unifonic"]
}

variable "provider_failure_threshold" {
  description = "Provider 5xx/429/timeout/network failures per 5 minutes (sustained 10 minutes) that raise L-08."
  type        = number
  default     = 10
}

variable "enable_log_silence_alarms" {
  description = "Alarm when the api/worker app.heartbeat stops for 10 minutes. Disable alarm actions during planned scale-to-zero."
  type        = bool
  default     = true
}

variable "waf_mode" {
  description = "RL-09: the WAF mode (count|block) — WAF rate-rule alarms watch CountedRequests in count mode, BlockedRequests in block mode"
  type        = string
  default     = "count"
}

variable "waf_rate_rules_block_only" {
  description = "Staged rate-rule enforcement (same list as the WAF module). null = every rate rule follows waf_mode."
  type        = list(string)
  default     = null
}

variable "http_429_burst_threshold" {
  description = "RL-09: app HTTP 429 responses per 5 minutes that raise the 429-burst alarm (14-day baseline: 0)"
  type        = number
  default     = 200
}

variable "waf_rate_rule_threshold" {
  description = "RL-09: requests per 5 minutes one WAF rate rule may count/block before alarming (14-day baseline: 0)"
  type        = number
  default     = 50
}

variable "enable_provider_reconcile_alarm" {
  description = "PAY-017: alarm when the daily Tap provider reconciliation stops logging its summary. Enable only where Tap is the live payment provider (the sweep is silent otherwise)."
  type        = bool
  default     = false
}

variable "minimal_alarms" {
  description = "Create no metric alarms from the operational catalogue (simple, 5xx-rate, log and WAF-rate alarms). For an on-demand environment (staging): every alarm is billed per month and treats a stopped stack as breaching. Default false = unchanged behaviour."
  type        = bool
  default     = false
}

variable "enable_security_event_rules" {
  description = "P1-04: EventBridge rules that alert on destructive/tamper API calls (KMS, CloudTrail/GuardDuty, Backup, RDS, S3, Secrets Manager, security groups). Regional events only; IAM/root events are global (global-events region) and not covered."
  type        = bool
  default     = true
}

variable "enable_backup_freshness_alarm" {
  description = "P2-01: alarm when AWS Backup completes no job for 26 hours. Default off until `aws cloudwatch list-metrics --namespace AWS/Backup --metric-name NumberOfBackupJobsCompleted` shows the metric exists for this account (a missing metric would alarm permanently)."
  type        = bool
  default     = false
}

variable "backup_freshness_dimensions" {
  description = "Infra readiness P0-6: dimensions of the freshness alarm's metric. AWS Backup publishes NumberOfBackupJobsCompleted per ResourceType and BackupVaultName (AWS Backup devguide, cloudwatch.html); a dimension set AWS does not publish is a missing metric, which this alarm treats as breaching. Must match `aws cloudwatch list-metrics --namespace AWS/Backup --metric-name NumberOfBackupJobsCompleted` exactly. Empty = the old dimensionless form."
  type        = map(string)
  default     = {}
}

variable "rds_read_latency_threshold_seconds" {
  description = "Infra readiness P0-6: warn when RDS ReadLatency p90 stays above this for 5 minutes. 0.02 s is AWS's recommended-alarm starting point; tune it from the 14-day baseline."
  type        = number
  default     = 0.02
}

variable "rds_write_latency_threshold_seconds" {
  description = "Infra readiness P0-6: warn when RDS WriteLatency p90 stays above this for 5 minutes. 0.02 s is AWS's recommended-alarm starting point; tune it from the 14-day baseline. Expect it to fire while a Multi-AZ conversion loads the standby."
  type        = number
  default     = 0.02
}

# ── P1 additions (infra audit 2026-11-13) ───────────────────────────────────
variable "enable_renewal_alarms" {
  description = "P1-4 / MON-03: alarm when the daily subscription renewal run is missing and on declined renewals. Enable together with TAP_RECURRING_ENABLED, AFTER the image that emits subscription.renewal.* is live (a missing event is treated as breaching)."
  type        = bool
  default     = false
}

variable "enable_queue_emf_alarms" {
  description = "P1-3 / A6: alarm on the QueueWaiting*/QueueOldestWaitingAgeSeconds metrics the worker emits (EMF). Enable only after the worker image that emits them is live."
  type        = bool
  default     = false
}

variable "queue_backlog_warning" {
  description = "A6: waiting jobs in the busiest queue that raise the backlog warning (3 consecutive 5-minute periods)."
  type        = number
  default     = 500
}

variable "queue_oldest_age_seconds" {
  description = "A6: age in seconds of the oldest waiting job that raises the critical alarm (2 consecutive 5-minute periods)."
  type        = number
  default     = 600
}

variable "enable_synthetics_canary" {
  description = "P1-5 / A9: CloudWatch Synthetics canary that calls the public health and readiness endpoints every 5 minutes (about USD 10/month)."
  type        = bool
  default     = false
}

variable "canary_runtime_version" {
  description = "Synthetics runtime. Verify it is still offered (aws synthetics describe-runtime-versions) before applying."
  type        = string
  default     = "syn-nodejs-puppeteer-9.1"
}

variable "canary_health_path" {
  type    = string
  default = "/api/v1/health"
}

variable "canary_readiness_path" {
  description = "Readiness endpoint (database + Redis). Must be reachable without credentials."
  type        = string
  default     = "/api/v1/system/health/readiness"
}

variable "enable_paging" {
  description = "SIA-03: create the paging SNS topic and the EventBridge rule that pages on critical-*/sec-* alarms"
  type        = bool
  default     = false
}

variable "paging_endpoints" {
  description = "SIA-03: paging subscriptions, e.g. [{ protocol = \"sms\", endpoint = \"+9665...\" }] or an https incident-tool URL. Pass with TF_VAR_paging_endpoints (personal data, never committed)."
  type = list(object({
    protocol = string
    endpoint = string
  }))
  default   = []
  sensitive = true

  validation {
    condition     = alltrue([for e in var.paging_endpoints : contains(["sms", "https", "email", "email-json"], e.protocol)])
    error_message = "paging_endpoints protocol must be sms, https, email or email-json."
  }
}

variable "otp_send_failure_threshold" {
  description = "Patient verification codes that could not be sent in 5 minutes before the OTP send-failure alarm fires (spec 022)."
  type        = number
  default     = 5
}

variable "otp_send_spike_threshold" {
  description = "Verification SMS sent in 5 minutes above which the SMS-pumping alarm fires (spec 022). Size from the OtpSent baseline."
  type        = number
  default     = 300
}

variable "otp_verify_failure_threshold" {
  description = "Wrong or expired verification codes in 5 minutes that raise the OTP guessing alarm (spec 022)."
  type        = number
  default     = 50
}

# ── Alert notification policy (specs/023, notification-policy.tf) ──────────────────────────────────────
variable "email_all_alarm_states" {
  description = "Rollback switch for the alert-noise policy: true = every alarm mails on ALARM and OK again (pre-2026-12-14 behaviour). Default false = critical mails + recovery, high mails, warning is dashboard only."
  type        = bool
  default     = false
}

variable "email_ecs_task_failure_events" {
  description = "Also mail every abnormal ECS service task stop (EventBridge ecs-task-failed). Default false: the sustained-impact alarms and ecs-deployment-failed cover it."
  type        = bool
  default     = false
}

variable "deployment_alarms" {
  description = "P1-3: create the two ECS deployment-protection alarms (critical-api-5xx-rate, warning-alb-unhealthy-targets) even with minimal_alarms, and expose their names in deployment_alarm_names."
  type        = bool
  default     = false
}
