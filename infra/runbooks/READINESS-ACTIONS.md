# Readiness actions: what is done in code, what needs you

Written 2026-11-06. **Nothing in this file has been applied to AWS, GitHub or Vercel.** Everything marked
"code" is committed on `master` locally and was tested offline only. Evidence labels: **[V]** verified here
(test or command output), **[U]** not verifiable without live access.

## 1. State of each plan item

| Item | State | Where | What is still needed |
|---|---|---|---|
| P0-01 repair `master` | **done on `origin/master`** (your own repair, `a02bb66`); my CI guard and alarms are cherry-picked on top | git | push (your approval) |
| P4-01 conflict-marker CI guard | code **[V]** | `scripts/ci/check-merge-markers.sh`, `backend-ci.yml` | branch protection making `backend-ci` required (GitHub setting) |
| P1-04 destructive-action alarms | code **[V]** (`terraform test`) | `modules/monitoring/security-events.tf` | approved apply |
| Root-login / IAM-change alarms, **no us-east-1** | code **[V]**, off by default | `modules/account-baseline/security-log-alarms.tf`, `runbooks/security-log-alarms.md` | set `enable_security_log_alarms = true`, approved apply, live test (the global-event assumption is **[U]**) |
| P2-01 backup failure alerts | code **[V]** | `modules/monitoring/main.tf` (3 rules) | approved apply. Freshness alarm is opt-in (`enable_backup_freshness_alarm`) after checking the metric exists |
| P2-05 worker-only S3 version purge | code + unit tests **[V]**; integration **[U]** | `src/modules/storage/*`, `src/worker/processors/storage-purge.processor.ts`, `infra/docs/STORAGE-PURGE-ROLLOUT.md` | run the rollout checklist; only then `restrict_api_version_purge = true` |
| P2-08 pre-migration recovery point | code + offline tests **[V]**, off by default | `infra/scripts/predeploy-recovery-point.sh`, `ecs-deploy.sh`, `modules/github-deploy` | `enable_predeploy_recovery_point = true`, apply, set 4 repository variables |
| P3-02 worker `/healthz` | code **[V]**, strict check off by default | `src/metrics/start-metrics-http-server.ts`, `modules/ecs` | deploy the image, then `worker_health_requires_200 = true` |
| P3-03 bounded migrations | code **[V]** | `src/config/run-migrations-with-lock.ts`, `infra/scripts/wait-ecs-task.sh`, `infra/docs/MIGRATIONS-BOUNDED.md` | optional: `MIGRATIONS_ON_BOOT = "false"` after a watched deploy |
| P4-02 CODEOWNERS | file **[V]** | `.github/CODEOWNERS` | GitHub: required reviewers on environments, code-owner review in branch protection |
| P4-03 migration lint | code **[V]** | `scripts/ci/check-migration-safety.cjs`, `backend-ci.yml` | none (runs on PRs) |
| P4-04c last-good tag | code **[V]**, off by default | `ecs-deploy.sh`, `modules/github-deploy` | `enable_last_good_sha_parameter = true`, apply, repo variable `LAST_GOOD_SHA_PARAM` |
| P0-02 / P0-04 live evidence | **blocked: no AWS access** | | read-only profile name from you |
| P0-03 gate deferrals | **your decision**, expires 2026-11-10 | `compliance/production-gate.yaml` (not modified) | section 4 |
| P1-01/02/03/05/06/07/08 | **AWS-side, your hands** | | section 3 |
| P2-02/03/04/06/07 | needs backup account + Organization | | section 3 |
| P3-01 canary, P3-04/05/06 | not built (cost / approval, see 5) | | |
| P4-05 single apply path + drift | not built (see 5) | | |
| Phase 5-7 | launch / legal decisions | | section 6 |

## 2. Things I deliberately did NOT do, and why

* **Did not push anything.** You asked me to merge to `master` and also not to push without approval; I kept both by committing to local `master` only.
* **Did not extend or edit the production-gate deferrals.**
* **Did not turn on any new behaviour in production.** Every new Terraform/CI/app switch defaults to the previous behaviour.
* **Did not touch `restrict_api_version_purge`**: removing the API's purge right before the worker path is verified would silently break erasure.
* **Did not build the Route 53 / Synthetics canary (P3-01).** Route 53 health-check metrics exist only in us-east-1 (you do not want resources there), so an alarm on the existing health check is impossible; a CloudWatch Synthetics canary in `eu-central-1` needs an artifacts bucket, a script and ~$3-10/mo: your approval.

