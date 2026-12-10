# Production validation — read-only evidence pass (2026-11-16)

Stage 6 of the gap audit. Every check below was a read-only call (identity, describe, list, lookup) made with the `ziyarati-terraform` IAM user in account `<account-id>`, region `eu-central-1`, plus unauthenticated `HEAD` requests to the public sites. Nothing was changed. No GitHub, Vercel, database or production-settings access was available, so those checks are listed as NOT CHECKED, not as passing.

**Update, same day, after owner decisions (all follow-up calls were also read-only; no AWS, Terraform, subscription or repository change was made):** V-2 is explained, V-1 and V-3 stay open (V-1 as an accepted risk), V-4 is an accepted architectural decision with a compensating-control assessment below. See "Owner decisions" and "Standalone account vs SCPs".

## Verified

| Check | Result |
|---|---|
| API health | `api.ziyaratech.com/api/v1/health` 200; `X-App-Revision` = `3cf00fbb…` (equals the revision the audit read) |
| Dashboard / marketplace | `www.` and `book.ziyaratech.com` answer 200 |
| ECS production | `zt-production-api` 2/2 and `zt-production-worker` 1/1 running, rollout COMPLETED (api task def :69, worker :64) |
| RDS production | `db.t3.small`, available, storage encrypted, deletion protection on, automated backups 35 days, latest restorable time within hours |
| Backups | Vault `zt-production-primary` holds 16 recovery points; latest AWS Backup snapshots 2026-11-15 and 2026-11-16; automated snapshot 2026-11-15 |
| CloudTrail | Two multi-region trails, log-file validation on |
| GuardDuty | Detector present |
| WAF | Web ACL `zt-production-api` present (rule modes not read) |
| Alarms | 90 alarms; two are autoscaling scale-in alarms (normal) |
| SNS | Alerts and infra-events topics each have one confirmed email subscriber |

## Findings (new, from live state)

| # | Finding | Severity | Action |
|---|---|---|---|
| V-1 | **Production RDS is not Multi-AZ** (`MultiAZ=false`, no secondary AZ, no pending change) although `terraform.tfvars` sets `multi_az = true`. The 2026-11-14 change was never applied; the database is a single point of failure. | High | Apply the Terraform change in a maintenance window (about +USD 30/month, brief failover) and re-check |
| V-2 | **`zt-production-sec-root-usage` is in ALARM** and flapped three times since 2026-11-14 (latest 2026-11-16 11:10 +03:00). CloudTrail shows root-user activity at 2026-11-14 23:00 and 2026-11-16 10:48: only `Describe*`/`List*`/GuardDuty read calls, the pattern of a console session. It cannot be proven from here that this was the owner. | High until confirmed | Owner to confirm those two sessions were theirs; if not, treat as account compromise (audit scenario U). Either way, stop using root, confirm MFA on root, use an IAM/SSO user |
| V-3 | **Only one alert recipient is subscribed.** `alert_emails` lists a second address (`Dev@…`) with no subscription, so it receives nothing. Paging does not exist (GAP-14 still open). | Medium | Remove or fix the second address; add a paging channel |
| V-4 | **Account is not in an AWS Organization**, so service control policies cannot be applied. The gate item `scps-applied` can never be satisfied as written. | Medium | Decide: create an organization and apply the SCPs, or change the control and record the compensating controls |
| V-5 | Staging RDS is stopped, and AWS Backup tries it every night and fails ("not in AVAILABLE state"): 3 of the last 5 jobs. Harmless, but it makes backup-failure alarms noisy and will hide a real failure. | Low | Exclude stopped staging from the plan, or alarm only on the production vault |
| V-6 | No cross-region backup copy (`dr_backup_region = ""`). A regional loss of `eu-central-1` loses the data. | Medium | Decision D-1 (DR region), then set the variable |

## Owner decisions (2026-11-16)

| # | Status | Decision and consequence |
|---|---|---|
| V-1 | **OPEN, accepted infrastructure risk** | Owner is postponing Multi-AZ for cost and timing. Nothing applied; Terraform and RDS untouched. `terraform.tfvars` still says `multi_az = true`, so the next `terraform apply` will enable it as a side effect: whoever applies must know this (and that it causes a brief failover and roughly +USD 30/month). |
| V-2 | **CLOSED, investigated and explained (not an incident)** | Owner confirmed both root console sessions (2026-11-14 23:00 and 2026-11-16 10:48 +03:00) were theirs. Read-only check: root MFA is enabled and the account has no root access keys. The alarm will fire on every root sign-in by design. Recommendation: avoid routine root use; keep root for break-glass only. |
| V-3 | **OPEN** | Only one alert address is subscribed; the second configured address receives nothing and there is no paging. Owner will investigate or replace the email later. No subscription touched. Until then an alarm can go unseen if that one mailbox is unwatched. |
| V-4 | **ACCEPTED architectural decision (not a technical pass)** | The account stays standalone: no Organization created, no structure change. The `scps-applied` gate item stays unsatisfied as written; see the assessment below. |

