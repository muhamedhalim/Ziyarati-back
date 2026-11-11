# Incident response — security incidents and personal-data breaches

Audit item R1-8 (2026-11-11), residency plan sections 16, 19, 23. Production-gate item `incident-response-runbook` **stays open** until section 1 is filled in by named people and the tabletop in section 11 has been run and recorded.

**What this document is.** An operating procedure built only on controls that exist in this repository and in the production account. **What it is not.** Legal advice, a statement that the platform complies with the PDPL or any other law, or a record that anyone has been appointed. Anything that depends on law or on a person (who is notified, by when, in what form, who is on call) is a blank on purpose. Counsel decides the legal clock; this file never states one. Times marked *proposed* are internal targets the owner must confirm or change.

## 1. Fill in before first use (owner action, nothing here is pre-filled)

| Item | Value |
|---|---|
| Incident commander (IC), primary / backup | |
| Technical lead, primary / backup | |
| Communications owner (clinics, processors) | |
| Counsel / DPO contact (`LC`) | |
| Regulator notification: recipient, channel, **deadline** (from counsel) | |
| Clinic (controller) notification: contact per tenant, deadline from each contract | |
| Processor contacts: OpenAI, Meta, Tap, Vercel, AWS, GitHub, SES | |
| Incident record location (access-restricted; never patient data) | |
| Out-of-hours route that reaches a human (tested, date) | |
| Date this table was last reviewed | |

**Single-maintainer reality.** Today the platform is run by one person. Every role below can be held by the same person, but the backup column must name a second human who can act if the primary is unreachable; a runbook with the same name in both columns is a gap, not a plan. Record that gap rather than hiding it.

## 2. Roles

| Role | Does | Must not |
|---|---|---|
| **Incident commander** | Owns the decision log; declares and downgrades severity; decides contain / notify / restore; the only person who closes the incident | Debug at the same time as commanding |
| **Technical lead** | Scopes with facts, runs containment and recovery, preserves evidence, proposes the root cause | Change anything that destroys evidence (section 6) |
| **Communications owner** | Drafts and sends every outside message from section 8, after the IC and counsel approve | Send a message that states a legal conclusion |
| **Counsel / DPO** | Decides whether this is a notifiable breach, to whom, by when | — |
| **Scribe** | Timestamps decisions in the incident record | — |

## 3. Severity

Internal priority, **not** a legal classification. Response times are *proposed*.

| Level | Meaning | Examples | Acknowledge | Contain started |
|---|---|---|---|---|
| **SEV1** | Confirmed or probable exposure of patient or clinical data (D2-D6), loss of clinical-record integrity, or full loss of the service | A clinic sees another clinic's data; stolen task-role credentials used; database destroyed or encrypted; `sec-backup-destruction` / `sec-rds-destruction` fires for an action nobody planned | 15 min | 1 h |
| **SEV2** | Attempted or contained exposure; secret exposure with no evidence of use; a security control failed | Repeated refresh-token reuse; a leaked key not yet used; MFA removed without a request; WAF block burst with a real route affected | 1 h | 4 h |
| **SEV3** | Vulnerability or misconfiguration with no evidence of exploitation; degraded but safe | A finding from an audit or scan; an alarm stuck in ALARM with a known cause | 1 business day | planned |
| **SEV4** | Informational, hygiene | Dependency advisory with no reachable path | — | backlog |

When unsure between two levels, take the higher one and downgrade with a logged reason.

## 4. Detect — what raises an alert today

Alerts go to the SNS topics `zt-production-alerts` (alarms) and `zt-production-infra-events` (security EventBridge rules). **Delivery to a human is proven for exactly one mailbox**; a second subscription (`alerts@…`) was still `PendingConfirmation` on 2026-11-11 and no MX record exists for the domain, so that address cannot receive mail. Treat alert delivery as a single point of failure until section 1 lists a tested out-of-hours route.