## 3. AWS-side actions, in dependency order (all need your credentials / approval)

Run from AWS CloudShell in `eu-central-1` or a **non-root** SSO/IAM session. Never root.

### 3.0 Evidence pass (read-only, P0-02 / P0-04)
Give me a read-only profile name, or run these and keep the output privately (do not paste secrets):
```bash
aws sts get-caller-identity
aws ecs describe-services --cluster zt-production --services zt-production-api zt-production-worker --query 'services[].{td:taskDefinition,desired:desiredCount,running:runningCount}'
aws ecs describe-task-definition --task-definition zt-production-api --query 'taskDefinition.containerDefinitions[0].image'
aws rds describe-db-instances --db-instance-identifier zt-production-pg --query 'DBInstances[0].{class:DBInstanceClass,multiAZ:MultiAZ,ret:BackupRetentionPeriod,del:DeletionProtection,latest:LatestRestorableTime,status:DBInstanceStatus}'
aws backup list-backup-jobs --by-backup-vault-name zt-production-primary --max-results 20 --query 'BackupJobs[].{s:State,c:CreationDate,m:StatusMessage}'
aws backup describe-backup-vault --backup-vault-name zt-production-primary
aws cloudwatch list-metrics --namespace AWS/Backup --metric-name NumberOfBackupJobsCompleted
aws cloudtrail get-trail-status --name zt-production-trail
aws sns list-subscriptions --query 'Subscriptions[?contains(TopicArn,`zt-production`)].{t:TopicArn,e:Endpoint,arn:SubscriptionArn}'
aws iam get-account-summary --query 'SummaryMap.{rootMFA:AccountMFAEnabled,rootKeys:AccountAccessKeysPresent,users:Users}'
aws organizations describe-organization   # expect AWSOrganizationsNotInUseException
cd infra/terraform/environments/production && terraform plan -lock=false -refresh-only   # drift
```
Record the running image SHA (the deploy now writes it to the SSM parameter `/ziyaratech/production/last-good-sha`; see `infra/docs/DEPLOYMENT.md` §3) and tell me.

### 3.1 Apply the code from this branch (one reviewed plan)
1. `git push origin master` (after you review `git log origin/master..master`).
2. `terraform plan` in `environments/production`. The expected diff from this work, **with all flags at their defaults**, is: 3 EventBridge rules + targets (backup), the P1-04 security rules + targets, one extra worker inline policy `storage-version-purge`, and the pending drift from earlier work. **Stop and ask if anything is destroyed or replaced.** The plan is large because of earlier drift ("50-51 adds pending" in `DATA-RESIDENCY.md`).
3. Apply through `terraform.yml` (`infra-production` environment). The gate currently blocks strict applies after 2026-11-10; see section 4.
4. Confirm the alert e-mail subscription (SNS shows `PendingConfirmation` until clicked) and add a second channel (P1-06).

### 3.2 Opt-in switches, each its own change (tfvars `environments/production/terraform.tfvars`)
| Order | Line | Before you set it |
|---|---|---|
| a | `enable_security_log_alarms = true` | read `runbooks/security-log-alarms.md`; after apply do the live IAM test there |
| b | deploy the new image (API + worker) | `deploy-aws.yml`; watch the `storage-purge` queue and `/healthz` |
| c | `worker_health_requires_200 = true` | only after (b) |
| d | `enable_backup_freshness_alarm = true` | `aws cloudwatch list-metrics ...` (3.0) shows the metric |
| e | `enable_predeploy_recovery_point = true` + repo variables `PREDEPLOY_RECOVERY_POINT=on`, `PREDEPLOY_BACKUP_VAULT=zt-production-primary`, `PREDEPLOY_BACKUP_RDS_ARN=<arn>`, `PREDEPLOY_BACKUP_ROLE_ARN=<arn of zt-production-backup>` | read `ecs-deploy.sh`; try on a no-op deploy first |
| f | `enable_last_good_sha_parameter = true` + repo variable `LAST_GOOD_SHA_PARAM=/ziyaratech/production/last-good-sha` | the parameter is created by the first successful deploy |
| g | `restrict_api_version_purge = true` | **the whole checklist** in `infra/docs/STORAGE-PURGE-ROLLOUT.md` (integration tests, staging flows, IAM simulator) |
| h | `app_environment = { MIGRATIONS_ON_BOOT = "false" }` (merge into the existing map) | `infra/docs/MIGRATIONS-BOUNDED.md` |

