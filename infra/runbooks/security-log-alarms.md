# Root-login and IAM-change alarms (no us-east-1)

**Status:** code written and `terraform test`-verified. **Nothing is applied.** Off by default
(`enable_security_log_alarms = false`).

## Why this design

| Option | Result |
|---|---|
| EventBridge rule in `eu-central-1` | **Does not work** for IAM, STS and console sign-in: those are global services and their events reach EventBridge only in `us-east-1`. |
| EventBridge rule in `us-east-1` | Works, but creates resources in `us-east-1` (rejected: `DATA-RESIDENCY.md` A.2b, and you do not want any there). |
| Point the existing trail at CloudWatch Logs | Works, but the trail also records S3 data events on the patient-document bucket, so every document read would be ingested into a second place (volume, cost, object keys). Rejected. |
| **Second management-only multi-Region trail → CloudWatch Logs in `eu-central-1` → metric filters → alarms → existing SNS topic** | **Chosen.** A multi-Region trail with global service events records IAM/STS/sign-in events, and CloudTrail's CloudWatch Logs delivery sends all Regions' events to one log group in the trail's home Region. No `us-east-1` resource. |

Files: `infra/terraform/modules/account-baseline/security-log-alarms.tf` (+ policy changes in `main.tf`).

## What it detects

| Alarm | Fires on |
|---|---|
| `<name>-sec-root-usage` | any root console login or root API call |
| `<name>-sec-console-login-without-mfa` | successful IAM-user console login with no MFA |
| `<name>-sec-iam-identity-or-credential-change` | CreateUser/AccessKey/LoginProfile/Role, trust-policy update, MFA deactivation, OIDC provider change |
| `<name>-sec-iam-policy-change` | policy create/version/attach/detach/delete, inline policy put/delete |
| `<name>-sec-iam-membership-boundary-or-deletion` | AddUserToGroup/RemoveUserFromGroup, group/user/role/key/login-profile deletion, permissions-boundary changes, OIDC provider changes, password policy changes, EnableMFADevice (Stage 6, 2026-11-16) |
| `<name>-sec-admin-role-assumed` | the MFA operator role assumed, or the CI apply role assumed through GitHub OIDC |
| `<name>-sec-cloudtrail-config-change` | StopLogging, DeleteTrail, UpdateTrail, PutEventSelectors, PutInsightSelectors (log-based twin of the EventBridge rule `audit-trail-tamper`) |
| `<name>-sec-guardduty-config-change` | detector deleted/updated, members removed, findings archived, filters or IP sets created/changed |
| `<name>-sec-log-bucket-policy-change` | policy/ACL/Block Public Access/versioning/encryption/lifecycle/object lock/replication/deletion of the CloudTrail bucket and every bucket in `protected_bucket_names` (the Terraform state bucket) |
| `<name>-sec-backup-copy-or-share-change` | backup vault or plan created/changed, a copy job started by a person (scheduled AWS Backup copies are excluded), vault policy set |
| `<name>-sec-snapshot-copy-share-or-export` | RDS/EBS snapshot copied, shared or exported, cross-region replica or automated-backup replication, S3 replication configured |
| `<name>-sec-legacy-admin-user-activity` | only when `legacy_admin_user_name` is set: any API call by the retired administrator IAM user. Enable it in the same change that deactivates the key; before that it would fire on every workstation call |
| `<name>-sec-log-delivery-stalled` | **no** events reached the log group for 2 h (the feed is broken and every other alarm here is blind) |

These also fire on approved Terraform applies. That is intended.

## Coverage limits (do not read this as full coverage)

* **Not live until applied and opted in.** Until then root and IAM events are not alarmed anywhere.
* **Latency:** CloudTrail → CloudWatch Logs is typically ~5 min, then one 5-minute alarm period. Plan on detection in roughly 10–15 minutes.
* **KMS events are excluded from this trail** (they would dominate ingestion). KMS tampering is covered by the separate in-region EventBridge rule in `modules/monitoring/security-events.tf`.
* **An attacker with admin** could stop this trail and silence the alarms. Second line: the EventBridge `audit-trail-tamper` rule and the stalled-feed alarm. Real protection against that is the SCP/Organization work (P1-02/P1-07).
* **Alert delivery** still goes to the existing SNS topic (email). No pager yet (P1-06).
* **[U] Unverified live:** that global events actually land in the log group. Verify once after the first approved apply (below).

## Cost (approximate; confirm with the AWS Pricing Calculator)

* Second copy of management events: about $2 per 100,000 events.
* CloudWatch Logs ingestion about $0.5 per GB + 90 days storage.
* At current volume (test tenants only) this is expected to be well under a few dollars a month. KMS events, the biggest source, are excluded.

## How to enable (needs your approval and AWS access)

1. In `infra/terraform/environments/production/terraform.tfvars` add `enable_security_log_alarms = true`.
2. `terraform plan`. Expect only: 1 trail, 1 log group, 1 IAM role + policy, 5 metric filters, 5 alarms, plus edits to the trail bucket policy and the trail KMS key policy. **Stop if anything is destroyed or replaced.**
3. Apply through the gated path (`terraform.yml`, `infra-production` environment).

## Verify after apply (the [U] item)

```bash
# 1. The trail is logging and delivering to CloudWatch Logs
aws cloudtrail get-trail-status --name zt-production-security-trail \
  --query '{logging:IsLogging,cwLogsErr:LatestCloudWatchLogsDeliveryError,cwLogs:LatestCloudWatchLogsDeliveryTime}'

# 2. Cause a harmless IAM event, then look for it (wait ~10 min)
aws iam create-policy --policy-name zt-alarm-test --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"s3:ListAllMyBuckets","Resource":"*"}]}'
aws iam delete-policy --policy-arn arn:aws:iam::<account-id>:policy/zt-alarm-test
aws logs filter-log-events --log-group-name /aws/cloudtrail/zt-production-security \
  --filter-pattern '{ $.eventName = "CreatePolicy" }' --max-items 3
```

Expected: the event appears in the log group and `zt-production-sec-iam-policy-change` goes to `ALARM` and emails
the topic. For root events use a real root sign-in (you, with MFA) and confirm `…-sec-root-usage` fires. If the
IAM test event does **not** appear, the global-event assumption is wrong for this account: stop and tell the owner;
do not claim root/IAM coverage.

## Rollback

Set `enable_security_log_alarms = false` and apply. The trail, log group, role, filters and alarms are removed; the
S3 objects already written under `security/` stay until lifecycle expiry.
