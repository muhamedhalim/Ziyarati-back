# Retiring standing administrator access of the `ziyarati-terraform` IAM user

**Status (2026-11-16): implemented in Terraform and tests, NOT APPLIED.** Nothing in AWS has changed. Every command in "Steps" needs the owner's approval first. Do not call this remediated until AWS confirms it (step 8 checks).

## What exists today (read-only evidence)

- One IAM user `ziyarati-terraform`, no console password, **no MFA device**, one active access key (created 2026-10-05). Member of group `terraform-deployers`, which carries the managed policy `AdministratorAccess`. The group and user were created by hand, not by Terraform. The group has no inline policies.
- The only MFA device in the account belongs to **root** (`mfa/mohamed`). Root has no access keys.
- **CI does not use the user.** Every workflow assumes a GitHub OIDC role: `zt-production-github-deploy` (deploy, environment `production`), `zt-production-tf-plan` (read-only), `zt-production-tf-apply` (`AdministratorAccess`, only GitHub environment `infra-production`). No workflow contains an access key.
- The user's key is used by exactly one place we can see: the workstation AWS CLI `[default]` profile (no `AWS_*` environment variables, no other profile). Terraform runs on the workstation (the bootstrap stack and any local plan) and every AWS CLI call use that profile.
- The bootstrap Terraform state is the local file `infra/terraform/bootstrap/terraform.tfstate` (not in git, not yet in S3). Back it up before every apply.
- The bootstrap code already contained an MFA operator role (`zt-production-operator`) but it was **never applied**: the local state has 24 resources and none of the operator pieces. The role does not exist in AWS yet.

## What this change implements (code only)

| Piece | Where | Behaviour |
|---|---|---|
| MFA operator role | `bootstrap/main.tf` (`aws_iam_role.operator`) | Assumable only by the principals in `operator_principal_arns` (the user), only with MFA present and an MFA age under one hour; one-hour sessions; `AdministratorAccess` minus `logs:Unmask`. New optional `operator_source_ips` adds an `aws:SourceIp` condition |
| Group wiring | `aws_iam_group_policy_attachments_exclusive.deployers` | Terraform owns the managed policies of `terraform-deployers`: the legacy `AdministratorAccess` (while `deployer_group_keeps_admin = true`), `zt-production-assume-operator` (only `sts:AssumeRole` on the operator role), `zt-production-mfa-self-service`, and (phase C) the deny-without-MFA policy |
| Safety switches | variables `deployer_group_keeps_admin`, `operator_role_proven` | Detaching `AdministratorAccess`, or enforcing MFA on the group, is **refused by a Terraform precondition** unless the operator role exists and the owner has set `operator_role_proven = true` |
| MFA self-service | `aws_iam_policy.mfa_self_service` | Own MFA device and password only (`${aws:username}`); the old policy allowed it for any user |
| Detection | `modules/account-baseline/security-log-alarms.tf` | Seven new CloudTrail log alarms, see below |
| CI | `.github/workflows/terraform.yml` | The new bootstrap tests and the session-script test run on every PR |
| Workstation | `infra/scripts/operator-session.sh` / `.ps1` | Starts an MFA operator session for Terraform and the CLI (see step 4) |

New alarms (all notify the alerts topic; the first four also fire on approved Terraform applies, which is expected):

| Alarm | Fires on |
|---|---|
| `iam-membership-boundary-or-deletion` | AddUserToGroup, RemoveUserFromGroup, group/user/role/key/login-profile deletion, permissions boundary changes, OIDC provider changes, password policy changes, EnableMFADevice |
| `admin-role-assumed` | the operator role assumed, or `zt-production-tf-apply` assumed from GitHub |
| `cloudtrail-config-change` | StopLogging, DeleteTrail, UpdateTrail, PutEventSelectors, PutInsightSelectors |
| `guardduty-config-change` | detector deleted/updated, members removed, findings archived, filters or IP sets changed |
| `log-bucket-policy-change` | policy, ACL, Block Public Access, versioning, encryption, lifecycle, object lock, replication or deletion of the CloudTrail bucket and the Terraform state bucket |
| `backup-copy-or-share-change` | backup vault or plan created/changed, copy job started by a person, vault policy set |
| `snapshot-copy-share-or-export` | RDS/EBS snapshot copied, shared, exported, cross-region replica or backup replication, S3 replication |
| `legacy-admin-user-activity` | **off until enabled** (`legacy_admin_user_name`): any call by the retired user |

