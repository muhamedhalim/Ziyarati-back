# Alert notification policy (email)

| | |
|---|---|
| **Decided** | 2026-12-14, owner request (specs/023 §4 "Email Alert Noise Reduction") |
| **Code** | `infra/terraform/modules/monitoring/notification-policy.tf` (routing), alarm files in the same module, `.github/workflows/terraform.yml` (drift issue) |
| **Status** | **Implemented and tested in code (monitoring 34/34, platform tests). NOT applied: production still mails under the old rules until the reviewed apply.** |
| **Rollback** | `email_all_alarm_states = true` in the production root (every alarm mails on ALARM and OK again; the composite is removed) |

## 1. Rule

**Email only when a person must act: an outage, data-loss risk, a failed or missing backup, or a resource about to run out.**
Nothing was deleted to cut volume. Every alarm still exists, keeps its history and is visible in CloudWatch → Alarms
and on the `zt-production` dashboard. Only who gets an **email** changed.

| Severity | Which alarms | Email | Recovery (OK) email | Missing data |
|---|---|---|---|---|
| **Critical** | every `critical-*` alarm, the `sec-*` CloudTrail guardrail alarms, backup freshness, restore validation, security EventBridge rules (KMS, trail, vault, RDS deletion) | **Immediately** | **Yes**: it ends the incident | `breaching` only where silence itself is the failure (no healthy target, worker not running, logs silent, canary, daily-run heartbeats, freshness, no DB connections); otherwise `notBreaching` |
| **High** | the `warning-*` alarms on the HIGH list (§3): lead time before exhaustion, or a security/compliance decision | Yes, after the alarm's evaluation window | **No** (the condition is slow; the next ALARM mail is the reminder) | `notBreaching` |
| **Warning** | every other `warning-*` alarm | **No: dashboard only** | No | `notBreaching` |
| **Informational** | routine events (RDS starts/stops/reboots, single task stops, repeated drift reports) | **No** | — | — |

Every alarm description now starts with `SEVERITY | environment |`, and each alarm carries a `Severity` tag. The
SNS email already contains the alarm name (`zt-production-…` or `zt-staging-…`), the resource dimensions, the observed
value and threshold (`NewStateReason`), and the description (impact and action). No payload, secret or patient
data is in any alarm or event mail: alarms carry metric values, events carry resource names and states.

**Production vs staging.** Every name starts with `zt-<environment>-` and every description with the environment.
Staging runs `minimal_alarms = true` (no catalogue) and mails `alerts@ziyaratech.com`, which cannot receive mail
(no MX record), so staging sends no email today.

## 2. Deduplication

**API outage → one email.** These six critical alarms all fire during the same outage. They no longer mail one by
one; the composite `zt-production-critical-api-availability` = `ALARM(any of them)` sends **one** ALARM mail and
**one** recovery mail per incident:
`critical-alb-no-healthy-targets`, `critical-api-tasks-below-min`, `critical-api-5xx-rate`, `critical-app-5xx-count`,
`critical-alb-target-5xx-count`, `critical-external-availability`.
The members stay as alarms (dashboard, paging rule, ECS deployment rollback use them).

**Not deduplicated (known):** the SIA-03 paging rule still pages once per `critical-*`/`sec-*` alarm *state change*,
including composite members. Paging goes to `TF_VAR_paging_endpoints` (phone/incident tool). **Do not subscribe the
same mailbox to paging**, or each critical arrives twice.

## 3. HIGH list (still mails)

| Alarm (key prefix) | Why it earns an email |
|---|---|
| `warning-rds-free-storage` (< 20 % of initial) | Storage exhaustion approaching; RDS autoscaling has a ceiling (200 GB) |
| `warning-rds-connections` (> 60 % of 300) | Connection ceiling approaching |
| `warning-rds-cpu-credits` (< 50) | Burstable throttle cliff approaching |
| `warning-rds-read-latency`, `warning-rds-write-latency` (p90, 5 min) | Sustained storage slowness; also a Multi-AZ standby still loading |
| `warning-redis-memory-*` (> 60 %) | `noeviction`: 100 % = every enqueue fails |
| `warning-redis-replication-lag-*` (> 30 s) | A failover now could lose queued work |
| `warning-outbox-paused-redis-memory` | Delivery held back by Valkey memory |
| `warning-queue-backlog` | Scheduled work (reminders) piling up |
| `warning-worker-memory` (> 85 %) | OOM kill of the only worker (min 1, owner decision) |
| `warning-db-connection-timeouts` | Requests/jobs giving up on the DB pool; can feed itself |
| `warning-ses-bounce-rate`, `warning-ses-complaint-rate` | SES account-review risk: stop campaigns |
| `warning-ses-feedback-dlq`, `warning-ses-feedback-queue-age` | Suppressions not recorded (compliance) |
| `warning-tap-webhooks-rejected`, `warning-tap-webhook-refetch-failed` | Secret mismatch after rotation, or probing |
| `warning-otp-send-failures` | Patients cannot sign in |
| `warning-otp-send-spike`, `warning-otp-global-budget-80`, `warning-ai-guest-budget-80` | Direct cost / approaching a hard budget |
| `warning-refresh-token-reuse`, `warning-mfa-factor-removed`, `warning-mfa-recovery-code-used`, `warning-mfa-failure-burst`, `warning-failed-login-burst` | Security event needing a human decision |

## 4. Changes, one by one

