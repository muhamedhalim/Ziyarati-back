# Phase 3 operator steps (production readiness)

Everything below is run by you. Nothing here was applied, deployed or committed by the Phase 3 code change. Each step lists
the check that closes it. Findings: F-12, F-13, F-14, F-23, F-37, F-42 (audit 2026-11-09).

## 0. What the code change delivered

| Item | Where | Default |
|---|---|---|
| API container health check (liveness, `GET /api/v1/health`) | `modules/ecs` variable `api_container_health_check`, passed through `modules/platform` and the production root | **off** |
| Weekly retention sweep job `platform.retentionSweep` (Sunday 02:30 UTC) | worker; `RetentionService.scheduledRun` | dry run, and inert until a `RETENTION_*_DAYS` value is set |
| `RETENTION_SWEEP_APPLY` setting | `env.validation.ts` | unset = dry run |
| Staging isolation guard | `src/config/staging-isolation.spec.ts` | runs in unit CI |
| Corrected docs | `DATA-RESIDENCY.md` (single-AZ, 35-day PITR, AWS Backup in use), `RETENTION-POLICY.md`, `INCIDENT-RESPONSE.md` (tabletop script) | n/a |

## 1. T-305 Release safety (F-23)

1. **Pre-migration recovery point.** In the GitHub repository variables set `PREDEPLOY_RECOVERY_POINT=on`,
   `PREDEPLOY_BACKUP_VAULT`, `PREDEPLOY_BACKUP_RDS_ARN`, `PREDEPLOY_BACKUP_ROLE_ARN` (values from
   `terraform output` of the production root; `enable_predeploy_recovery_point = true` must be applied first so the role
   and vault policy exist). `LAST_GOOD_SHA_PARAM=/ziyaratech/production/last-good-sha` enables the rollback pointer.
   Check: the next deploy log shows `taking a pre-migration recovery point` and a `COMPLETED` job.
2. **API container health check.** Add `api_container_health_check = true` to the production `terraform.tfvars`, run the
   plan through the gated workflow and read the diff: only the `api` task definition changes (a new revision with a
   `healthCheck` block, 30 s interval, 90 s start period), which rolls the API service once. The probe is the raw
   liveness handler (no database, no Redis), so a dependency outage cannot restart every task.
   Rollback: set it back to `false`.
3. **Rollback drill (staging first, then production in a quiet window).** Deploy a harmless tag, then run the rollback
   workflow to the previous tag. Record start/finish time and that `/api/v1/health` stayed 200. File the record in
   `docs/drills/` with date and result.
4. **Restore-with-cut-over drill (staging).** Restore the latest recovery point to a new instance, point a staging task at
   it, log in with a synthetic user. Record the measured RTO (the production-only measurement of 16.5 minutes excludes the
   application cut-over) and RPO.

## 2. T-301 Staging (F-12, F-42): on-demand, see `infra/docs/STAGING-ON-DEMAND.md`

Prerequisites (yours): the domain `ziyaratech-staging.com` is registered; written approval of `eu-central-1` is added as
`approved_regions = ["eu-central-1"]` in `environments/staging/terraform.tfvars`; budget ceiling agreed.

One-time provisioning, in order (the shared account is `<account-id>`, i.e. the `EXPECTED_ACCOUNT` pin in `infra/scripts/staging-power.sh`; production is never targeted):

1. **DNS zone.** `aws route53 create-hosted-zone --name ziyaratech-staging.com --caller-reference staging-1`, then set the four
   returned nameservers at the registrar.
2. **State.** `cd infra/terraform/environments/staging-state && terraform init && TF_VAR_account_id=<account-id> terraform apply -var region=eu-central-1 -var 'approved_regions=["eu-central-1"]'`.
   Copy `bucket` and `kms_key_arn` into `environments/staging/backend.hcl` (from `backend.hcl.example`) and, for Actions,
   into the repository variables `STAGING_TFSTATE_BUCKET`, `STAGING_TFSTATE_KMS_KEY_ARN`.
3. **Secrets.** After the first apply creates the `zt/staging/*` containers, store freshly generated values (never copies of
   production) and the Tap **sandbox** key. Do not add `TAP_TEST_SECRET_KEY` to `app_secret_keys` before it exists.
4. **First apply (two phases, because the ACM certificate must validate through DNS).**
   `terraform -chdir=... apply -target=module.platform.module.alb.aws_acm_certificate.api`, then
   `bash infra/scripts/staging-power.sh dns-sync`, then a full `terraform apply` after reading the plan. Push a backend image to
   `ziyaratech-staging/backend` and set `image_tag` first (the placeholder `bootstrap` tag does not start).
5. **Admin.** No seed or default admin exists in staging. Create the first platform admin with the existing operator command and
   a generated password (not stored in chat or the repo).