Pre-existing alarms (unchanged): root usage, IAM identity/credential/policy changes, console login without MFA, failed logins, unauthorized calls, and the EventBridge rule `audit-trail-tamper`.

## Verified before writing this (no change made)

`terraform fmt -recursive`, `validate` (bootstrap, production), `terraform test` (account-baseline 14/14, platform 22/22, bootstrap 12/12), Trivy IaC scan HIGH/CRITICAL = 0, IAM Access Analyzer `validate-policy` on the new identity policies = no findings, `region-gate.sh static`, SCP semantics 11/11, the operator-session script test 14/14. Read-only plans: bootstrap phase A = 8 add, 2 change, 0 destroy (state file hash unchanged); production = 72 add, 7 change, 3 replace.

## Steps (each needs the owner's go-ahead; order matters)

Recovery path at every step: the existing key keeps `AdministratorAccess` until step 7; the root user (MFA enabled, no keys) can always re-attach it from the console.

### 1. Enrol MFA for the user (owner, own phone, no Terraform)

The user has no console password, so enrol from the CLI. The device name MUST equal the user name: the self-service policy only allows `mfa/<own username>`.

```bash
aws iam create-virtual-mfa-device --virtual-mfa-device-name ziyarati-terraform --bootstrap-method Base32StringSeed --outfile mfa-seed.txt
```

Open `mfa-seed.txt`, type the base32 string into an authenticator app (Google Authenticator, Authy, 1Password) as a time-based account, then **delete the file**. Wait for two consecutive codes and enable:

```bash
aws iam enable-mfa-device --user-name ziyarati-terraform --serial-number arn:aws:iam::270370109141:mfa/ziyarati-terraform --authentication-code1 <first code> --authentication-code2 <next code>
aws iam list-mfa-devices --user-name ziyarati-terraform
```

### 2. Apply the bootstrap stack, phase A (owner approval; admin key still works)

```bash
cp infra/terraform/bootstrap/terraform.tfstate infra/terraform/bootstrap/terraform.tfstate.backup-$(date +%Y%m%d)
terraform -chdir=infra/terraform/bootstrap plan -var-file=production.tfvars
terraform -chdir=infra/terraform/bootstrap apply -var-file=production.tfvars
```

Expected plan: 8 to add, 2 to change, 0 to destroy (operator role + admin attachment + no-unmask denies, three policies, the group attachment set, plus the two already-pending edits to the plan role: its GitHub trust narrows to `master` only, and it gains the `logs:Unmask` deny). The plan job runs on push to master and the preview on manual dispatch from master, so the OIDC plan role keeps working; confirm with a manual `Terraform` workflow dispatch afterwards. `AdministratorAccess` stays on the group in this phase.

### 3. Prove the operator role (owner)

```bash
eval "$(infra/scripts/operator-session.sh 123456)"        # Git Bash / WSL; 123456 = current MFA code
aws sts get-caller-identity                                 # Arn must contain assumed-role/zt-production-operator
aws s3 ls s3://zt-production-tfstate-270370109141 --region eu-central-1
terraform -chdir=infra/terraform/bootstrap plan -var-file=production.tfvars -lock=false
```

PowerShell instead of Git Bash:

```powershell
. .\infra\scripts\operator-session.ps1 -Code 123456
aws sts get-caller-identity
```

A wrong code, or a call without MFA, must be refused: also run `aws sts assume-role --role-arn arn:aws:iam::270370109141:role/zt-production-operator --role-session-name nomfa` and confirm `AccessDenied`.

### 4. Workstation profile (what replaces the standing key)

The default profile keeps the long-term key until step 7 (it is only used to call `assume-role`). Do not put `role_arn` + `mfa_serial` in `~/.aws/config` for Terraform: the AWS provider and S3 backend cannot prompt for the MFA code and fail with an `AssumeRoleTokenProvider` error. Use the session script before every Terraform or CLI work block (sessions last one hour):

```bash
eval "$(infra/scripts/operator-session.sh <code>)"
```

For plain AWS CLI use only, this profile prompts for the code itself:

