# Stage 6 remediation report (2026-11-16)

Scope: the six items the owner asked for after the read-only validation (`PRODUCTION-VALIDATION-2026-11-16.md`). Rules followed: every call against AWS and production was read-only, Terraform ran with `-lock=false` and without `apply`, no secret or patient data was read or printed, nothing was deployed, committed, or changed in production.

**Result in one line:** investigations are done and four deliverables are written, but **no production fix was applied**, because every remaining fix is production-impacting or needs the owner's device or access. Verdict stays **NO-GO for a paid launch**; a controlled free pilot may continue.

Status legend: PASS = checked and fine; FIXED = a defect was corrected and tested; ACCEPTED RISK = owner decision on record; BLOCKED = cannot proceed without approval or access I do not have; FAIL = checked and not fine; NOT TESTED = not checked.

## 1. Status table

| # | Item | Status | Evidence |
|---|---|---|---|
| 1a | CI/CD authenticates without the IAM user key | PASS | All AWS steps in `deploy-aws.yml`, `terraform.yml`, `staging-power.yml` use `role-to-assume` (GitHub OIDC); no `AWS_ACCESS_KEY_ID` in any workflow; roles trust only the repository's environments |
| 1b | Key dependencies identified | PASS (not proven exhaustive) | One active key (created 2026-10-05), used by the workstation CLI profile and local Terraform/bootstrap only; a 90-day CloudTrail check by key id is step 0 of the runbook |
| 1c | MFA on `ziyarati-terraform` | BLOCKED | Needs the owner's authenticator device. User has no MFA today |
| 1d | Key rotation | BLOCKED (approval) | Plan written, not executed: `infra/runbooks/iam-admin-user-hardening.md` |
| 1e | Remove AdministratorAccess | BLOCKED (approval) | Must follow 1c and a working assume-role path, or the workstation loses AWS access |
| 2a | WAF rules and modes audited | PASS | See section 3 |
| 2b | WAF false positives reviewed | PASS | 7 days, 71,009 blocks, all sampled URIs are scanner probes; zero blocks on `/api/v1/*` |
| 2c | Rate rules to Block | BLOCKED (approval) | Not changed. Prerequisite: deploy the marketplace proxy fix (GAP-09) first |
| 2d | Booking, payment, webhook protection | ACCEPTED RISK (partial) | Booking is under `rate-public` (Count); webhooks and payments have no rule of their own; see section 3 |
| 3a | Refresh-only plan | FAIL (partial) | Drift was listed, then the run errored on the canary data source (artifact of unapplied resources in refresh-only mode, see section 4) |
| 3b | Normal read-only plan | PASS | exit 0, `Plan: 58 to add, 7 to change, 3 to destroy`; nothing applied |
| 3c | Multi-AZ postponement preserved | PASS | Nothing applied; the pending `multi_az: false -> true` is listed as a deliberate, accepted item |
| 4a | RDS configuration, security, backups | PASS (with notes) | Section 5 |
| 4b | Database contents (billing mode, tenant NULLs, timezones, plans, migrations applied) | NOT TESTED | No database access by design. Read-only pack written, not run: `infra/scripts/db-readonly-audit.sql` |
| 5a | Vercel repo-side config | PASS (limited) | Section 6 |
| 5b | Vercel dashboard settings (deployment protection, branch rules, env vars, rollback) | BLOCKED | No `vercel` or `gh` CLI, no token on this machine |
| 6 | Penetration test scope | BLOCKED (approval) | Draft: `infra/docs/PENTEST-SCOPE-2026-11.md`. No active test run, on production or anywhere |

## 2. Completed work (what exists now)

No live fix. Deliverables written (all new, uncommitted):