| Signal | Source (name in AWS) | First severity guess |
|---|---|---|
| Root login or root API call | `zt-production-sec-root-usage` (needs `enable_security_log_alarms`) | SEV1 until explained |
| IAM user/key/role/policy change | `…-sec-iam-identity-or-credential-change`, `…-sec-iam-policy-change` (same flag) | SEV2; SEV1 if nobody ran Terraform |
| Console login failures, without MFA | `…-sec-console-login-failures`, `…-sec-console-login-without-mfa` | SEV2 |
| Burst of AccessDenied calls | `…-sec-unauthorized-api-calls` | SEV3; SEV2 with other signals |
| CloudTrail stopped or changed | EventBridge `zt-production-sec-audit-trail-tamper` | SEV1 |
| Backup, RDS, KMS, secret, bucket or security-group destruction / exposure | EventBridge `…-sec-backup-destruction`, `-rds-destruction`, `-rds-deletion-protection-off`, `-kms-key-disable-or-delete`, `-secret-deletion`, `-s3-bucket-exposure-or-purge`, `-security-group-world-open` | SEV1 unless it matches an approved change |
| Failed-login burst, refresh-token reuse | `…-warning-failed-login-burst`, `…-warning-refresh-token-reuse` | SEV2 |
| MFA brute force, factor removed, recovery code used | `…-warning-mfa-failure-burst`, `…-mfa-factor-removed`, `…-mfa-recovery-code-used` (R1-6, after apply) | SEV2 |
| Tap webhook rejected / charge not routed to the clinic merchant | `…-warning-tap-webhooks-rejected`, `…-critical-tap-misrouted-charge` | SEV2 / SEV1 |
| Daily Tap reconciliation missing | `…-critical-provider-reconcile-missing` (30 h window) | SEV3, SEV2 if payments are live |
| Service down or silent | `…-critical-api-logs-silent`, `…-worker-logs-silent`, `…-alb-no-healthy-targets` | availability, SEV1 if data is also at risk |
| Threat findings, external access | GuardDuty detector, IAM Access Analyzer | per finding |
| Clinical record reads | `clinical_access_logs` (application) | evidence source |
| Vendor or customer report | email, support | per report |

**Not yet in place** (so an incident of these kinds may go unnoticed): AWS Config and Security Hub, malware scanning of uploads until `MALWARE_SCAN_MODE` is enabled, a non-email alert channel, MFA enforcement, the second confirmed alert recipient.

## 5. Triage — first hour

1. IC opens the incident record: time, reporter, what was seen, severity guess. **Never paste patient data** into tickets, chat or vendor cases; use ids.
2. Scope with facts, not guesses: which tenants, which data classes (`DATA-CLASSIFICATION.md`), which flow (`DATA-RESIDENCY.md` Part D), which processor (`SUBPROCESSORS.md`), which time window.
3. Read-only first look (all exist today): application logs (JSON, scrubbed; correlate by `request_id`, `user_id`, `tenant_id`, `job_id`), CloudTrail, WAF logs, `clinical_access_logs`, the activity log and the platform-admin audit trail, `infra/scripts/post-apply-live-checks.sh`.
4. For SEV1 and SEV2: IC informs counsel now. The legal clock starts from counsel's answer, never from a number in this file.
5. Decide who holds which role (section 2). If one person holds all, write that down.

## 6. Preserve evidence — before containing where possible

- CloudTrail log-file validation stays on. Do not delete, shorten or "clean" a log group, bucket version, backup or snapshot while an incident is open. The weekly retention sweep is a dry run unless `RETENTION_SWEEP_APPLY=true`; if that was ever set, unset it for the duration.
- Export the relevant window of CloudTrail, WAF, ALB and application logs into the incident record (hashes noted).
- Take a manual RDS snapshot / AWS Backup recovery point before any restore or destructive repair.
- Do not restart or redeploy a suspect task before copying its logs; ECS Exec is off in production by design.
- Application logs show shape, not content (scrubbed at write time): correlate through ids.

## 7. Contain — use what exists