6. **Least-privilege role for Actions.** Create an OIDC role limited to `zt-staging-*` resources and the staging state bucket and
   set `STAGING_TF_ROLE_ARN`. Until then run the script from your own shell.

Daily use: `bash infra/scripts/staging-power.sh start` (or Actions > Staging power > start, untick dry run), test, then `stop`.
`status` is read-only. The scheduled guard stops a forgotten session after `STAGING_MAX_HOURS` (default 8).
Check after stop: `status` shows RDS `stopped`, no load balancer, no NAT gateway, no Valkey group.

## 3. T-302 Dynamic security test (F-12)

Needs staging from section 2 and funded Strix quota. Scope: IDOR across two tenants, injection fuzzing, webhook replay,
WebSocket auth, upload abuse. Run only against staging. Findings are tracked and the report is filed in
`docs/security/`. Real patient payments stay off until this is closed.

## 4. T-303 Incident response, retention, compliance evidence (F-13, F-37)

1. **Incident response.** Fill section 1 of `infra/docs/INCIDENT-RESPONSE.md` (names, counsel contact, regulator
   deadline from counsel). Run the tabletop script at the end of that file, record the gaps, close them. Attach the record
   to gate item `incident-response-runbook`.
2. **DPAs.** Obtain and file agreements with OpenAI, Meta, Tap, Vercel, AWS and GitHub. Update
   `compliance/production-gate.yaml` (reviewed PR) with owner names, dates and evidence paths; remove every `UNASSIGNED`.
   `production-gate.cjs validate` must pass. Passing `enforce` does not show these items are done: the seven are non-blocking (`compliance/README.md`).
3. **Retention values.** After counsel answers L12, set the matching `RETENTION_*_DAYS` in `app_environment` for the
   worker. The weekly job then logs `would delete N ... older than Nd` (dry run). Review two consecutive reports, compare
   with `node dist/src/retention-run.js` run as a one-off task, then set `RETENTION_SWEEP_APPLY=true`. Clinical records,
   invoices and audit data are never targets (`NEVER_AUTO_PURGED`).
4. **Data residency.** `DATA-RESIDENCY.md` now states the live position. Re-verify the rows marked verified after any
   infrastructure change, and decide whether the authenticated REST path may keep transiting Vercel fra1 (L14) or whether to
   set `NEXT_PUBLIC_API_BASE_URL` (direct routing, see `phase2-operator-steps.md`).

## 5. T-304 Database availability (F-14)

Choose one and record it:

- **Enable Multi-AZ.** Set `multi_az = true` in `environments/production/terraform.tfvars` (`db` object, today `false`,
  owner-approved cost cut 2026-10-16). Apply in a maintenance window (`apply_immediately` stays `false`; the change
  happens in the next window). Check: `aws rds describe-db-instances` shows `MultiAZ=true`. Cost is roughly double the
  instance line; confirm against `infra/docs/archive/COST.md` (dated) and `infra/docs/ARCHITECTURE.md` §3 first. Consider `db.t3.medium` if CPU credits are exhausted.
- **Accept the risk.** Add a dated, signed acceptance (owner, expiry no later than 6 months) to the gate file, citing the
  measured 16.5 minute restore and that the application cut-over is untested until section 1 step 4 is done.

A second NAT gateway (`nat_gateway_count = 2`) closes the egress single point of failure; decide it together with this.

## 6. T-306 DR region decision (F-05)

Residency decision L13 gates this: `dr_backup_region` is empty and `approved_dr_destinations` is empty. Either approve a
destination in writing (then set both, and plan the KMS and ECR strategy for that region) or record that residency rules
forbid a copy outside `eu-central-1` and rely on the cross-account in-region copy from Phase 1 (T-104). Record the decision
in `DATA-RESIDENCY.md` Part E.

## 7. Verification after your steps

```bash
aws rds describe-db-instances --db-instance-identifier zt-production-pg --query 'DBInstances[0].[MultiAZ,DBInstanceClass,BackupRetentionPeriod]'
aws ecs describe-task-definition --task-definition zt-production-api --query 'taskDefinition.containerDefinitions[0].healthCheck'
aws ssm get-parameter --name /ziyaratech/production/last-good-sha --query 'Parameter.LastModifiedDate'
```

## 2a. DNS for staging (Vercel DNS + delegated Route 53 subtree)

1. After approval I create the zone: `aws route53 create-hosted-zone --name ziyaratech-staging.ziyaratech.com --caller-reference staging-1`.
2. In **Vercel DNS for ziyaratech.com** add four records: type `NS`, name `ziyaratech-staging`, one per nameserver returned by step 1 (values `ns-xxx.awsdns-xx.*`). Add nothing else; do not touch existing records.
3. Check: `nslookup -type=NS ziyaratech-staging.ziyaratech.com` returns the four AWS nameservers.
4. `bash infra/scripts/staging-power.sh dns-sync` writes the ACM validation, SES and `api.` records inside Route 53.
