# On-call, severity and escalation (P2-5 / REL-05)

Today ZiyaraTech has one operator. This document says what happens anyway, and what changes when a second person
exists. It is a starting point: fill the **Contacts** table, then rehearse it (tabletop below).

## Who gets alerts

| Channel | Source | Receivers |
|---|---|---|
| `zt-production-alerts` (email) | all CloudWatch alarms (OK transitions too) | the confirmed addresses in `alert_emails`; a second address only counts once it is confirmed |
| `zt-production-infra-events` (email) | ECS failures, RDS and ElastiCache events, SNS delivery failures, backup alarms | same |
| `zt-production-paging` (email now; SMS / incident tool optional) | SIA-03: every `zt-production-critical-*` and `zt-production-sec-*` alarm entering ALARM (EventBridge rule `zt-production-page-on-critical-alarm`) and GuardDuty findings of severity >= 7 | **Live since 2026-11-24.** Always subscribes the `alert_emails` (primary + Dev@, both confirmed), so CI applies keep it. Tested 2026-11-24 07:53 and 10:48 UTC (forced `critical-api-5xx-rate`): EventBridge invoked, 2 paging emails delivered, 0 failed; the owner confirmed receipt in both mailboxes for both tests. Phone paging is optional: pass `TF_VAR_paging_endpoints` (`[{"protocol":"sms","endpoint":"+9665XXXXXXXX"}]` or an `https` incident-tool URL) at apply time, never committed; SMS needs the account out of the SNS SMS sandbox. Re-test: `aws cloudwatch set-alarm-state --alarm-name zt-production-critical-api-5xx-rate --state-value ALARM --state-reason "paging test"`; it returns to OK on its next evaluation |

Second email recipient (SIA-03): **done 2026-11-24.** `Dev@ziyaratech.com` is confirmed on `zt-production-alerts`, `zt-production-infra-events` and `zt-production-paging`, next to the primary address (re-check: `aws sns list-subscriptions-by-topic` shows no `PendingConfirmation`).

## Severity

| Level | Meaning | Examples | Response target |
|---|---|---|---|
| SEV1 | Patients or clinics cannot use the product, or data is at risk | `critical-external-availability`, `critical-alb-no-healthy-targets`, `critical-rds-no-connections`, data deletion, compromised credentials | acknowledge in 15 min, working on it immediately, 24 h |
| SEV2 | Degraded or a safety net is gone | `critical-*` on payments, DLQ depth, queue age, backup freshness, failed deploy rolled back | acknowledge in 1 h (working hours), fix the same day |
| SEV3 | Needs a look, no user impact yet | `warning-*` alarms, a single bounced mailbox | next working day |

## First 15 minutes (any SEV1/SEV2)

1. Acknowledge: reply on the alert thread with the time and your name.
2. Scope: is it all users (external canary red) or one clinic? Dashboard `zt-production`.
3. Last change: was there a deploy in the last hour? `aws ecs describe-services --cluster zt-production --services zt-production-api` (deployments), the GitHub deploy run.
4. If a bad release is the likely cause, roll back first (run the deploy workflow with `image_tag=<previous sha>`), investigate second.
5. Read the logs with the saved Logs Insights queries `ZiyaraTech/production/*` (`errors-last-hour`, `request-id`).
6. Write the incident log as you go (time, what you saw, what you changed). Template below.

NPHIES (insurance) incidents have their own scenarios, containment levels and alarm definitions: see [`nphies-incidents.md`](nphies-incidents.md).

## Escalation

| Step | Who | When |
|---|---|---|
| 1 | Owner (primary operator) | immediately |
| 2 | Second engineer or trusted contractor (**to be named**) | SEV1 not mitigated in 30 min |
| 3 | AWS Support | AWS-side failure suspected; note the current plan has no 24/7 support unless you buy one |
| 4 | Counsel / DPO | any suspected personal-data breach: the notification clock starts at awareness |
| 5 | Clinics (status message) | SEV1 longer than 30 min |

## Contacts (fill in; keep a printed copy offline)

| Role | Name | Phone | Backup contact |
|---|---|---|---|
| Owner / operator | | | |
| Second engineer | | | |
| Counsel / DPO | | | |
| Tap support | | | |
| Meta (WhatsApp) support | | | |
| AWS account owner (root, MFA device holder) | | | |

## Incident log template

```
Incident: <title>            Severity: SEV_    Started (UTC): <time>    Detected by: <alarm / user / me>
Impact: <who, since when>
Timeline: <time - action - result>
Root cause: <when known>
Fix: <what changed, who approved>
Follow-ups: <ticket / date>
```

## Rehearsals (required once, then twice a year)

**Tabletop (30 min, no AWS changes).** Walk through: (1) the 5xx alarm fires at 02:00 and the only operator is asleep:
who sees it, how, what do they do; (2) a clinic reports another clinic's data on screen; (3) the database is gone.
Record gaps in the incident log template and fix the contacts table. File the record as `infra/runbooks/on-call-drill-YYYY-MM-DD.md`.

**Staging game day.** Start staging (`infra/scripts/staging-power.sh`), then in this order, one at a time, recording
detection time and recovery time: stop one API task; force a Valkey failover; kill the worker; block the canary
path; force a failing readiness in a throwaway deploy and confirm the automatic rollback. Production is never used
for destructive tests; for production the safe alert fire test is `aws cloudwatch set-alarm-state` on one alarm per
family (the alarm returns to its real state on the next evaluation) plus a recorded confirmation from every recipient.