### Availability and recovery implications of V-1 (single-AZ database)

- **Failure of the database's availability zone or host**: the API and worker lose the database until RDS rebuilds or the instance is restored. Expect an outage of tens of minutes to hours, not seconds. With Multi-AZ the standby takes over in about 1-2 minutes.
- **Routine maintenance** (patching, instance-class changes) causes a full interruption of a few minutes instead of a short failover.
- **Data loss window**: automated backups with 35-day point-in-time recovery limit loss to a few minutes of writes for a restore, but a restore creates a new instance and needs a DNS/secret cutover. No restore has been timed (drill record is still an empty template), so the real recovery time is unknown.
- The ECS tasks are spread across zones, so a zone loss that takes the database also leaves the application healthy but failing, which the existing alarms should surface (to the one subscribed mailbox, see V-3).
- Acceptable for a controlled free pilot with the owner aware; not acceptable as a paid-launch availability posture.

## Standalone account vs SCPs (V-4 assessment)

Read-only evidence gathered 2026-11-16: root MFA on, no root keys; one IAM user (`ziyarati-terraform`) in group `terraform-deployers` with `AdministratorAccess`, **no MFA device**, one active long-lived access key created 2026-10-05; password policy 14 characters, 24-password reuse prevention, 365-day expiry; account-level S3 Block Public Access all four settings on; EBS encryption by default on; IAM Access Analyzer `zt-production-external-access` active; two multi-region CloudTrail trails with validation; GuardDuty on; Security Hub not subscribed; no AWS Config recorder found; 19 regions enabled in the account, including regions outside the approved one.

What the repository's SCP set (`modules/org-guardrails/policies`) would enforce, and what stands in for it today:

| SCP protection (Sid) | Standalone account today | Verdict |
|---|---|---|
| `DenyOutsideApprovedRegions` / `DenyEnablingUnapprovedRegions` | Nothing preventive. 19 regions are enabled; an admin principal can create resources in any of them. Terraform pins `eu-central-1` and CI has `region-gate.sh`, which only checks code, not what an admin does by hand. | **Missing** |
| `DenyBackupCopyToUnapprovedVaults` / `DenyDataCopyAndReplicationFeatures` / `DenyMultiRegionKeys` | Nothing preventive. Copying snapshots or enabling replication to another region is possible for any admin. Detective only: CloudTrail records it. | **Missing** (detective only) |
| `DenyDisablingAuditAndDetection` (stop CloudTrail, GuardDuty, etc.) | Nothing preventive for an admin principal. Trails are multi-region with validation and GuardDuty is on, but an admin can stop either. A user with `AdministratorAccess` can also remove any IAM deny policy they or we add. | **Missing** |
| `DenyLeavingTheOrganization` | Not applicable (no organization). | N/A |
| Account-wide public-access / encryption baselines | Partly covered: S3 Block Public Access (account level) and EBS default encryption are on; S3 uploads bucket policy and RDS/Valkey TLS were verified earlier in the audit. | **Compensated** |
| Detection of misuse | CloudTrail x2, GuardDuty, Access Analyzer, 90 alarms including root-usage. Alerts go to one mailbox (V-3), no paging. Security Hub and Config are not enabled. | **Partly compensated** |
| Root account misuse | Root MFA on, no root keys, root-usage alarm fires (proven today). | **Compensated** (detective) |

**Remaining risks (all rest on one credential class):**

1. A leaked or phished `ziyarati-terraform` key, which has full administrator rights, no MFA and is not expiring, could disable logging, copy data to another region or delete resources. No policy outside the account can stop it. This is the largest residual risk.
2. Nothing preventive keeps data inside the approved region; residency is a convention checked in code review and CI, and detected afterwards by CloudTrail.
3. Detection is only as good as the single subscribed mailbox (V-3).
4. The data-residency legal items (GAP-01) cannot cite "SCPs applied" as a control; counsel must be told the guardrail is detective, not preventive.

