# Production validation — read-only evidence pass (2026-11-16)

Stage 6 of the gap audit. Every check below was a read-only call (identity, describe, list, lookup) made with the `ziyarati-terraform` IAM user in account `270370109141`, region `eu-central-1`, plus unauthenticated `HEAD` requests to the public sites. Nothing was changed. No GitHub, Vercel, database or production-settings access was available, so those checks are listed as NOT CHECKED, not as passing.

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
| Operations | Not ready | Unchanged, plus V-1, V-2, V-3 |
| Infrastructure | Conditional | Downgraded by V-1 (no Multi-AZ) until applied |
| Database / Security / Testing / Integrations | Conditional | Cannot be re-rated without the NOT CHECKED items |

**Verdict: NO-GO for a paid commercial launch.** Safe to continue as a controlled free pilot only after V-2 is explained and V-1 is applied.