| Rule | Before | After | Reason |
|---|---|---|---|
| All `critical-*` metric alarms (catalogue, logs, P1, canary, renewal, reconcile) | mail ALARM + OK | **Retained**: mail ALARM + OK (except the 6 composite members) | Outage / data / money risk |
| 6 API-outage criticals | 6 mails + 6 recovery mails per outage | **Modified**: no own mail; composite mails once | Deduplication |
| `critical-api-availability` composite | — | **New** | One mail per API outage |
| HIGH warnings (§3) | mail ALARM + OK | **Modified**: mail ALARM only | Lead time matters; recovery mail is noise |
| Other `warning-*` (API p95/memory/CPU, RDS CPU, failed jobs, error lines, worker CPU, Valkey CPU, 5xx ratio/count warnings, ELB 5xx, job stalled/retry storm, email/webhook/booking/payment/provider failure bursts, 429 burst, WAF rate rules, single-IP failed logins, rate-limit degraded, renewal declines, campaign suspended, DB query failures, DB pool saturated, send outcome unknown, OTP verify failures, unhealthy targets) | mail ALARM + OK | **Modified**: dashboard only | Each is covered by a critical alarm with the same cause, or is informational. `warning-alb-unhealthy-targets` still drives ECS deployment rollback (P1-3) |
| EventBridge `rds-instance` | failover, failure, **availability**, low storage, **recovery**, deletion | **Modified**: failover, failure, low storage, deletion | "availability" mails every start/stop/reboot incl. the Friday maintenance window; an outage is caught by `critical-rds-no-connections` and the API composite |
| EventBridge `ecs-task-failed` | mail per abnormally stopped service task | **Removed from email** (opt back in: `email_ecs_task_failure_events = true`) | A crash loop mailed once per task; impact is covered by `critical-api-tasks-below-min`, `critical-worker-not-running`, and `ecs-deployment-failed` |
| EventBridge `ecs-deployment-failed` | mail | **Retained** | Failed / rolled-back deployment |
| EventBridge `backup-job-failed`, `backup-copy-failed`, `backup-restore-failed` | mail | **Retained** | Backup failure |
| `backup-no-completed-job-26h` (freshness) | mail (described "HIGH") | **Retained, relabelled CRITICAL** | Missing recovery points |
| `critical-restore-validation-failed` | mail ALARM + OK | **Retained**, description prefixed | DR validation failure |
| `critical-sns-delivery-failed` | mail via infra-events | **Retained** | Alerts not reaching anyone |
| Security EventBridge rules (KMS, CloudTrail/GuardDuty, vault, RDS deletion, deletion-protection off, S3 policy, secret deletion, SG ingress) | mail | **Retained** | Tampering / data-recovery threats. SG ingress also fires on approved applies (rare; kept on purpose) |
| `sec-*` CloudTrail metric alarms (account-baseline) | mail + page | **Retained** | Security |
| `zt-production-waf-webhook-flood` (WAF module) | mail | **Retained** | Rare; webhook abuse |
| GuardDuty findings ≥ 7 | page | **Retained** | Security |
| AWS Budgets (actual 50/80/100 %, forecast 100 %) | mail | **Retained** | Cost overrun is actionable |
| Terraform nightly drift issue | new comment + red run **every night** while drift exists | **Modified**: comment + red run only when the drift list changes (fingerprint in the issue) | The open issue is the reminder |
| GitHub deploy / CI failure mails | GitHub default (to the person who triggered the run) | Unchanged | Outside Terraform; tune in GitHub → Settings → Notifications → Actions ("only failed workflows") |

## 5. Not changed, needs a look after the apply

- **ElastiCache direct notifications** (`notification_topic_arn` → infra-events). ElastiCache publishes every
  replication-group event to that topic. If the mailbox receives routine events (for example daily snapshot
  completions), add an SNS subscription filter policy on the infra-events email subscriptions that keeps
  EventBridge events, alarm messages and the failover/node-replacement ElastiCache events. It is **not** added now:
  a wrong filter silently drops critical mail, so it must be built from real message bodies and tested on staging.
- **Pending subscription** `Dev@ziyaratech.com` (no MX record): it receives nothing until the domain has mail.
- **Thresholds** are unchanged (sized earlier from 14-day baselines and resource limits; RDS latency from P0-6
  variables). Re-check them after 30 days of launch traffic.

## 6. After the apply, verify

```bash
# 1. Composite exists and is OK
aws cloudwatch describe-alarms --alarm-types CompositeAlarm --alarm-name-prefix zt-production-critical-api-availability \
  --query "CompositeAlarms[].{n:AlarmName,s:StateValue,a:AlarmActions}"
# 2. A warning has no actions, a high has only an alarm action, a critical has both
aws cloudwatch describe-alarms --alarm-names zt-production-warning-api-memory zt-production-warning-rds-free-storage zt-production-critical-rds-free-storage \
  --query "MetricAlarms[].{n:AlarmName,a:AlarmActions,ok:OKActions}"
# 3. Mail path still works: force one HIGH and one composite member (no real impact), then reset
aws cloudwatch set-alarm-state --alarm-name zt-production-warning-rds-free-storage --state-value ALARM --state-reason "alert-policy test"
aws cloudwatch set-alarm-state --alarm-name zt-production-critical-app-5xx-count --state-value ALARM --state-reason "alert-policy test (expect ONE composite mail)"
```
Expect: one HIGH mail, one composite mail (plus one page from the paging rule), and the composite's recovery mail
once the member returns to OK at its next evaluation.