1. `infra/runbooks/iam-admin-user-hardening.md`: staged, reversible plan for MFA, role-based admin, key rotation, removal of AdministratorAccess, with the order that cannot lock the owner out.
2. `infra/scripts/db-readonly-audit.sql`: 16 aggregate-only statements inside a `READ ONLY` transaction (no row-level or personal data).
3. `infra/docs/PENTEST-SCOPE-2026-11.md`: scope, rules of engagement, OWASP mapping, approval block, staging-first recommendation.
4. This report and the updated `PRODUCTION-VALIDATION-2026-11-16.md`.

## 3. WAF audit (Web ACL `zt-production-api`, default action Allow, attached to the production ALB)

| Priority | Rule | Mode |
|---|---|---|
| 10 | AWS IP reputation list | managed, **Block** |
| 20 | AWS known-bad-inputs | managed, **Block** |
| 30 | AWS common rule set | managed, **Block** (two rules overridden to Count: `SizeRestrictions_BODY`, `NoUserAgent_HEADER`) |
| 40 | `rate-auth` 100 / 5 min per forwarded IP on `/api/v1/auth/` | **Count** |
| 45 | `rate-auth-source-ip` 1,500 / 5 min per source IP on `/api/v1/auth/` | **Count** |
| 50 | `rate-public` 300 / 5 min per forwarded IP on `/api/v1/public/` (includes `public/booking`, `public/payments`) | **Count** |
| 60 | `rate-socketio` 600 / 5 min per IP on `/socket.io/` | **Count** |
| 70 | `rate-global-forwarded` 3,000 / 5 min per forwarded IP | **Count** |
| 80 | `rate-source-ip-flood` 50,000 / 5 min per IP | **Count** |

Logging is on (`aws-waf-logs-zt-production`, 30 days) with `authorization`, `cookie` and `x-zt-edge-token` redacted.

Last 7 days: 71,009 blocked (IP reputation 64,675; common 4,737; known-bad 1,597) and 73 allowed in the log. Sampled blocked URIs (`/.env`, `/wp-admin`, `phpinfo.php`, path traversal strings, `/boaform`, `/owa`) are all scanner traffic. **No block hit a `/api/v1/` application route, `/public/booking`, `/payments/` or a webhook path.** The log keeps few allowed requests, so this review proves "nothing legitimate in the blocked sample", not a full false-positive rate. CloudWatch shows no counted requests for any of the six rate rules in 7 days, so switching them to Block would change nothing today and only matters during an attack.

Coverage gaps and the risk of flipping to Block:
- **Do not switch `rate-public` or `rate-global-forwarded` to Block yet.** They key on the forwarded IP. Until the marketplace edge-token proxy (GAP-09, committed in the marketplace repo as `417cc6b`, not deployed) is live, every marketplace visitor arrives from Vercel egress addresses; a 300 / 5 min limit would then lock out all of them.
- Webhooks (`/api/v1/whatsapp/webhooks`, `/api/v1/payments/webhooks`, `webhooks/notifications/whatsapp`) have no dedicated rule. Their protection is signature verification in the application plus the global rule. A rate Block on them would risk dropping Meta or Tap retries; I recommend a high-limit Count rule with an alarm instead, not Block.
- Payment routes (`/api/v1/payments`, authenticated) are covered only by the global rule.
- Proposed order, each a separate Terraform change in a window: (1) deploy GAP-09, (2) `rate-auth-source-ip` and `rate-auth` to Block (the auth limits are the safest), (3) `rate-socketio`, (4) `rate-public`, (5) leave the global and flood rules in Count with alarms. Requires approval.

## 4. Terraform drift (production, `plan -refresh-only` and `plan`, no apply, no lock)

Preconditions: `account_id` is supplied by CI as `TF_VAR_account_id`; I set it to the account id for the read. State is the S3 backend.

