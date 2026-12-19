# P1 operator steps (infra audit 2026-11-13)

The P1 code is in the repository. These steps need your hands because they live in GitHub, DNS or the AWS
console, or because they change running systems. Nothing here is applied by merging.

## 1. Apply order

1. Gated Terraform apply (`terraform.yml`, preview first). It creates: the 14 P1 alarms and filters, the SNS delivery
   alarm, the Synthetics canary + its bucket and role, the ElastiCache notification topic, the air-gapped backup vault
   (P0-3), **Multi-AZ on the production database (+about USD 30/month, brief failover blip; do it in a quiet window)**
   and `MIGRATIONS_ON_BOOT=false`.
2. Deploy the application (renewal events, queue EMF metrics). Until then A6/A7 have no data; A6 does not breach on
   missing data, A7 is only created when `TAP_RECURRING_ENABLED=true`.
3. Confirm the SNS subscription emails (`Dev@` needs a working mailbox first: `ziyaratech.com` has no MX record).

## 2. GitHub settings (cannot be done from code)

| Setting | Value |
|---|---|
| Repository variables | `PREDEPLOY_RECOVERY_POINT=on`, `PREDEPLOY_BACKUP_VAULT=zt-production-primary`, `PREDEPLOY_BACKUP_RDS_ARN`, `PREDEPLOY_BACKUP_ROLE_ARN` (output `backup_role_arn`), `LAST_GOOD_SHA_PARAM=/ziyaratech/production/last-good-sha` (see `phase3-operator-steps.md` section 1) |
| Branch protection on `master` | Require pull request, require status checks `static`, `unit`, `e2e` (the real job names; the documented check `security` does not exist), no force pushes, include administrators |
| `production` Environment | Required reviewer: a second person if one exists, otherwise record the single-owner acceptance |
| `compliance/production-gate.yaml` | Assign a real `deferred_owner` for the 7 deferred items (still "UNASSIGNED"; review date 2027-05-10) |
| Optional | Repository variable `SECURITY_SCAN_GATE=warn` downgrades the new security-scan deploy gate in an emergency |

Export the branch-protection settings (`gh api repos/<owner>/<repo>/branches/master/protection`) and file it as the
evidence SEC-06 asks for.

## 3. Checks after the apply

- `aws synthetics describe-runtime-versions` still lists `syn-nodejs-puppeteer-9.1` (otherwise set `canary_runtime_version`).
- `aws backup list-recovery-points-by-backup-vault --backup-vault-name zt-production-isolated` shows a point after the next 00:30 UTC run.
- `aws rds describe-db-instances --db-instance-identifier zt-production-pg --query 'DBInstances[0].MultiAZ'` is `true`.
- `aws ecs describe-tasks` after the next deploy shows tasks in at least two Availability Zones (REL-02).
- Run the alert fire test (`docs/archive/infrastructure/ZIYARATECH_INFRASTRUCTURE_IMPLEMENTATION_PLAN.md`, OPS-04 section; local archive) with
  `aws cloudwatch set-alarm-state` on one alarm of each family and record who received it.
- WAF rate rules (P1-9): follow `waf-rate-rules-review.md`; do not flip `waf_rate_rules_block` before the 14-day review.

## P2 additions (2026-11-14)

- **Apply order:** the same gated apply creates the uploads backup plan, the monthly RDS restore test and the extra
  alarms (email failures, webhook failures, campaign suspensions). Deploy the application afterwards: the new
  `email.send.failed` and `campaign.sending.suspended` events only exist in the new image.
- **Backup checks:** `aws backup list-backup-jobs --by-resource-type S3` after 01:30 UTC; `aws backup list-restore-testing-plans`.
  The restore-test restore metadata (subnet group, security group) is a first-time setup: confirm the first test
  on the 1st of the month ends `COMPLETED`, otherwise adjust `restore_metadata_overrides` in `modules/backup/main.tf`.
- **HIGH image gate:** starts at `IMAGE_HIGH_GATE=warn`. After a clean warn run set the repository variable to
  `enforce`; exceptions go in `infra/scripts/ecr-high-allowlist.txt` with an expiry date.
- **Detection services (not enabled):** `enable_detection_services = true` in `environments/production/terraform.tfvars`
  turns on the scoped Config recorder, Security Hub and Inspector ECR (estimate USD 10-25/month). Check
  `aws configservice describe-configuration-recorders` first; import an existing recorder instead of creating a second.
- **Container Insights:** decision recorded in `modules/ecs/variables.tf`: stays disabled (about USD 18-20/month).
- **Frontend:** set `BACKEND_ORIGIN` (https API origin) in the Vercel **production** environment before the next
  production build: it now fails without it. Preview and local builds are unaffected.
- **Rehearsals and drills:** `on-call.md` (tabletop + staging game day), `dr-drill-record.md`, `capacity-proof.md`.
- **Not done:** removing the 53 `${err.message}` log interpolations (SEC-07) and tracing / error tracking (LOG-01).

## P3 additions (2026-11-14)

- **Applies with the next gated apply:** cost-allocation tags (free; Cost Explorer groups by them for NEW usage after about a day) and
  the staging backup change (staging keeps its vault and plan but selects no database, so the nightly failed job stops).
  Confirm in the plan that the production backup selection shows as **moved**, not destroyed/created.
- **Rebuild the image once:** the `Dockerfile` now pins the RDS CA bundle by SHA-256. If the build fails on the checksum, AWS
  published a new bundle: see `p3-hygiene.md` section 4.
- **Terraform apply guard:** the apply job now also compares which resources change (address + action), not only the
  "Plan: N to add" line. A preview run is required before an apply, as before.
- **Staging shutdown guard (COST-02):** `staging-power.yml` only runs its 6-hourly guard when the repository variable
  `STAGING_TF_ROLE_ARN` is set. Check it is set, otherwise a forgotten staging session is never stopped.
- **Owner decisions left as runbooks, not run:** stray secrets, default VPC deletion, stopping the bastion (`p3-hygiene.md`);
  Graviton trial (`graviton-trial.md`).