### 3.3 Identity and isolation (not code; decisions D-3)
P1-01 root MFA + delete root keys; P1-02 Organization (new management account) + Identity Center + break-glass; P1-03 retire `ziyarati-terraform` key (7-day deactivate-before-delete); P1-05 rotate the Valkey AUTH token (`terraform apply -replace=module.platform.module.elasticache.random_password.auth`, keep `ROTATE` until services restart, then `SET`), OpenRouter/OpenAI keys, delete local `*.tfplan` files; P1-07 apply SCPs (`runbooks/org-guardrails-rollout.md`, simulator first); P1-08 escrow `CREDENTIALS_ENCRYPTION_KEY`; P2-02 backup account + cross-account copy; P2-03 nightly `pg_dump` to an Object-Lock bucket there; P2-04 AWS Backup for the uploads bucket (**do P2-04/P2-02 before relying on P2-05**: backups protect against a purge from any role); P2-06 move bootstrap state off the laptop (`terraform init -migrate-state`); P2-07 git-bundle escrow. Step-by-step text for each is in the audit plan (`C:\Users\DELL.SXT602\.claude\plans\pasted-content-id-ebe1-full-project-polished-rivest.md`, section 22).

### 3.4 GitHub
* Branch protection on `master`: require `backend-ci` (and `deploy-aws build`), no force-push, no deletion; optionally "Require review from Code Owners" (needs a 2nd reviewer).
* Environments `production` and `infra-production`: required reviewers, deployment branches = `master`.
* Repository variables for 3.2 (e), (f); `MIGRATE_TIMEOUT_SECONDS` only if 1800 s is not right.

## 4. Production gate (deferrals expire 2026-11-10)

`compliance/production-gate.yaml` is **unchanged**. Seven items are `open` with owner `UNASSIGNED`; after 2026-11-10 `deploy-aws.yml` blocks production deploys and `terraform.yml` blocks applies (strict gate). Each needs a decision from you; I cannot supply the evidence.

| Item | Evidence the gate accepts | Blocks production? | Code/AWS can close it? |
|---|---|---|---|
| `legal-hosting-approval` | written counsel approval of the hosting location | legally, before real patient data | no (counsel) |
| `transfer-inventory-complete` | reviewed F1-F18 flows + processor register | before real data | no (review) |
| `dpa-critical-processors` | signed DPAs: OpenAI, Meta, Tap, Vercel, email provider, AWS | before real data | no (contracts) |
| `scc-or-alternative` | SDAIA SCCs or counsel's written alternative | before real data / transfers | no (counsel) |
| `scps-applied` | SCPs attached + IAM-simulator output kept | defence-in-depth | **yes, after P1-02/P1-07 (your AWS)** |
| `restore-drill-record` | dated staging restore drill with RTO/RPO | before real data | partly: the 2026-11-02 production drill exists; a **staging** record is what the item asks for |
| `incident-response-runbook` | owners, contacts, regulator and clinic notification path, exercised once | before real data | no (people); the scaffold is `infra/docs/INCIDENT-RESPONSE.md` |

Options (your call): close an item by adding `evidence`, `approved_by`, `date` and flipping `status` to `satisfied`; or extend `deferred_until` (max 90 days) with a **named** `deferred_owner` and a reason. I will do either on your instruction.

## 5. Not built, with the reason

* **P3-01 synthetic canary** (cost, us-east-1 limit above).
* **P3-04 GuardDuty digest / Config / Runtime Monitoring**: cost decisions.
* **P3-05 alarm-to-runbook table**: documentation sweep; the new alarms already carry their runbook hint in the description.
* **P3-06 bastion patching / session logging**: SSM Patch Manager and a session-log group are small but change the bastion; needs your approval.
* **P4-05 single apply path + nightly drift plan**: needs a read-only plan role with state access decisions (the plan role is currently readable by PR jobs: W-finding).
* **Pre-deploy secret-key check (P4-04a)**: would require giving the deploy role `secretsmanager:GetSecretValue`, which it deliberately lacks.

## 6. Launch-time and legal phases (unchanged decisions)

Phase 5 (Multi-AZ RDS, second NAT, worker x2, WAF rate-rule BLOCK, load test), Phase 6 (regional DR, decision D-1), Phase 7 (automated restore tests) depend on your launch date, budget and counsel. Nothing here changes them.