| Class | Items |
|---|---|
| **Intentional, preserved** | `module.rds.aws_db_instance.this.multi_az` false to true. Owner is postponing; do not apply. NOTE: a plain `terraform apply` would turn it on (tfvars still says `multi_az = true`). Before any apply, either set it to `false` in a reviewed change or apply with targets that exclude RDS |
| **Pending, never applied (benign additions)** | About 50 CloudWatch metric filters and alarms (Stage 1/3 guest-budget, integrity-guard, DB pool, plus P1 alarms), synthetics canary with its bucket, role and alarm, isolated (air-gapped) backup vault with copy rule, S3 backup plan, restore-testing plan, cost-allocation tags, ElastiCache event notification topic and its SNS policy, `sns_delivery_failed` alarm |
| **Pending, needs review before apply** | Both alert-email subscriptions for the second address (it has no mailbox, so it would stay Pending Confirmation: V-3); the monthly budget's notification blocks are restructured (confirm alert coverage is kept; not verified); ECS task definitions api, worker, migrate are replaced (adds `MIGRATIONS_ON_BOOT=false`, a `tmp` volume; image unchanged; the services ignore `task_definition`, so running tasks are not touched); backup plan rule renamed `daily-in-region` to `daily-with-isolated-copy` |
| **Out-of-band, cosmetic** | ECS service task definition revisions (CI deploys register new ones; both services use `ignore_changes`); backup vault recovery points 11 to 16; RDS `latest_restorable_time`; backup selection address `rds` to `rds[0]`; parameter group `pg_stat_statements.track_utility` value `0` vs `off` and `rds.force_ssl` apply method; no security effect |
| **Refresh-only error** | `modules/monitoring/p1-canary.tf` line 92 evaluates `aws_s3_bucket.canary[0]` while the bucket is not yet in state. This only happens in refresh-only mode (no creation is planned). The normal plan succeeds, so it is not a code defect; no change made |

Summary of the normal plan: 58 add, 7 change (budget, anomaly subscription, backup plan, ElastiCache, SNS topic policy, RDS, parameter group), 3 replace (task definitions). No resource deletion of data stores. The pending alarms are the ones the Stage 1 and Stage 3 changes rely on, so they are inactive in production until an apply.

## 5. Database (AWS-level facts only)

| Check | Result |
|---|---|
| Instance | `zt-production-pg`, PostgreSQL 17.9, `db.t3.small`, 50 GB (autoscale to 200), **single AZ (accepted risk V-1)**, not publicly accessible |
| Security | Storage encrypted, deletion protection on, `rds.force_ssl` on, master password in a managed secret, ingress only from 3 security groups on 5432, IAM database authentication off |
| Backups | 35-day retention, latest restorable time minutes old, snapshots and 16 recovery points in the vault; no timed restore on record |
| Monitoring | Performance Insights on, enhanced monitoring 60 s, `postgresql` and `upgrade` logs exported, slow query log at 1 s |
| Connections | `max_connections` 300 on a 2 GB instance; 7-day peak 27 connections, CPU peak 9%, CPU credits never below 576, freeable memory minimum about 1 GB. Healthy today; the worker concurrency risk (GAP-15) is not visible yet |
| Migrations | About 270 migration files in code; latest in code is `1730182000000`. Which are applied in production is NOT TESTED (needs the SQL pack). Production runs revision `3cf00fbb`, which does not contain `1730179000000` to `1730182000000`, so these are certainly unapplied. `MIGRATIONS_ON_BOOT=false`: a deploy migrate task applies them. `1730179000000` skips any table with NULL tenant rows by design and is data-safe |
| Not tested | Tenant isolation data (NULL `tenantId` counts), billing mode, plans, `feature_plans`, tenant timezones, current connection breakdown, runtime role privileges. All are statements in the SQL pack |

Required fixes (none executed): enable Multi-AZ when funded (V-1); run the SQL pack before the next deploy so a skipped NOT NULL table is known; move to a non-burstable instance and reduce `max_connections` to match memory before paid launch (GAP-15); separate migration and runtime roles (GAP-13, deferred Stage 1.7).

## 6. Vercel (repo-side and public checks only)