```ini
# ~/.aws/config
[profile zt-operator]
role_arn = arn:aws:iam::270370109141:role/zt-production-operator
source_profile = default
mfa_serial = arn:aws:iam::270370109141:mfa/ziyarati-terraform
duration_seconds = 3600
region = eu-central-1
```

```bash
aws --profile zt-operator sts get-caller-identity
```

### 5. Enable the new alarms (owner approval; separate from phase A)

The seven alarms live in the production stack, a different Terraform root and state from the bootstrap stack, so they are applied separately and later than phase A.

**Multi-AZ is settled:** `terraform.tfvars` now says `multi_az = false` (owner decision V-1, matches live Single-AZ), and a fresh production plan no longer touches the RDS instance. The full plan still carries other pending Stage 3-5 changes (isolated backup vault and copy rule, canary, restore testing, ECS task definitions, ElastiCache and SNS topic policy, a `Dev@ziyaratech.com` budget/anomaly/SNS subscriber that touches decision V-3). Do not run a plain `terraform apply` for the alarms. A targeted apply of only the 14 alarm resources must also include the moved backup selection (Terraform refuses otherwise), which drags in three extra changes: create `aws_backup_logically_air_gapped_vault.isolated[0]`, update `aws_backup_plan.this` (adds the isolated-copy rule), and update `aws_db_parameter_group.this` (`rds.force_ssl` apply method pending-reboot to immediate; `pg_stat_statements.track_utility` `0` to `off`; no instance change, no reboot). The owner decides whether to accept those three, or to ship the alarms with the full reviewed Stage 3-5 release instead.

### 6. Phase B: remove AdministratorAccess from the group (owner approval, only after step 3 passed)

Edit `infra/terraform/bootstrap/production.tfvars` in one reviewed change:

```hcl
operator_role_proven       = true
deployer_group_keeps_admin = false
```

```bash
terraform -chdir=infra/terraform/bootstrap plan -var-file=production.tfvars   # must show only the admin attachment being removed
terraform -chdir=infra/terraform/bootstrap apply -var-file=production.tfvars
```

Then confirm the user alone can no longer act: `aws iam list-users` with the default profile must be `AccessDenied`, while `aws --profile zt-operator iam list-users` (or the session script) works. If anything is wrong, re-attach from the root console or revert the two variables and re-apply through the operator session.

### 7. Retire the key (owner, after a one-week soak)

Check nothing else uses it: `aws cloudtrail lookup-events --lookup-attributes AttributeKey=AccessKeyId,AttributeValue=<key id>` over the full 90 days, and compare source IPs. Then, in this order: deactivate the key (`aws iam update-access-key --user-name ziyarati-terraform --access-key-id <id> --status Inactive`), wait a week, delete it. Set `legacy_admin_user_name = "ziyarati-terraform"` in `environments/production/terraform.tfvars` in the same change, so any later use alarms.

To keep a standing human credential at all, the user needs a replacement key whose only power is `sts:AssumeRole` (it can only call the operator role with MFA after phase B). Creating that key is a separate approval; this change does not create or rotate any key.

### 8. Phase C: enforce MFA on the group (optional, after step 6)

Add `mfa_enforced_group_names = ["terraform-deployers"]` to `bootstrap/production.tfvars`. A leaked key then cannot do anything without the MFA code in the same call.

### 9. Confirm with AWS (the only thing that counts as remediation)

```bash
aws iam list-attached-group-policies --group-name terraform-deployers     # no AdministratorAccess
aws iam list-mfa-devices --user-name ziyarati-terraform                   # one virtual device
aws iam list-access-keys --user-name ziyarati-terraform                   # none, or Inactive
aws cloudwatch describe-alarms --alarm-name-prefix zt-production-sec- --query 'MetricAlarms[].AlarmName'
```

Then trigger each new alarm once safely (for example `aws iam add-user-to-group` of a throwaway user to a throwaway group, with the owner's approval) and confirm the alert arrives at the subscribed mailbox (V-3: only one address receives alerts today).

## What this does not fix

- A compromised operator session (valid MFA code) is full administrator for up to one hour. Only an Organization SCP or a permission boundary would narrow that; the account is standalone by decision V-4.
- Nobody sees an alarm if the single subscribed mailbox is unwatched (V-3).
- The bootstrap state is still a local file; move it to S3 with `bootstrap-state-to-s3.md` after the first apply.