| Situation | Action | Reference |
|---|---|---|
| Secret or token leaked | Rotate it with the documented overlap, revoke sessions, re-encrypt provider credentials where applicable | `runbooks/secret-rotation.md`, `runbooks/valkey-token-rotation.md`, `DISASTER-RECOVERY.md` DR-7 |
| Staff or tenant account abused | Disable the user; revoke sessions (refresh-token family revocation); suspend the tenant if needed | platform-admin console, `tenant-offboarding.service.ts` |
| Channel leaking content | Switch the provider to `noop` for e-mail, disable WhatsApp per tenant, or switch the AI feature off | `DATA-RESIDENCY.md` Part F off-switch column |
| Payments suspect | Keep patient payments disabled (`TAP_BOOKING_PAYMENTS_ENABLED` stays `"false"`); pause the provider; reconcile against Tap read-only | `runbooks/tap-payments-rollout.md` |
| Bad release | Roll back by image tag with the rollback workflow | `deploy-aws.yml`, `DEPLOYMENT.md`, `DISASTER-RECOVERY.md` DR-2 |
| Database or backups at risk | Do not delete anything; snapshot first; restore only after the entry path is closed | `DISASTER-RECOVERY.md` DR-1, DR-6 |
| AWS account suspected compromised | Revoke the deploy and apply roles, deactivate the admin access key, rotate KMS-protected secrets, preserve CloudTrail first | `SECURITY.md` section 2 |
| Data copied outside the Region | Treat as a control failure; record it | `runbooks/org-guardrails-rollout.md` |

Containment that needs a production change still needs the person who owns that change; the IC records who approved it and when.

## 8. Notify — blanks to be filled with counsel

Ziyarati acts as a processor for clinic data and may be a controller for some flows (`DATA-RESIDENCY.md` L9). Who notifies whom depends on that split; do not assume it.

| Who | When | Content | Owner | Approved by | Sent (date / ref) |
|---|---|---|---|---|---|
| Regulator | per counsel | per counsel | | | |
| Affected clinics (controllers) | per each contract and counsel | what happened, when, which data classes, what the clinic should do | | | |
| Affected individuals | only if counsel or the clinic decides | | | | |
| Processors involved (Tap, Meta, OpenAI, AWS, Vercel) | as needed | what we need from them | | | |

**Message rules.** State facts and times; say what is not yet known; no legal conclusion ("breach", "compliant") unless counsel approved the wording; no patient data; one named sender; keep a copy in the incident record.

## 9. Recover

Restore from a backup only after the entry path is closed. Verify integrity (invoice totals, appointment constraints, row counts against the pre-incident snapshot) before reopening to users. Rotate any secret that touched the affected systems. Re-enable disabled channels one at a time and watch the alarms in section 4.

## 10. Close and learn

Within 5 business days (*proposed*): root cause, data classes and tenants affected, timeline, actions, deletion evidence where data was removed, the control that failed, and an owner and due date for each fix. Add a test, an alarm or a gate for the failure where one is possible. Update `DATA-RESIDENCY.md` Part E if an outstanding item changed. Only the IC closes the record.

## 11. Exercise (required before the gate item can be satisfied)

Run one tabletop with a SEV1 scenario; record date, participants and gaps. Re-run after any change to section 1, and at least yearly (*proposed*).

### Tabletop script (30-45 minutes)

Participants: IC, technical lead, counsel/DPO contact, one clinic-facing person.

1. **Inject (minute 0).** "GuardDuty reports the production task-role credentials used from an unknown IP; 20 minutes later support reports a clinic seeing another clinic's patient list." Who is paged, by what route, how long did it take? (sections 3-4)
2. **Scope (minute 10).** Which tenants, data classes, flow? First query, and who can run it? (section 5)
3. **Contain (minute 20).** Pick an action from section 7. Who approves, and can they do it without the compromised credential? (section 7)
4. **Notify (minute 30).** Fill the section 8 table with the names and deadlines from section 1. Stop at the first blank: that blank is the gap.
5. **Recover and close (minute 40).** Which recovery point, and what is the measured time (16.5 min database restore, without application cut-over)? (sections 9-10)

Second scenario to rehearse: "`zt-production-sec-audit-trail-tamper` fires at 02:00 and the only subscribed mailbox is asleep." The answer to who wakes up is the gap.

Outputs: dated record, participants, every blank found, owner and due date per gap. The gate item can be marked satisfied only with that record attached and the section 1 table filled by named people.