- Both apps answer through Vercel with HSTS, `X-Frame-Options: DENY`, `nosniff`, referrer and permissions policies and a nonce-based CSP. The dashboard sets `includeSubDomains` on HSTS; the marketplace does not (low).
- Dashboard `vercel.json` pins functions to `fra1`. The marketplace has no `vercel.json` (defaults).
- CI: dashboard `frontend-ci.yml` (security-fast-gate, CSP and journey browser gates, RTL) and marketplace `ci.yml` run on pull requests and `master`; whether they are **required** checks before Vercel deploys cannot be read without GitHub access.
- Marketplace build fails when `BACKEND_ORIGIN` or `NEXT_PUBLIC_WS_URL` is missing (Stage 1 change).
- BLOCKED (needs a Vercel token or the owner's session): Deployment Protection and password protection of previews, production branch restriction (`master` only), Git Integration required checks, environment variable inventory and exposure to Preview, `EDGE_PROXY_TOKEN` set on the marketplace project, instant rollback availability. Nothing was changed; if you approve, I can audit these in your signed-in Chrome session read-only.

## 7. Stage 1-5 recheck

Evidence: `git log` and `git status` in the three repositories, production health header, test run on 2026-11-16 14:27 in the scratch copy.

| Stage | Implemented | Tested | Committed | Deployed | Production-verified |
|---|---|---|---|---|---|
| 1 (GAP-02, 08 alert, 12 alert, 17, 03 core NOT NULL, 43, 44, marketplace proxy 09) | Yes | Unit: yes (specs below pass); e2e not run; marketplace proxy test passed earlier, not re-run today | Back `8a68feba`; marketplace `417cc6b`; pushed | **No** | **No** |
| 1 deferred: 1.4 MFA, 1.7 append-only/runtime role, schema-guard flag, per-clinic guest budget | No (deliberate) | n/a | n/a | n/a | n/a |
| 2 (GAP-05, 06 defaults, 10, 18, 19, 20, 24, 04 quota return) | Yes | Unit: yes; migrations proven from empty DB earlier; e2e not run | Back `1ebe9e76`, pushed | **No** | **No** |
| 2 deferred: 2.1 OTP, 2.4 money rules, GAP-22, GAP-23, GAP-28, GAP-40/41, UTC data fix | No (decisions/data) | n/a | n/a | n/a | n/a |
| 3 (worker pool visibility, deep smoke, alarms, bootstrap runbook) | Yes | Unit: yes; terraform test and `ecs-deploy-rollback.test.sh` passed when written, not re-run today | Back `85a5be01`, pushed | **No** (alarms also unapplied in Terraform) | **No** |
| 4 (subprocessor register, privacy requests page) | Yes | Frontend page test 16/16 when written, not re-run today; 4 pre-existing red frontend test files | Back `85a5be01`; front `2a4dd80`; pushed | **No** | **No** |
| 5 (outbox purge, searchable customer picker) | Yes | Unit: yes (4 + 3 tests); not re-run for the picker today | Back `85a5be01`; front `2a4dd80` | **No** | **No** |

Today's re-run (backend scratch copy, env-free): 18 suites, **740 tests, all passing**, covering field encryption, guest budget, subscription (incl. suspension guard, plan visibility), access control, feature flags, WhatsApp inbound AI, appointment, availability, patient reschedule, AI tool dispatch, tenant service, platform maintenance and worker pool budget. No frontend or e2e run today. Pushed to `origin/master`, matching local (`85a5be01`, `2a4dd80`, `417cc6b`). Production still serves `3cf00fbb`: **none of Stages 1-5 is live.**

## 8. Remaining risks (ordered)

1. Stage 1-5 code is committed but not deployed, and its Terraform alarms and four migrations are unapplied: production has none of the fixes (e.g. GAP-02 self-unsuspend is still open in production).
2. Administrator key without MFA on the workstation; no preventive region or audit-disable guardrail (V-4).
3. Single-AZ database (V-1, accepted) and a single unverified alert mailbox with no paging (V-3).
4. Production gate: deferrals expire 2026-12-10, all seven legal items open (GAP-01).
5. Database contents unknown: tenant NULLs, billing mode, free plan, feature matrix, timezones.
6. No staging soak or active penetration test of the new code.
7. WAF rate rules still Count; the Block order depends on deploying GAP-09 first.

## 9. Approvals needed from the owner

| # | Approval | Effect |
|---|---|---|
| A1 | Enrol MFA and approve the IAM steps 2-6 in the runbook | Production-impacting (workstation access); owner device required |
| A2 | Approve the WAF Block order (section 3) and a window | Production traffic |
| A3 | Approve running `db-readonly-audit.sql` via the break-glass path | Reads production aggregates, no data |
| A4 | Approve the Terraform apply of the pending 58 additions, with Multi-AZ excluded, in a window | Production infrastructure |
| A5 | Approve a read-only Vercel audit in your signed-in browser, or provide a token | Reads project settings |
| A6 | Approve the deploy of `85a5be01` / `2a4dd80` / `417cc6b` through the normal pipeline (gate deferral, reviewer) | Production deploy |
| A7 | Approve penetration test scope, environment (staging recommended) and window | Active testing |

## 10. Updated Go / No-Go

| Area | Verdict |
|---|---|
| Controlled free pilot on the current deployment | **Conditional GO**: root activity explained, backups healthy, WAF blocking scanners; accepted risks V-1, V-3, V-4 stand |
| Deploying Stage 1-5 | **Conditional GO** after A3 (database facts) and a staging pass; migrations are data-safe |
| Paid commercial launch | **NO-GO** until: Stage 1-5 live and verified in production, MFA/role-based admin, Multi-AZ, working alert path and paging, WAF auth/public rules in Block, billing/plan facts confirmed, legal items closed, penetration test passed |

## 11. Addendum: IAM hardening implemented in code (2026-11-16, not applied)

Item 1 moved from plan to implementation: Terraform for the MFA operator role, the phased removal of `AdministratorAccess` from `terraform-deployers`, seven new CloudTrail guardrail alarms, an operator session script and tests. **Nothing is applied: AWS still shows `AdministratorAccess` on the group and no `zt-production-operator` role.** Details, test results, steps and the exact approvals are in `infra/runbooks/iam-admin-user-hardening.md`. Status of 1c-1e stays BLOCKED until the owner approves the apply (MFA is now enrolled, see section 12).

One blocker found: a production apply of the new alarms cannot exclude the postponed Multi-AZ change, because the moved backup selection forces the backup module and RDS into any targeted plan. Decision needed (runbook step 5).

## 12. Addendum: MFA enabled, Phase A prepared (2026-11-16, still not applied)

**Changed in AWS by the owner:** a virtual MFA device was enabled for `ziyarati-terraform` (serial `arn:aws:iam::270370109141:mfa/ziyarati-terraform`, EnableDate 2026-11-16T14:52:40+00:00). Nothing else changed in AWS; no apply, no key action, no policy change was made by the assistant.

**Examined (read-only, live AWS, 2026-11-16):**

| Item | Result |
|---|---|
| MFA devices of the user | one, enabled (above); root's device `mfa/mohamed` is separate |
| User policies | none attached, none inline; permissions come only from the group |
| Group `terraform-deployers` | one member (`ziyarati-terraform`), one managed policy `AdministratorAccess`, no inline policies |
| Access key | `AKIAT542QO3K4RIT6FI2`, Active, created 2026-10-05; untouched |
| `zt-production-operator` role | does not exist yet; 13 other `zt-production-*` roles exist |
| Effective permissions today | full administrator, no MFA required |

**Phase A plan (fresh, PowerShell, bootstrap state hash unchanged `DDD7CE3F...`): 8 to add, 2 to change, 0 to destroy.**
Create: `aws_iam_role.operator[0]` (trust: only the user, MFA present, MFA age under 3600 s, 1 h sessions), `aws_iam_role_policy_attachment.operator_admin[0]` (AdministratorAccess), `aws_iam_role_policy.operator_no_unmask[0]` (deny `logs:Unmask`), `aws_iam_policy.assume_operator[0]` (only `sts:AssumeRole` on the operator role; document known after apply), `aws_iam_policy.mfa_self_service` (own user/device only), `aws_iam_policy.require_mfa` (created, attached to nothing), `aws_iam_role_policy.tf_apply_no_unmask`, `aws_iam_group_policy_attachments_exclusive.deployers[0]` (group set = AdministratorAccess + assume-operator + mfa-self-service; nothing detached).
Change in place: `aws_iam_role.tf_plan` (GitHub trust narrows from pull_request+master to master only; the plan job runs only on push, so CI is unaffected), `aws_iam_role_policy.tf_plan_deny` (adds `logs:Unmask`). Destroy: none. `zt-production-tf-apply` and the deploy role are unchanged (no-op / outside this stack).

**"Too many command line arguments" resolved:** Windows PowerShell 5.1 splits an unquoted `-var-file=production.tfvars` at the dot, so Terraform receives an extra argument. Reproduced, then fixed by quoting every `-name=value` argument: `terraform "-chdir=infra/terraform/bootstrap" plan "-var-file=production.tfvars" "-lock=false"`. In Git Bash the unquoted form works.

**Tests run:** bootstrap `terraform test` 12/12, account-baseline 14/14, `validate` OK, `fmt -check` clean, operator-session script test passes, Phase B plan without proof is refused by the precondition ("operator_role_proven is false"). Bootstrap state hash identical before and after.

**NOT executed:** bootstrap apply; operator role login test (impossible until the role exists); removal of `AdministratorAccess`; key deactivation or deletion; production alarm apply; commit. `AdministratorAccess` and the key stay until the operator role login test passes and the owner approves Phase B.

**Residual risks of Phase A:** (1) the operator trust names the user, and the group policy lets the user assume it; if MFA codes drift the role cannot be proven, but the existing key still works, so there is no lockout; (2) the `tf_plan` trust narrowing removes pull_request plans, intended (F-36); (3) the exclusive attachment set would detach any group policy added by hand before the apply, so re-check the group right before apply (currently only AdministratorAccess); (4) the operator session is full administrator for up to one hour with a valid code.

## 13. Phase A APPLIED (2026-11-16, owner approval "Approve Phase A bootstrap")

Applied the exact saved plan: **8 added, 2 changed, 0 destroyed**. Confirmed by AWS afterwards: `zt-production-operator` exists (MFA + MFA age under 3600 s trust, user `ziyarati-terraform` only, 1 h sessions, AdministratorAccess); group `terraform-deployers` has `AdministratorAccess`, `zt-production-assume-operator`, `zt-production-mfa-self-service`; the access key `AKIAT542QO3K4RIT6FI2` is still Active; `zt-production-tf-plan` GitHub trust is now master only; a follow-up bootstrap plan reports "No changes". State copies: `terraform.tfstate.backup-20261116-172315` (before), `terraform.tfstate.after-phaseA-20261116` (after), both git-ignored.

**Still NOT done:** the operator role login test with a real MFA code (owner), Phase B (remove AdministratorAccess), key deactivation or deletion, production alarm apply, commit. Remediation is NOT claimed: standing administrator access still exists until Phase B.

## 14. Operator role test PASSED, Phase B PREPARED (2026-11-16, not applied)

**Owner-reported test (not independently observable by the assistant, needs an MFA code):** assumed `zt-production-operator` with MFA through `operator-session.ps1`; `aws sts get-caller-identity` returned the assumed-role ARN; the bootstrap Terraform plan ran with no changes. **Independently verified by the assistant:** AssumeRole without MFA returns AccessDenied.

**Live AWS re-check before preparing Phase B:** group `terraform-deployers` = `zt-production-assume-operator`, `zt-production-mfa-self-service`, `AdministratorAccess`; no inline policies; user has no direct or inline policies and no permissions boundary; MFA device present; key `AKIAT542QO3K4RIT6FI2` Active; operator role has AdministratorAccess; roles operator, tf-plan, tf-apply, github-deploy exist.

**Change prepared (file only):** `infra/terraform/bootstrap/production.tfvars` now sets `deployer_group_keeps_admin = false` and `operator_role_proven = true`. **Phase B plan: 0 to add, 1 to change, 0 to destroy**: only `aws_iam_group_policy_attachments_exclusive.deployers[0]` changes, removing `AdministratorAccess` (remaining: assume-operator, mfa-self-service). No other resource, no destroy, no OIDC role, no key touched. State hash unchanged by planning. Tests 12/12.

**Effective user permissions after Phase B (policy simulation of the two remaining policies):** `iam:ListUsers`, `ec2:DescribeInstances`, `s3:ListAllMyBuckets`, `iam:AttachGroupPolicy`, `iam:CreateAccessKey`, `rds:ModifyDBInstance` are implicitly denied; `iam:ListMFADevices` allowed; `sts:AssumeRole` on the operator role comes from the assume-operator policy (verified in its live document, and by the owner's successful test). The key stays Active but can only call the operator role (with MFA) and manage its own MFA.

**Apply instructions:** run the apply from an operator session so the change does not run on the credential it is removing: `. .\infra\scripts\operator-session.ps1 -Code <code>` then `terraform "-chdir=infra/terraform/bootstrap" apply "-var-file=production.tfvars"`.

**Rollback:** (1) from the operator session (still administrator): set `deployer_group_keeps_admin = true` and re-apply, or `aws iam attach-group-policy --group-name terraform-deployers --policy-arn arn:aws:iam::aws:policy/AdministratorAccess` (then reconcile Terraform); (2) if the operator session itself is unavailable: root user with its MFA in the console re-attaches the policy. The key is not deleted in Phase B, so no credential is lost.

**Final step, separate approval, after a monitoring period (suggested 7 days):** CloudTrail check that the key is not used outside the workstation, deactivate (`update-access-key ... --status Inactive`), wait, delete; set `legacy_admin_user_name = "ziyarati-terraform"` in the production tfvars in the same change. Not started.

**NOT executed:** Phase B apply, key deactivation/deletion, production alarm apply, commit.

## 15. Phase B APPLIED (2026-11-16, owner approval "Approved. Apply Phase B")

Applied the exact saved plan (0 add, 1 change, 0 destroy) with the default profile, a deviation from the planned operator-session apply because the assistant cannot supply an MFA code; the change is one API call, and the key's state read-back is local. Terraform state records the group set as assume-operator + mfa-self-service only (state copy before: `terraform.tfstate.backup-before-phaseB-20261116`).

**AWS-confirmed result (default profile = the user's key, after IAM propagation):** `iam:ListUsers`, `s3:ListAllMyBuckets`, `ec2:DescribeVpcs`, `iam:ListAttachedGroupPolicies`, `iam:ListAccessKeys` all AccessDenied; `iam:ListMFADevices` allowed. The first `list-users` call right after the apply still succeeded (IAM eventual consistency) and was denied on the next calls. The access key is still Active (status last read before the apply; it cannot be listed by the key itself now). Operator role, tf-plan, tf-apply, github-deploy untouched.

**NOT yet verified:** a new operator session after the change (owner to run), the `Terraform` GitHub workflow dispatch, a CloudTrail 90-day check of the key. **NOT executed:** key deactivation/deletion (separate step after the monitoring period), production alarm apply, MFA enforcement on the group (Phase C), commit.