**Assessment:** the standalone controls are acceptable for a controlled free pilot and are **not** an equivalent of SCPs for paid commercial launch. They are an accepted decision, not a pass. Cheap compensating steps the owner can schedule (none applied here): enforce MFA on the administrator IAM user or replace its long-lived key with a role assumed through MFA; rotate the key and store it outside the workstation; add CloudTrail alarms on `StopLogging`, `DeleteTrail`, `DisableGuardDuty`, `PutBucketPolicy` on the log bucket and on cross-region snapshot/backup copy; enable AWS Config or Security Hub for drift; add a permission-boundary or explicit deny on the deployer group for region and audit-disable actions (weaker than an SCP, since an administrator can detach it, but it stops accidents and leaves an audit event). Recommended gate wording: change `scps-applied` to "accepted risk: standalone account, compensating controls listed in PRODUCTION-VALIDATION-2026-11-16", with a named owner, and extend or re-approve the 2026-12-10 deferral.

## Follow-up pass: remediation investigation (2026-11-16, evening)

Details, evidence and the status table are in `STAGE-6-REMEDIATION-REPORT.md`. Summary of what changed in this document's open items:

| Item | Result |
|---|---|
| Terraform drift (was NOT CHECKED) | Normal read-only plan ran: 58 add, 7 change, 3 replace, nothing applied. Pending items are unapplied alarms, canary, isolated backup vault and review items; the only intentional drift is Multi-AZ (preserved). Refresh-only listed the same cosmetic out-of-band changes and then errored on an unapplied canary resource (artifact) |
| WAF rule modes (was NOT CHECKED) | Three managed groups Block; all six rate rules Count. 7-day review: 71,009 blocks, all scanner probes, none on application routes. Rate rules not changed; `rate-public` must wait for the marketplace proxy deploy |
| IAM | CI uses OIDC roles, not the user key. The key is used only from the workstation. MFA, rotation and removal of AdministratorAccess are written as a plan, not executed |
| Database | RDS facts verified (encrypted, 35-day backups, force SSL, peak 27 of 300 connections). Contents still NOT CHECKED; read-only SQL pack written, not run |
| Vercel | Repo-side and header checks done; dashboard settings still NOT CHECKED (no token) |
| Penetration test | Scope drafted, awaiting approval; nothing run |
| Stage 1-5 | Committed and pushed (back `85a5be01`, front `2a4dd80`, marketplace `417cc6b`). Production still serves `3cf00fbb`: not deployed. 740 stage unit tests pass today |

Updated verdict: unchanged. Controlled free pilot conditional GO; paid launch NO-GO.

## NOT CHECKED (needs access I did not have)

- GitHub: branch protection, environment reviewers, `PRODUCTION_GATE_ALLOW_DEFERRALS`, security-scan status.
- Vercel: deploy gating and production environment variables.
- Database contents: `billing.mode`, `ACCESS_POLICY_MODE`, `feature_plans` rows, existence of a zero-price plan, live `default_timezone` values, orphan `tenantId` rows.
- `terraform plan -refresh-only` (state is in a local bootstrap file and the production state backend was not read) — V-1 shows drift exists.
- WAF rule modes (count vs block) and the HIGH-CVE gate setting.
- Whether the 2026-11-16 backend changes (Stages 1–5) are deployed: they are uncommitted, so production runs `3cf00fbb` without them.
- Independent penetration test of the public surfaces: not run; it needs the owner's authorization, a target window and an agreed scope.

## Go / no-go against the readiness table

| Area | Audit status | Now |
|---|---|---|
| Product | Not ready for paid launch | Unchanged until Stage 1/2 code is committed, deployed and the owner decisions (D-3, D-5..D-8) are made |
| Compliance | Not ready | Unchanged: legal items are external (counsel, DPAs) |
| Operations | Not ready | Unchanged, plus V-3 (open) and V-1 (accepted risk). V-2 no longer counts against it |
| Infrastructure | Conditional | Downgraded by V-1: single-AZ database is an owner-accepted risk, still open; V-4 standalone account is an accepted decision, with preventive region/audit guardrails missing |
| Security | Conditional | Root MFA on, no root keys; administrator IAM user has no MFA and a long-lived key (new, see V-4 assessment) |
| Database / Testing / Integrations | Conditional | Cannot be re-rated without the NOT CHECKED items |

**Verdict: NO-GO for a paid commercial launch.** A controlled free pilot may continue. V-2 is explained, so its earlier condition is met; V-1 is now an owner-accepted risk rather than a condition. Before paid launch V-1 and V-3 must be closed, and the V-4 compensating steps decided.

| Item | Status |
|---|---|
| V-1 single-AZ RDS | OPEN, accepted risk |
| V-2 root activity | CLOSED, explained |
| V-3 alert email | OPEN |
| V-4 no Organization / SCPs | ACCEPTED decision, compensating controls partial |
| V-5 staging backup noise, V-6 no DR region | OPEN, unchanged |
